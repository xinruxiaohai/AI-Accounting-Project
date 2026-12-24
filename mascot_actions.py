# -*- coding: utf-8 -*-
"""v0.18 · 账小幽「应用操作」工具层（function calling）。

设计目标：让吉祥物根据用户自然语言指令直接操作智汇账里用户自己能做的事
（查/记/改/删账单、预算、账户、分类、联系人、借贷、投资查询、周期账单、报销、
定存、发票、切页与主题），但**不触碰账号安全类能力**（密码、手机号、邮箱、
登录设备、访问密码、管理员功能）。

约定：
- `TOOL_SPECS` 是传给模型的 OpenAI function 定义列表；
- `execute(uid, name, args, force=False)` 是统一入口，永远返回可 JSON 序列化的 dict：
    {"ok": bool, "message": str, "data": ..., "refresh": bool,
     "draft": {...}?, "needs_confirm": {...}?, "ui": {...}?}
- 写操作分三档：
  1) 只读查询：直接执行；
  2) 安全新增（新建账户/分类/联系人/借贷、设预算、切主题/跳页）：直接执行；
  3) 破坏性或改已有数据（改/删账单、删预算、改/删账户、改/删分类、结清/还款、转账）：
     默认返回 needs_confirm，由前端弹确认卡片，用户点确认后走 /api/mascot/action 带 force=True 执行。
  4) 新增普通收支账单：返回 draft（复用现有草稿确认卡），用户点「确认记账」后由前端 POST /api/records 落库。
- 所有数据库访问都走 `database` 高层 API（沿用请求上下文里的当前用户）；
  少数显式接收 user_id 的函数直接传 uid，避免上下文丢失导致串号。
"""

from __future__ import annotations

import datetime
import json
import re
from typing import Any, Optional

import database


class ActionError(Exception):
    """参数/业务校验失败：message 直接给模型与用户看。"""


# ---------------------------------------------------------------------------
# 小工具
# ---------------------------------------------------------------------------

def _now() -> datetime.datetime:
    return datetime.datetime.now()


def _today_str() -> str:
    return datetime.date.today().isoformat()


def _now_minute_str() -> str:
    return _now().strftime("%Y-%m-%d %H:%M")


def _period(value: Any) -> str:
    """预算期间：YYYY-MM；缺省/非法回落当月。"""
    text = str(value or "").strip()
    if len(text) == 7 and text[4] == "-" and text[:4].isdigit() and text[5:].isdigit():
        month = int(text[5:])
        if 1 <= month <= 12:
            return text
    return datetime.date.today().strftime("%Y-%m")


def _date_arg(value: Any, field: str) -> str:
    """校验 YYYY-MM-DD 日期参数；空值返回空串。"""
    text = str(value or "").strip()
    if not text:
        return ""
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", text):
        raise ActionError("%s 格式应为 YYYY-MM-DD" % field)
    try:
        datetime.date.fromisoformat(text)
    except ValueError:
        raise ActionError("%s 不是有效日期" % field)
    return text


def _period_range(period: Any, today: Optional[datetime.date] = None) -> tuple[str, str, str]:
    """把 period 快捷值 / YYYY-MM / YYYY 解析成 [start, end) 区间 + 中文标签。

    all / 空 → ("", "", "全部时间")。非法值抛 ActionError（文案直接给模型纠错）。
    """
    today = today or datetime.date.today()
    raw = str(period or "").strip()
    key = raw.lower()
    if key in ("", "all", "全部", "全部时间"):
        return "", "", "全部时间"
    first = today.replace(day=1)
    next_month = (today.replace(day=28) + datetime.timedelta(days=4)).replace(day=1)
    if key in ("today", "今天", "今日"):
        start, end, label = today, today + datetime.timedelta(days=1), today.isoformat()
    elif key in ("yesterday", "昨天", "昨日"):
        start = today - datetime.timedelta(days=1)
        start, end, label = start, today, start.isoformat()
    elif key in ("this_week", "本周", "这周", "本星期"):
        start = today - datetime.timedelta(days=today.weekday())
        end = start + datetime.timedelta(days=7)
        label = "%s ~ %s" % (start.isoformat(), (end - datetime.timedelta(days=1)).isoformat())
    elif key in ("last_week", "上周", "上星期"):
        this_monday = today - datetime.timedelta(days=today.weekday())
        start = this_monday - datetime.timedelta(days=7)
        end = this_monday
        label = "%s ~ %s" % (start.isoformat(), (end - datetime.timedelta(days=1)).isoformat())
    elif key in ("this_month", "month", "本月", "这个月"):
        start, end, label = first, next_month, today.strftime("%Y-%m")
    elif key in ("last_month", "上月", "上个月"):
        end = first
        start = (first - datetime.timedelta(days=1)).replace(day=1)
        label = start.strftime("%Y-%m")
    elif key in ("this_year", "year", "今年", "本年"):
        start = today.replace(month=1, day=1)
        end = today.replace(year=today.year + 1, month=1, day=1)
        label = "%d 年" % today.year
    elif key in ("last_year", "去年"):
        start = today.replace(year=today.year - 1, month=1, day=1)
        end = today.replace(month=1, day=1)
        label = "%d 年" % (today.year - 1)
    elif re.fullmatch(r"\d{4}-\d{2}", raw):
        year, month = int(raw[:4]), int(raw[5:7])
        if not (1970 <= year <= 2999 and 1 <= month <= 12):
            raise ActionError("period 里的年月不合法：%s" % raw)
        start = datetime.date(year, month, 1)
        end = datetime.date(year + 1, 1, 1) if month == 12 else datetime.date(year, month + 1, 1)
        label = raw
    elif re.fullmatch(r"\d{4}", raw):
        year = int(raw)
        if not (1970 <= year <= 2999):
            raise ActionError("period 里的年份不合法：%s" % raw)
        start = datetime.date(year, 1, 1)
        end = datetime.date(year + 1, 1, 1)
        label = "%d 年" % year
    else:
        raise ActionError(
            "period 只能是 today / yesterday / this_week / last_week / this_month / "
            "last_month / this_year / last_year / all / YYYY-MM / YYYY"
        )
    return start.isoformat(), end.isoformat(), label


def _num(value: Any, field: str, minimum: Optional[float] = None) -> float:
    if isinstance(value, bool) or value is None or value == "":
        raise ActionError("%s 不能为空" % field)
    try:
        number = float(value)
    except (TypeError, ValueError):
        raise ActionError("%s 必须是数字" % field)
    if number != number or number in (float("inf"), float("-inf")):
        raise ActionError("%s 不是有效数字" % field)
    if minimum is not None and number < minimum:
        raise ActionError("%s 不能小于 %s" % (field, minimum))
    return round(number, 2)


def _int(value: Any, field: str, minimum: int = 1) -> int:
    if isinstance(value, bool) or value is None or value == "":
        raise ActionError("%s 不能为空" % field)
    try:
        number = int(float(value))
    except (TypeError, ValueError):
        raise ActionError("%s 必须是整数" % field)
    if number < minimum:
        raise ActionError("%s 必须大于等于 %s" % (field, minimum))
    return number


def _text(value: Any, field: str, required: bool = False, max_len: int = 120) -> str:
    text = str(value).strip() if value is not None else ""
    if required and not text:
        raise ActionError("%s 不能为空" % field)
    return text[:max_len]


def _money(value: Any) -> str:
    try:
        return "¥%.2f" % float(value or 0)
    except (TypeError, ValueError):
        return "¥0.00"


def _categories_flat(uid: int) -> list[dict]:
    tree = database.list_categories_tree(include_disabled=False)
    out = []
    for top in tree or []:
        out.append({"id": top.get("id"), "name": top.get("name"), "type": top.get("type"), "parent_id": None})
        for child in top.get("children") or []:
            out.append({"id": child.get("id"), "name": child.get("name"), "type": child.get("type"), "parent_id": top.get("id")})
    return out


def _find_category(uid: int, name: Any, ctype: Optional[str] = None) -> Optional[dict]:
    """按名字找分类：先精确、再包含；ctype 给定时只在该收支类型里找。"""
    key = str(name or "").strip()
    if not key:
        return None
    rows = _categories_flat(uid)
    if ctype in ("expense", "income"):
        typed = [r for r in rows if r.get("type") == ctype]
        if typed:
            rows = typed
    for row in rows:
        if (row.get("name") or "").strip() == key:
            return row
    for row in rows:
        if key in (row.get("name") or "") or (row.get("name") or "") in key:
            return row
    return None


def _category_scope(uid: int, name: Any, ctype: Optional[str] = None) -> Optional[tuple[list[int], list[str], str]]:
    """分类筛选范围：命中一级分类时连同它的二级子分类一起返回 (ids, names, 规范名)。

    账单的 category 可能是子分类名（如「外卖」），用户/模型按一级分类「餐饮」筛选时
    必须把子分类一起算进去，否则会得到 0 条。找不到返回 None（调用方回落 LIKE）。
    """
    cat = _find_category(uid, name, ctype)
    if not cat:
        return None
    rows = _categories_flat(uid)
    ids = [int(cat["id"])]
    names = [str(cat.get("name") or "")]
    if cat.get("parent_id") is None:
        for row in rows:
            if row.get("parent_id") == cat.get("id") and row.get("id") not in ids:
                ids.append(int(row["id"]))
                names.append(str(row.get("name") or ""))
    return ids, names, str(cat.get("name") or "")


def _category_clause(ids: list[int], names: list[str]) -> tuple[str, list[Any]]:
    id_marks = ",".join("?" for _ in ids)
    name_marks = ",".join("?" for _ in names)
    return "(category_id IN (%s) OR category IN (%s))" % (id_marks, name_marks), ids + names


def _accounts(uid: int) -> list[dict]:
    return database.list_accounts() or []


def _find_account(uid: int, name: Any) -> Optional[dict]:
    key = str(name or "").strip()
    if not key:
        return None
    accounts = _accounts(uid)
    for acc in accounts:
        if (acc.get("name") or "").strip() == key:
            return acc
    for acc in accounts:
        if key in (acc.get("name") or ""):
            return acc
    return None


def _record_brief(record: dict) -> str:
    if not record:
        return ""
    kind = {"expense": "支出", "income": "收入", "transfer": "转账"}.get(record.get("type"), "支出")
    when = str(record.get("date") or "")[:16]
    note = str(record.get("note") or "").strip()
    parts = [kind, _money(record.get("amount")), "分类「%s」" % (record.get("category") or "未分类")]
    if record.get("account"):
        parts.append("账户「%s」" % record.get("account"))
    if record.get("to_account"):
        parts.append("转入「%s」" % record.get("to_account"))
    if note:
        parts.append("备注「%s」" % note[:20])
    if when:
        parts.append(when)
    return "，".join(parts)


# ---------------------------------------------------------------------------
# 只读工具
# ---------------------------------------------------------------------------

def _tool_query_records(uid: int, args: dict) -> dict:
    keyword = _text(args.get("keyword"), "keyword", max_len=40)
    rtype = _text(args.get("type"), "type", max_len=10)
    if rtype and rtype not in ("expense", "income", "transfer"):
        raise ActionError("type 只能是 expense / income / transfer")
    category = _text(args.get("category"), "category", max_len=30)
    account = _text(args.get("account"), "account", max_len=40)
    period = _text(args.get("period"), "period", max_len=16)
    start_date = _date_arg(args.get("start_date"), "start_date")
    end_date = _date_arg(args.get("end_date"), "end_date")
    if period:
        p_start, p_end, _p_label = _period_range(period)
        if p_start and not start_date:
            start_date = p_start
        if p_end and not end_date:
            end_date = (datetime.date.fromisoformat(p_end) - datetime.timedelta(days=1)).isoformat()
    if start_date and end_date and start_date > end_date:
        raise ActionError("start_date 不能晚于 end_date")
    min_amount = (
        _num(args.get("min_amount"), "min_amount", minimum=0)
        if args.get("min_amount") not in (None, "") else None
    )
    max_amount = (
        _num(args.get("max_amount"), "max_amount", minimum=0)
        if args.get("max_amount") not in (None, "") else None
    )
    if min_amount is not None and max_amount is not None and min_amount > max_amount:
        raise ActionError("min_amount 不能大于 max_amount")
    limit = _int(args.get("limit"), "limit", minimum=1) if args.get("limit") not in (None, "") else 10
    limit = min(limit, 50)
    sort = _text(args.get("sort"), "sort", max_len=12) or "date_desc"
    order_by = {
        "date_desc": "date DESC, id DESC",
        "date_asc": "date ASC, id ASC",
        "amount_desc": "amount DESC, id DESC",
        "amount_asc": "amount ASC, id DESC",
    }.get(sort)
    if not order_by:
        raise ActionError("sort 只能是 date_desc / date_asc / amount_desc / amount_asc")

    # 「金额最高/最低」通常是支出问题，未指定类型时默认只看支出，避免转账混入
    if not rtype and sort in ("amount_desc", "amount_asc"):
        rtype = "expense"

    conn = database.get_conn()
    try:
        where = ["user_id = ?", "deleted_at IS NULL"]
        params: list[Any] = [uid]
        if rtype:
            where.append("type = ?")
            params.append(rtype)
        if category:
            scope = _category_scope(uid, category)
            if scope:
                clause, clause_params = _category_clause(scope[0], scope[1])
                where.append(clause)
                params.extend(clause_params)
            else:
                where.append("category LIKE ?")
                params.append("%" + category + "%")
        if account:
            acc = _find_account(uid, account)
            acc_name = acc["name"] if acc else account
            where.append("(account = ? OR (type = 'transfer' AND to_account = ?))")
            params.extend([acc_name, acc_name])
        if keyword:
            where.append("(note LIKE ? OR category LIKE ? OR account LIKE ? OR to_account LIKE ?)")
            like = "%" + keyword + "%"
            params.extend([like, like, like, like])
        if start_date:
            where.append("substr(date, 1, 10) >= ?")
            params.append(start_date)
        if end_date:
            where.append("substr(date, 1, 10) <= ?")
            params.append(end_date)
        if min_amount is not None:
            where.append("amount >= ?")
            params.append(min_amount)
        if max_amount is not None:
            where.append("amount <= ?")
            params.append(max_amount)
        where_sql = " AND ".join(where)
        # 合计按**全部命中记录**统计（不受 limit 截断），避免「上个月外卖花了多少」只算前 10 笔
        agg = conn.execute(
            "SELECT COUNT(*) AS cnt, "
            "  COALESCE(SUM(CASE WHEN type = 'expense' THEN amount ELSE 0 END), 0) AS exp, "
            "  COALESCE(SUM(CASE WHEN type = 'income' THEN amount ELSE 0 END), 0) AS inc "
            "FROM records WHERE " + where_sql,
            params,
        ).fetchone()
        total_count = int(agg["cnt"] or 0)
        expense_total = round(float(agg["exp"] or 0), 2)
        income_total = round(float(agg["inc"] or 0), 2)
        sql = (
            "SELECT id, date, type, amount, category, account, to_account, note "
            "  FROM records WHERE " + where_sql + " ORDER BY " + order_by + " LIMIT ?"
        )
        rows = conn.execute(sql, params + [limit]).fetchall()
    finally:
        conn.close()

    records = []
    for row in rows:
        item = dict(row)
        item["date"] = str(item.get("date") or "")[:16]
        item["amount"] = round(float(item.get("amount") or 0), 2)
        item["note"] = str(item.get("note") or "")[:40]
        records.append(item)

    if not records:
        return {
            "ok": True,
            "message": "没有找到符合条件的账单",
            "data": {"count": 0, "total_count": 0, "expense_total": 0.0, "income_total": 0.0,
                     "truncated": False, "records": []},
            "refresh": False,
        }
    if total_count > len(records):
        message = "找到共 %d 笔账单（支出合计 %s，收入合计 %s），这里列出 %d 笔" % (
            total_count, _money(expense_total), _money(income_total), len(records)
        )
    else:
        message = "找到 %d 笔账单（支出合计 %s，收入合计 %s）" % (
            total_count, _money(expense_total), _money(income_total)
        )
    return {
        "ok": True,
        "message": message,
        "data": {
            "count": len(records),
            "total_count": total_count,
            "expense_total": expense_total,
            "income_total": income_total,
            "truncated": total_count > len(records),
            "records": records,
        },
        "refresh": False,
    }


def _tool_get_summary(uid: int, args: dict) -> dict:
    period = _text(args.get("period"), "period", max_len=16) or "this_month"
    start_date = _date_arg(args.get("start_date"), "start_date")
    end_date = _date_arg(args.get("end_date"), "end_date")
    if start_date and end_date and start_date > end_date:
        raise ActionError("start_date 不能晚于 end_date")
    if start_date or end_date:
        # 显式给了日期区间就以日期为准，缺的一侧不设限（不再套用默认 period）
        start = start_date
        end = (datetime.date.fromisoformat(end_date) + datetime.timedelta(days=1)).isoformat() if end_date else ""
        label = "%s 至 %s" % (
            start_date or "最早", end_date or datetime.date.today().isoformat()
        )
    else:
        start, end, label = _period_range(period)

    category = _text(args.get("category"), "category", max_len=30)
    account = _text(args.get("account"), "account", max_len=40)

    conn = database.get_conn()
    try:
        where = ["user_id = ?", "deleted_at IS NULL", "type IN ('income', 'expense')",
                 "(exclude_from_stats IS NULL OR exclude_from_stats = 0)"]
        params: list[Any] = [uid]
        if start:
            where.append("substr(date, 1, 10) >= ?")
            params.append(start)
        if end:
            where.append("substr(date, 1, 10) < ?")
            params.append(end)
        if category:
            scope = _category_scope(uid, category)
            if scope:
                clause, clause_params = _category_clause(scope[0], scope[1])
                where.append(clause)
                params.extend(clause_params)
                label = "%s · 分类「%s」" % (label, scope[2])
            else:
                where.append("category LIKE ?")
                params.append("%" + category + "%")
                label = "%s · 分类「%s」" % (label, category)
        if account:
            acc = _find_account(uid, account)
            acc_name = acc["name"] if acc else account
            where.append("account = ?")
            params.append(acc_name)
            label = "%s · 账户「%s」" % (label, acc_name)
        where_sql = " AND ".join(where)
        rows = conn.execute(
            "SELECT type, COALESCE(SUM(amount), 0) AS total, COUNT(*) AS cnt FROM records WHERE "
            + where_sql + " GROUP BY type",
            params,
        ).fetchall()
        cat_rows = conn.execute(
            "SELECT category, COALESCE(SUM(amount), 0) AS total, COUNT(*) AS cnt FROM records WHERE "
            + where_sql + " AND type = 'expense'"
            + " GROUP BY category ORDER BY total DESC LIMIT 8",
            params,
        ).fetchall()
    finally:
        conn.close()

    income = expense = 0.0
    counts = {"income": 0, "expense": 0}
    for row in rows:
        if row["type"] == "income":
            income = round(float(row["total"] or 0), 2)
            counts["income"] = int(row["cnt"] or 0)
        elif row["type"] == "expense":
            expense = round(float(row["total"] or 0), 2)
            counts["expense"] = int(row["cnt"] or 0)
    top_categories = [
        {"category": row["category"] or "未分类", "amount": round(float(row["total"] or 0), 2), "count": int(row["cnt"] or 0)}
        for row in cat_rows
    ]
    stats = database.get_statistics(user_id=uid) or {}
    balance_total = round(float(stats.get("balance_total") or 0), 2)
    net = round(income - expense, 2)

    parts = ["%s：收入 %s，支出 %s（%d 笔）" % (label, _money(income), _money(expense), counts["expense"])]
    if top_categories:
        parts.append("支出前三：" + "、".join(
            "%s %s" % (c["category"], _money(c["amount"])) for c in top_categories[:3]
        ))
    parts.append("账户总余额 %s" % _money(balance_total))
    return {
        "ok": True,
        "message": "；".join(parts),
        "data": {
            "period": label,
            "start_date": start,
            "end_date": end,
            "income": income,
            "expense": expense,
            "net": net,
            "counts": counts,
            "top_expense_categories": top_categories,
            "balance_total": balance_total,
        },
        "refresh": False,
    }


def _tool_list_accounts(uid: int, args: dict) -> dict:
    accounts = _accounts(uid)
    if not accounts:
        return {"ok": True, "message": "还没有任何账户", "data": {"accounts": []}, "refresh": False}
    items = []
    for acc in accounts:
        items.append({
            "name": acc.get("name"),
            "balance": round(float(acc.get("balance") or 0), 2),
            "total": round(float(acc.get("total") or acc.get("balance") or 0), 2),
            "group": acc.get("group_name"),
            "type": acc.get("type"),
            "kind": acc.get("account_type"),
            "currency": acc.get("currency"),
        })
    summary = "、".join("%s %s" % (a["name"], _money(a["total"])) for a in items[:6])
    return {
        "ok": True,
        "message": "共 %d 个账户：%s" % (len(items), summary),
        "data": {"accounts": items},
        "refresh": False,
    }


def _tool_list_categories(uid: int, args: dict) -> dict:
    ctype = _text(args.get("type"), "type", max_len=10)
    if ctype and ctype not in ("expense", "income"):
        raise ActionError("type 只能是 expense / income")
    rows = _categories_flat(uid)
    if ctype:
        rows = [r for r in rows if r.get("type") == ctype]
    grouped: dict[str, list[str]] = {"expense": [], "income": []}
    for row in rows:
        if row.get("parent_id") is None:
            grouped.setdefault(row.get("type") or "expense", []).append(str(row.get("name")))
    msg_parts = []
    if grouped.get("expense"):
        msg_parts.append("支出分类：" + "、".join(grouped["expense"][:20]))
    if grouped.get("income"):
        msg_parts.append("收入分类：" + "、".join(grouped["income"][:20]))
    return {
        "ok": True,
        "message": "；".join(msg_parts) or "还没有分类",
        "data": {"categories": rows},
        "refresh": False,
    }


def _tool_list_budgets(uid: int, args: dict) -> dict:
    period = _period(args.get("period"))
    budgets = database.list_budgets(user_id=uid, period=period) or []
    status = database.budget_status(user_id=uid, period=period) or {}
    total = status.get("total") or {}
    cats = status.get("categories") or []
    parts = ["%s 预算" % period]
    if total.get("has_budget"):
        parts.append("总预算 %s，已用 %s，剩余 %s" % (
            _money(total.get("amount")), _money(total.get("used")), _money(total.get("remaining"))
        ))
    else:
        parts.append("还没有设置总预算")
    if cats:
        parts.append("分类预算 %d 项" % len(cats))
    return {
        "ok": True,
        "message": "；".join(parts),
        "data": {"period": period, "budgets": budgets, "status": status},
        "refresh": False,
    }


def _tool_list_debts(uid: int, args: dict) -> dict:
    status = _text(args.get("status"), "status", max_len=10)
    if status and status not in ("unpaid", "paid"):
        raise ActionError("status 只能是 unpaid / paid")
    debts = database.list_debts(status=status or None, archived=False) or []
    items = [{
        "id": d.get("id"),
        "contact": d.get("contact_name"),
        "type": d.get("type"),
        "amount": d.get("amount"),
        "repaid": d.get("repaid"),
        "remaining": d.get("remaining"),
        "status": d.get("status"),
        "account": d.get("account"),
        "date": str(d.get("date") or "")[:10],
        "due_date": str(d.get("due_date") or "")[:10],
    } for d in debts[:30]]
    unpaid = [d for d in items if d["status"] == "unpaid"]
    message = "共 %d 条借贷，未结清 %d 条" % (len(items), len(unpaid))
    return {"ok": True, "message": message, "data": {"count": len(items), "debts": items}, "refresh": False}


def _tool_list_contacts(uid: int, args: dict) -> dict:
    contacts = database.list_contacts() or []
    items = [{
        "id": c.get("id"), "name": c.get("name"), "identity": c.get("identity"),
        "phone": c.get("phone"), "wechat": c.get("wechat"), "debt_count": c.get("debt_count"),
    } for c in contacts[:50]]
    message = "共 %d 个联系人" % len(items)
    if items:
        message += "：" + "、".join(str(i["name"]) for i in items[:10])
    return {"ok": True, "message": message, "data": {"contacts": items}, "refresh": False}


def _tool_list_investments(uid: int, args: dict) -> dict:
    accounts = [a for a in _accounts(uid) if a.get("type") == "investment"]
    if not accounts:
        return {"ok": True, "message": "还没有投资账户", "data": {"accounts": []}, "refresh": False}
    boards = []
    total_mv = total_cost = 0.0
    for acc in accounts:
        board, error = database.list_invest_board(acc.get("name"))
        if error or not board:
            continue
        total_mv += float(board.get("total_market_value") or 0)
        total_cost += float(board.get("total_cost") or 0)
        holdings = []
        for platform in board.get("platforms") or []:
            for h in platform.get("holdings") or []:
                holdings.append({
                    "platform": platform.get("name"),
                    "name": h.get("name"),
                    "shares": h.get("shares"),
                    "cost_price": h.get("cost_price"),
                    "current_price": h.get("current_price"),
                })
        boards.append({
            "account": acc.get("name"),
            "total_market_value": board.get("total_market_value"),
            "total_cost": board.get("total_cost"),
            "day_pl": board.get("day_pl"),
            "holdings": holdings[:30],
        })
    message = "投资账户 %d 个，持仓市值 %s，成本 %s" % (
        len(boards), _money(total_mv), _money(total_cost)
    )
    return {"ok": True, "message": message, "data": {"boards": boards}, "refresh": False}


def _tool_list_recurring(uid: int, args: dict) -> dict:
    templates = database.list_recurring_templates(user_id=uid) or []
    items = [{
        "id": t.get("id"),
        "name": t.get("name"),
        "record_type": t.get("record_type"),
        "amount": t.get("amount"),
        "day_of_month": t.get("day_of_month"),
        "account": t.get("account"),
        "note": t.get("note"),
        "is_active": bool(t.get("is_active")),
        "last_posted_at": t.get("last_posted_at"),
    } for t in templates[:30]]
    message = "共 %d 个周期账单模板" % len(items)
    if items:
        message += "：" + "、".join(
            "%s(每月%s号 %s)" % (i["name"], i["day_of_month"], _money(i["amount"])) for i in items[:5]
        )
    return {
        "ok": True,
        "message": message,
        "data": {"templates": items},
        "refresh": False,
    }


def _tool_list_reimbursements(uid: int, args: dict) -> dict:
    status = _text(args.get("status"), "status", max_len=12) or None
    if status and status not in ("all", "pending", "partial", "done"):
        raise ActionError("status 只能是 all / pending / partial / done")
    rows = database.list_reimbursements(status=status, user_id=uid) or []
    items = [{
        "id": r.get("id"),
        "date": str(r.get("date") or "")[:10],
        "category": r.get("category"),
        "note": str(r.get("note") or "")[:30],
        "amount": r.get("amount"),
        "total_reimbursement": r.get("total_reimbursement"),
        "reimbursed_amount": r.get("reimbursed_amount"),
        "remaining": r.get("remaining"),
        "state": r.get("state"),
        "contact": r.get("reimbursement_contact_name"),
    } for r in rows[:30]]
    return {
        "ok": True,
        "message": "共 %d 笔报销相关账单" % len(items),
        "data": {"items": items},
        "refresh": False,
    }


def _tool_list_fixed_deposits(uid: int, args: dict) -> dict:
    status = _text(args.get("status"), "status", max_len=12) or None
    rows = database.list_fixed_deposits(status=status) or []
    return {
        "ok": True,
        "message": "共 %d 笔定期存款" % len(rows),
        "data": {"deposits": rows[:30]},
        "refresh": False,
    }


def _tool_list_invoices(uid: int, args: dict) -> dict:
    status = _text(args.get("status"), "status", max_len=12) or None
    rows = database.list_invoices(status=status) or []
    return {
        "ok": True,
        "message": "共 %d 张发票记录" % len(rows),
        "data": {"invoices": rows[:30]},
        "refresh": False,
    }


# ---------------------------------------------------------------------------
# 新增类工具（直接生效 / 草稿）
# ---------------------------------------------------------------------------

def _tool_add_record(uid: int, args: dict) -> dict:
    amount = _num(args.get("amount"), "金额", minimum=0.01)
    rtype = _text(args.get("type"), "type", max_len=10) or "expense"
    if rtype not in ("expense", "income"):
        raise ActionError("type 只能是 expense 或 income；转账请用 add_transfer")
    category = _text(args.get("category"), "分类", max_len=30) or "其他"
    note = _text(args.get("note"), "备注", max_len=60)
    date = _text(args.get("date"), "日期", max_len=20) or _now_minute_str()
    currency = _text(args.get("currency"), "currency", max_len=8).upper()
    if currency and (len(currency) != 3 or not currency.isalpha()):
        currency = ""
    cat = _find_category(uid, category, "income" if rtype == "income" else "expense")
    if cat:
        category = cat["name"]
    draft = {
        "amount": amount,
        "type": rtype,
        "category": category,
        "note": note,
        "date": date,
        "confidence": 100,
        "currency": currency,
    }
    return {
        "ok": True,
        "message": "已整理好记账草稿：%s %s %s，等用户点确认后写入" % (
            "收入" if rtype == "income" else "支出", _money(amount), category
        ),
        "draft": draft,
        "refresh": False,
    }


def _tool_set_budget(uid: int, args: dict) -> dict:
    amount = _num(args.get("amount"), "预算金额", minimum=0.01)
    period = _period(args.get("period"))
    category = _text(args.get("category"), "分类", max_len=30)
    if category:
        cat = _find_category(uid, category, "expense")
        if not cat:
            raise ActionError("找不到分类「%s」" % category)
        budget = database.upsert_budget(uid, "category", cat["id"], period, amount)
        label = "分类「%s」" % cat["name"]
    else:
        budget = database.upsert_budget(uid, "total", None, period, amount)
        label = "总预算"
    if not budget:
        raise ActionError("预算保存失败")
    return {
        "ok": True,
        "message": "已把 %s 的%s设为 %s" % (period, label, _money(amount)),
        "data": {"budget": budget},
        "refresh": True,
    }


def _tool_create_account(uid: int, args: dict) -> dict:
    name = _text(args.get("name"), "账户名", required=True, max_len=40)
    balance = _num(args.get("balance", 0), "余额", minimum=None) if args.get("balance") not in (None, "") else 0.0
    group = _text(args.get("group"), "账户分组", max_len=30) or database.DEFAULT_GROUP
    atype = _text(args.get("type"), "type", max_len=12) or "normal"
    if atype not in ("normal", "investment"):
        raise ActionError("type 只能是 normal 或 investment")
    kind = _text(args.get("kind"), "kind", max_len=12) or "normal"
    if kind not in ("normal", "credit", "family"):
        raise ActionError("kind 只能是 normal / credit / family")
    currency = _text(args.get("currency"), "currency", max_len=8).upper() or None
    account, error = database.create_account(
        name, group_name=group, balance=balance, account_type=atype, kind=kind, currency=currency
    )
    if error:
        raise ActionError(error)
    return {
        "ok": True,
        "message": "已新建账户「%s」，余额 %s" % (name, _money(balance)),
        "data": {"account": account},
        "refresh": True,
    }


def _tool_create_category(uid: int, args: dict) -> dict:
    name = _text(args.get("name"), "分类名", required=True, max_len=30)
    ctype = _text(args.get("type"), "type", max_len=10) or "expense"
    if ctype not in ("expense", "income"):
        raise ActionError("type 只能是 expense / income")
    parent_id = None
    parent_name = _text(args.get("parent"), "父分类", max_len=30)
    if parent_name:
        parent = _find_category(uid, parent_name, ctype)
        if not parent:
            raise ActionError("找不到父分类「%s」" % parent_name)
        parent_id = parent["id"]
    category, error = database.create_category(name, parent_id=parent_id, category_type=ctype)
    if error:
        raise ActionError(error)
    return {
        "ok": True,
        "message": "已新建%s分类「%s」" % ("支出" if ctype == "expense" else "收入", name),
        "data": {"category": category},
        "refresh": True,
    }


def _tool_create_contact(uid: int, args: dict) -> dict:
    name = _text(args.get("name"), "姓名", required=True, max_len=30)
    contact, error = database.create_contact(
        name,
        identity=_text(args.get("identity"), "关系", max_len=20),
        phone=_text(args.get("phone"), "电话", max_len=30),
        wechat=_text(args.get("wechat"), "微信", max_len=40),
    )
    if error:
        raise ActionError(error)
    return {
        "ok": True,
        "message": "已新建联系人「%s」" % name,
        "data": {"contact": contact},
        "refresh": True,
    }


def _tool_create_debt(uid: int, args: dict) -> dict:
    contact_name = _text(args.get("contact"), "联系人", required=True, max_len=30)
    amount = _num(args.get("amount"), "金额", minimum=0.01)
    debt_type = _text(args.get("debt_type"), "debt_type", max_len=10) or "lend"
    if debt_type not in ("lend", "borrow"):
        raise ActionError("debt_type 只能是 lend（我借出）或 borrow（我借入）")
    account = _text(args.get("account"), "账户", max_len=40) or database.DEFAULT_ACCOUNT
    date = _text(args.get("date"), "日期", max_len=20) or _today_str()
    due_date = _text(args.get("due_date"), "到期日", max_len=20)
    interest = _num(args.get("interest", 0), "利息", minimum=0) if args.get("interest") not in (None, "") else 0.0

    contacts = database.list_contacts() or []
    contact = next((c for c in contacts if (c.get("name") or "").strip() == contact_name), None)
    if not contact:
        contact, error = database.create_contact(contact_name)
        if error:
            raise ActionError(error)
    debt, error = database.create_debt(
        contact["id"], amount, debt_type=debt_type, account=account,
        date=date, due_date=due_date, interest=interest,
    )
    if error:
        raise ActionError(error)
    label = "借出" if debt_type == "lend" else "借入"
    return {
        "ok": True,
        "message": "已记录%s给「%s」%s" % (label, contact_name, _money(amount)),
        "data": {"debt": debt},
        "refresh": True,
    }


def _tool_create_recurring(uid: int, args: dict) -> dict:
    name = _text(args.get("name"), "模板名称", required=True, max_len=40)
    amount = _num(args.get("amount"), "金额", minimum=0.01)
    rtype = _text(args.get("record_type"), "record_type", max_len=10) or "expense"
    if rtype not in ("expense", "income"):
        raise ActionError("record_type 只能是 expense / income")
    day = _int(args.get("day_of_month"), "day_of_month", minimum=1) if args.get("day_of_month") not in (None, "") else 1
    if day > 31:
        raise ActionError("day_of_month 必须在 1-31 之间")
    category = _text(args.get("category"), "分类", max_len=30)
    category_id = None
    if category:
        cat = _find_category(uid, category, "income" if rtype == "income" else "expense")
        if not cat:
            raise ActionError("找不到分类「%s」" % category)
        category_id = cat["id"]
    account = _text(args.get("account"), "账户", max_len=40)
    if account:
        acc = _find_account(uid, account)
        if not acc:
            raise ActionError("找不到账户「%s」" % account)
        account = acc["name"]
    note = _text(args.get("note"), "备注", max_len=60)
    template, error = database.create_recurring_template(
        {
            "name": name,
            "record_type": rtype,
            "amount": amount,
            "category_id": category_id,
            "account": account,
            "note": note,
            "day_of_month": day,
        },
        user_id=uid,
    )
    if error:
        raise ActionError(error)
    return {
        "ok": True,
        "message": "已新建周期账单「%s」：每月 %d 号%s %s" % (
            name, day, "收入" if rtype == "income" else "支出", _money(amount)
        ),
        "data": {"template": template},
        "refresh": True,
    }


_SCHEDULE_REPEATS = ("none", "yearly", "monthly")
_SCHEDULE_REPEAT_LABEL = {"none": "不重复", "yearly": "每年", "monthly": "每月"}


def _valid_day(value: str) -> bool:
    try:
        datetime.date.fromisoformat(value)
        return True
    except (TypeError, ValueError):
        return False


_DAY_LOOSE_RE = re.compile(r"^(\d{4})-(\d{1,2})-(\d{1,2})$")
_SCHEDULE_YEAR_HINT_RE = re.compile(
    r"(?:19|20)\d{2}\s*年?|去年|前年|大前年|明年|后年|补记|补一个|补个|历史|以前|过去"
)


def _normalize_day(value: Any) -> Any:
    """把 2027-1-8 / 2027/1/8 这类写法补零成 2027-01-08；不像日期就原样返回。"""
    if not isinstance(value, str):
        return value
    text = value.strip().replace("/", "-").replace(".", "-")
    match = _DAY_LOOSE_RE.match(text)
    if not match:
        return value
    return "%04d-%02d-%02d" % (int(match.group(1)), int(match.group(2)), int(match.group(3)))


def _infer_future_schedule_date(date_text: Any, user_text: Any) -> Any:
    """用户只说「1月8日」没说年份、模型却写成今年已过去的日期时，自动顺延到明年。

    例：今天 2026-12-23 说「1月8日」应落到 2027-01-08；
    若用户原话带了年份或「去年/补记」等词，则尊重原样不纠正。
    """
    text = _normalize_day(date_text)
    if not isinstance(text, str) or not _valid_day(text):
        return text
    day = datetime.date.fromisoformat(text)
    today = datetime.date.today()
    if day >= today:
        return text
    if user_text and _SCHEDULE_YEAR_HINT_RE.search(str(user_text)):
        return text
    try:
        nxt = day.replace(year=day.year + 1)
    except ValueError:
        nxt = day.replace(year=day.year + 1, day=28)
    return nxt.isoformat() if nxt >= today else text


def _schedule_brief(item: dict) -> str:
    date = str(item.get("date") or "")
    time_text = str(item.get("time") or "") or "全天"
    repeat = _SCHEDULE_REPEAT_LABEL.get(str(item.get("repeat") or "none"), "不重复")
    return "%s %s %s%s" % (
        date, time_text, str(item.get("title") or ""),
        ("（%s）" % repeat) if repeat != "不重复" else "",
    )


def _find_schedule(uid: int, schedule_id: int) -> Optional[dict]:
    item = database.get_schedule(schedule_id)
    if not item:
        return None
    try:
        if int(item.get("user_id") or 0) not in (0, int(uid)):
            return None
    except (TypeError, ValueError):
        pass
    return item


def _tool_list_schedules(uid: int, args: dict) -> dict:
    date = _text(args.get("date"), "date", max_len=10)
    month = _text(args.get("month"), "month", max_len=7)
    if date and not re.match(r"^\d{4}-\d{2}-\d{2}$", date):
        raise ActionError("date 格式应为 YYYY-MM-DD")
    if month and not re.match(r"^\d{4}-\d{2}$", month):
        raise ActionError("month 格式应为 YYYY-MM")
    rows = database.list_schedules(date=date or None, month=month or None, include_holidays=True) or []
    items = []
    for row in rows[:40]:
        items.append({
            "id": row.get("id"),
            "title": str(row.get("title") or "")[:60],
            "date": str(row.get("date") or "")[:10],
            "time": str(row.get("time") or ""),
            "repeat": str(row.get("repeat") or "none"),
            "note": str(row.get("note") or "")[:60],
            "is_holiday": bool(row.get("is_holiday")),
        })
    if not items:
        return {"ok": True, "message": "没有找到符合条件的日程", "data": {"count": 0, "schedules": []}, "refresh": False}
    return {
        "ok": True,
        "message": "找到 %d 条日程" % len(items),
        "data": {"count": len(items), "schedules": items},
        "refresh": False,
    }


def _tool_create_schedule(uid: int, args: dict) -> dict:
    title = _text(args.get("title"), "日程标题", required=True, max_len=60)
    date = _text(args.get("date"), "日期", required=True, max_len=10)
    if not _valid_day(date):
        raise ActionError("日期格式应为 YYYY-MM-DD，例如 2026-12-27")
    time_text = _text(args.get("time"), "时间", max_len=5) or "09:00"
    if not re.match(r"^([01]\d|2[0-3]):[0-5]\d$", time_text):
        raise ActionError("time 必须是 HH:MM 格式，例如 09:00")
    repeat = _text(args.get("repeat"), "repeat", max_len=10) or "none"
    if repeat not in _SCHEDULE_REPEATS:
        raise ActionError("repeat 只能是 none / yearly / monthly")
    note = _text(args.get("note"), "备注", max_len=200)
    item = database.create_schedule({
        "title": title,
        "date": date,
        "calendar_type": "solar",
        "time": time_text,
        "repeat": repeat,
        "note": note,
        "is_holiday": False,
    })
    if not item:
        raise ActionError("日程保存失败")
    label = "已添加日程「%s」：%s %s" % (title, date, time_text)
    if repeat != "none":
        label += "，%s重复" % _SCHEDULE_REPEAT_LABEL[repeat]
    return {
        "ok": True,
        "message": label,
        "data": {"schedule": item},
        "refresh": True,
    }


def _confirm_update_schedule(uid: int, args: dict) -> tuple[dict, str, str]:
    sid = _int(args.get("schedule_id"), "schedule_id")
    item = _find_schedule(uid, sid)
    if not item:
        raise ActionError("找不到编号 %d 的日程" % sid)
    params: dict = {"schedule_id": sid}
    changes = []
    if args.get("title") not in (None, ""):
        title = _text(args.get("title"), "日程标题", max_len=60)
        params["title"] = title
        changes.append("标题改为「%s」" % title)
    if args.get("date") not in (None, ""):
        date = _text(args.get("date"), "日期", max_len=10)
        if not _valid_day(date):
            raise ActionError("日期格式应为 YYYY-MM-DD")
        params["date"] = date
        changes.append("日期改为 %s" % date)
    if args.get("time") not in (None, ""):
        time_text = _text(args.get("time"), "时间", max_len=5)
        if not re.match(r"^([01]\d|2[0-3]):[0-5]\d$", time_text):
            raise ActionError("time 必须是 HH:MM 格式")
        params["time"] = time_text
        changes.append("时间改为 %s" % time_text)
    if args.get("repeat") not in (None, ""):
        repeat = _text(args.get("repeat"), "repeat", max_len=10)
        if repeat not in _SCHEDULE_REPEATS:
            raise ActionError("repeat 只能是 none / yearly / monthly")
        params["repeat"] = repeat
        changes.append("重复改为%s" % _SCHEDULE_REPEAT_LABEL[repeat])
    if args.get("note") is not None and "note" in args:
        note = _text(args.get("note"), "备注", max_len=200)
        params["note"] = note
        changes.append("备注改为「%s」" % note[:20] if note else "清空备注")
    if not changes:
        raise ActionError("没有说要修改哪一项（标题/日期/时间/重复/备注）")
    detail = "原日程：%s；%s" % (_schedule_brief(item), "，".join(changes))
    return params, "修改日程「%s」" % (item.get("title") or ""), detail


def _tool_update_schedule(uid: int, args: dict) -> dict:
    sid = int(args["schedule_id"])
    item = _find_schedule(uid, sid)
    if not item:
        raise ActionError("找不到编号 %d 的日程" % sid)
    payload = {}
    for key in ("title", "date", "time", "repeat", "note"):
        if key in args and args.get(key) is not None:
            payload[key] = args[key]
    updated = database.update_schedule(sid, payload)
    if not updated:
        raise ActionError("日程修改失败")
    return {
        "ok": True,
        "message": "已修改日程「%s」" % (updated.get("title") or ""),
        "data": {"schedule": updated},
        "refresh": True,
    }


def _confirm_delete_schedule(uid: int, args: dict) -> tuple[dict, str, str]:
    sid = _int(args.get("schedule_id"), "schedule_id")
    item = _find_schedule(uid, sid)
    if not item:
        raise ActionError("找不到编号 %d 的日程" % sid)
    return {"schedule_id": sid}, "删除日程「%s」" % (item.get("title") or ""), "将删除：" + _schedule_brief(item)


def _tool_delete_schedule(uid: int, args: dict) -> dict:
    sid = int(args["schedule_id"])
    item = _find_schedule(uid, sid)
    if not item:
        raise ActionError("找不到编号 %d 的日程" % sid)
    ok = database.delete_schedule(sid)
    if not ok:
        raise ActionError("删除日程失败")
    return {
        "ok": True,
        "message": "已删除日程「%s」" % (item.get("title") or ""),
        "data": {"schedule_id": sid},
        "refresh": True,
    }


def _tool_set_theme(uid: int, args: dict) -> dict:
    mode = _text(args.get("mode"), "mode", max_len=10).lower() or "light"
    if mode not in ("light", "dark", "system"):
        raise ActionError("mode 只能是 light / dark / system")
    label = {"light": "浅色", "dark": "深色", "system": "跟随系统"}[mode]
    return {
        "ok": True,
        "message": "已切换为%s模式" % label,
        "ui": {"type": "theme", "mode": mode},
        "refresh": False,
    }


_PAGE_ALIASES = {
    "home": "home", "首页": "home", "主页": "home",
    "assets": "assets", "资产": "assets", "账户": "assets", "资产页": "assets",
    "bills": "bills", "账单": "bills", "账单页": "bills", "流水": "bills",
    "charts": "charts", "图表": "charts", "图表页": "charts", "统计": "charts",
    "profile": "profile", "我的": "profile", "设置": "profile", "个人中心": "profile",
    "calendar": "calendar", "日历": "calendar",
}


def _tool_navigate(uid: int, args: dict) -> dict:
    raw = _text(args.get("page"), "page", required=True, max_len=20)
    page = _PAGE_ALIASES.get(raw) or _PAGE_ALIASES.get(raw.lower())
    if not page:
        raise ActionError("page 只能是 home / assets / bills / charts / profile / calendar")
    label = {"home": "首页", "assets": "资产", "bills": "账单", "charts": "图表", "profile": "我的", "calendar": "日历"}[page]
    return {
        "ok": True,
        "message": "已打开「%s」页" % label,
        "ui": {"type": "navigate", "page": page},
        "refresh": False,
    }


# ---------------------------------------------------------------------------
# 需确认的写操作（默认返回 needs_confirm，用户确认后 force=True 才执行）
# ---------------------------------------------------------------------------

def _confirm_add_transfer(uid: int, args: dict) -> tuple[dict, str, str]:
    account = _text(args.get("account"), "转出账户", required=True, max_len=40)
    to_account = _text(args.get("to_account"), "转入账户", required=True, max_len=40)
    if account == to_account:
        raise ActionError("转出账户和转入账户不能相同")
    if not _find_account(uid, account):
        raise ActionError("找不到转出账户「%s」" % account)
    if not _find_account(uid, to_account):
        raise ActionError("找不到转入账户「%s」" % to_account)
    amount = _num(args.get("amount"), "金额", minimum=0.01)
    fee = _num(args.get("fee", 0), "手续费", minimum=0) if args.get("fee") not in (None, "") else 0.0
    note = _text(args.get("note"), "备注", max_len=60) or "转账"
    date = _text(args.get("date"), "日期", max_len=20) or _now_minute_str()
    params = {"account": account, "to_account": to_account, "amount": amount, "fee": fee, "note": note, "date": date}
    title = "转账 %s" % _money(amount)
    detail = "从「%s」转到「%s」%s，备注「%s」" % (
        account, to_account, ("，手续费 " + _money(fee)) if fee else "", note
    )
    return params, title, detail


def _tool_add_transfer(uid: int, args: dict) -> dict:
    record_id, error = database.add_record(
        args["amount"], "转账", args["note"], args["date"],
        account=args["account"], record_type="transfer",
        to_account=args["to_account"], fee=args["fee"],
    )
    if error:
        raise ActionError(error)
    return {
        "ok": True,
        "message": "已记录转账 %s：从「%s」到「%s」" % (_money(args["amount"]), args["account"], args["to_account"]),
        "data": {"record_id": record_id},
        "refresh": True,
    }


def _confirm_update_record(uid: int, args: dict) -> tuple[dict, str, str]:
    rid = _int(args.get("record_id"), "record_id")
    old = database.get_record(rid)
    if not old:
        raise ActionError("找不到编号 %d 的账单" % rid)
    params = {"record_id": rid}
    changes = []
    if args.get("amount") not in (None, ""):
        params["amount"] = _num(args.get("amount"), "金额", minimum=0.01)
        changes.append("金额 %s → %s" % (_money(old.get("amount")), _money(params["amount"])))
    if args.get("type"):
        rtype = _text(args.get("type"), "type", max_len=10)
        if rtype not in ("expense", "income", "transfer"):
            raise ActionError("type 只能是 expense / income / transfer")
        params["type"] = rtype
        changes.append("类型 %s → %s" % (old.get("type"), rtype))
    if args.get("category"):
        cat_name = _text(args.get("category"), "分类", max_len=30)
        rtype_for_cat = _text(args.get("type"), "type", max_len=10) or old.get("type") or "expense"
        cat = _find_category(
            uid, cat_name,
            "income" if rtype_for_cat == "income" else ("expense" if rtype_for_cat == "expense" else None),
        )
        if not cat:
            raise ActionError("找不到分类「%s」，请先用 list_categories 查看已有分类" % cat_name)
        params["category"] = cat["name"]
        changes.append("分类「%s」→「%s」" % (old.get("category") or "", cat["name"]))
    if args.get("note") is not None:
        params["note"] = _text(args.get("note"), "备注", max_len=60)
        changes.append("备注「%s」→「%s」" % (str(old.get("note") or "")[:20], params["note"][:20]))
    if args.get("date"):
        params["date"] = _text(args.get("date"), "日期", max_len=20)
        changes.append("时间 %s → %s" % (str(old.get("date") or "")[:16], params["date"][:16]))
    if args.get("account"):
        params["account"] = _text(args.get("account"), "账户", max_len=40)
        changes.append("账户「%s」→「%s」" % (old.get("account") or "", params["account"]))
    if args.get("to_account") is not None:
        params["to_account"] = _text(args.get("to_account"), "转入账户", max_len=40)
        changes.append("转入账户 →「%s」" % params["to_account"])
    if args.get("fee") not in (None, ""):
        params["fee"] = _num(args.get("fee"), "手续费", minimum=0)
        changes.append("手续费 → %s" % _money(params["fee"]))
    if not changes:
        raise ActionError("没有说要改哪一项（金额/分类/备注/日期/账户/类型）")
    title = "修改账单 #%d" % rid
    detail = "原账单：%s；修改：%s" % (_record_brief(old), "；".join(changes))
    return params, title, detail


def _tool_update_record(uid: int, args: dict) -> dict:
    rid = int(args["record_id"])
    old = database.get_record(rid)
    if not old:
        raise ActionError("找不到编号 %d 的账单" % rid)
    rtype = args.get("type") or old.get("type") or "expense"
    amount = float(args.get("amount", old.get("amount")) or 0)
    category = args.get("category") or old.get("category") or "其他"
    category_id = old.get("category_id")
    if args.get("category"):
        cat = _find_category(uid, args["category"], "income" if rtype == "income" else ("expense" if rtype == "expense" else None))
        if not cat:
            raise ActionError("找不到分类「%s」，请先用 list_categories 查看已有分类" % args["category"])
        category = cat["name"]
        category_id = cat["id"]
    account = args.get("account") or old.get("account") or database.DEFAULT_ACCOUNT
    to_account = args.get("to_account") if args.get("to_account") is not None else (old.get("to_account") or "")
    fee = float(args.get("fee", old.get("fee") or 0) or 0)
    note = args.get("note") if args.get("note") is not None else (old.get("note") or "")
    date = args.get("date") or old.get("date")
    ok, error = database.update_record(
        rid, amount, category, note, date,
        account=account, record_type=rtype, category_id=category_id,
        formula=old.get("formula") or "", to_account=to_account, fee=fee,
    )
    if error:
        raise ActionError(error)
    if not ok:
        raise ActionError("账单更新失败")
    updated = database.get_record(rid) or {}
    return {
        "ok": True,
        "message": "已修改账单 #%d：%s" % (rid, _record_brief(updated)),
        "data": {"record": updated},
        "refresh": True,
    }


def _confirm_delete_record(uid: int, args: dict) -> tuple[dict, str, str]:
    rid = _int(args.get("record_id"), "record_id")
    record = database.get_record(rid)
    if not record:
        raise ActionError("找不到编号 %d 的账单" % rid)
    return {"record_id": rid}, "删除账单 #%d" % rid, "将移入回收站：" + _record_brief(record)


def _tool_delete_record(uid: int, args: dict) -> dict:
    rid = int(args["record_id"])
    record = database.get_record(rid)
    if not record:
        raise ActionError("找不到编号 %d 的账单" % rid)
    ok = database.delete_record(rid)
    if not ok:
        raise ActionError("删除失败")
    return {
        "ok": True,
        "message": "已把账单 #%d（%s）移入回收站" % (rid, _record_brief(record)),
        "data": {"record_id": rid},
        "refresh": True,
    }


def _confirm_delete_budget(uid: int, args: dict) -> tuple[dict, str, str]:
    bid = _int(args.get("budget_id"), "budget_id")
    budget = database.get_budget(uid, bid)
    if not budget:
        raise ActionError("找不到这条预算")
    label = "总预算" if budget.get("scope") == "total" else "分类「%s」预算" % (budget.get("category_name") or "")
    detail = "%s（%s）%s" % (budget.get("period"), label, _money(budget.get("amount")))
    return {"budget_id": bid}, "删除预算", detail


def _tool_delete_budget(uid: int, args: dict) -> dict:
    bid = int(args["budget_id"])
    budget = database.get_budget(uid, bid)
    if not budget:
        raise ActionError("找不到这条预算")
    ok = database.delete_budget(uid, bid)
    if not ok:
        raise ActionError("删除预算失败")
    return {"ok": True, "message": "已删除这条预算", "refresh": True}


def _confirm_update_account(uid: int, args: dict) -> tuple[dict, str, str]:
    name = _text(args.get("name"), "账户名", required=True, max_len=40)
    acc = _find_account(uid, name)
    if not acc:
        raise ActionError("找不到账户「%s」" % name)
    params = {"name": acc["name"]}
    changes = []
    if args.get("balance") not in (None, ""):
        params["balance"] = _num(args.get("balance"), "余额", minimum=None)
        changes.append("余额 %s → %s" % (_money(acc.get("balance")), _money(params["balance"])))
    if args.get("group"):
        params["group"] = _text(args.get("group"), "分组", max_len=30)
        changes.append("分组「%s」→「%s」" % (acc.get("group_name") or "", params["group"]))
    if args.get("type"):
        atype = _text(args.get("type"), "type", max_len=12)
        if atype not in ("normal", "investment"):
            raise ActionError("type 只能是 normal / investment")
        params["type"] = atype
        changes.append("功能类型 %s → %s" % (acc.get("type"), atype))
    if args.get("kind"):
        kind = _text(args.get("kind"), "kind", max_len=12)
        if kind not in ("normal", "credit", "family"):
            raise ActionError("kind 只能是 normal / credit / family")
        params["kind"] = kind
        changes.append("账户类型 %s → %s" % (acc.get("account_type"), kind))
    if not changes:
        raise ActionError("没有说要改哪一项（余额/分组/类型）")
    title = "修改账户「%s」" % acc["name"]
    detail = "；".join(changes)
    return params, title, detail


def _tool_update_account(uid: int, args: dict) -> dict:
    name = args["name"]
    acc = _find_account(uid, name)
    if not acc:
        raise ActionError("找不到账户「%s」" % name)
    messages = []
    if args.get("balance") is not None:
        result, error = database.adjust_account_balance(
            acc["name"], args["balance"], generate_record=True, note="账小幽修改余额"
        )
        if error:
            raise ActionError(error)
        messages.append("余额改为 %s" % _money(args["balance"]))
    other = {}
    if args.get("group"):
        other["group_name"] = args["group"]
    if args.get("type"):
        other["account_type"] = args["type"]
    if args.get("kind"):
        other["kind"] = args["kind"]
    if other:
        updated, error = database.update_account(acc["name"], **other)
        if error:
            raise ActionError(error)
        messages.append("已更新账户信息")
    return {
        "ok": True,
        "message": "账户「%s」%s" % (acc["name"], "，".join(messages) or "已更新"),
        "refresh": True,
    }


def _confirm_delete_account(uid: int, args: dict) -> tuple[dict, str, str]:
    name = _text(args.get("name"), "账户名", required=True, max_len=40)
    acc = _find_account(uid, name)
    if not acc:
        raise ActionError("找不到账户「%s」" % name)
    return {"name": acc["name"]}, "删除账户「%s」" % acc["name"], "当前余额 %s；删除后该账户及其投资持仓会一并移除" % _money(acc.get("total") or acc.get("balance"))


def _tool_delete_account(uid: int, args: dict) -> dict:
    name = args["name"]
    acc = _find_account(uid, name)
    if not acc:
        raise ActionError("找不到账户「%s」" % name)
    ok, error = database.delete_account(acc["name"])
    if error:
        raise ActionError(error)
    if not ok:
        raise ActionError("删除账户失败")
    return {"ok": True, "message": "已删除账户「%s」" % acc["name"], "refresh": True}


def _confirm_rename_category(uid: int, args: dict) -> tuple[dict, str, str]:
    cid = _int(args.get("category_id"), "category_id")
    new_name = _text(args.get("new_name"), "新名称", required=True, max_len=30)
    cat = database.get_category(cid)
    if not cat:
        raise ActionError("找不到分类 #%d" % cid)
    return {"category_id": cid, "new_name": new_name}, "重命名分类", "「%s」→「%s」" % (cat.get("name") or "", new_name)


def _tool_rename_category(uid: int, args: dict) -> dict:
    cid = int(args["category_id"])
    new_name = args["new_name"]
    cat = database.get_category(cid)
    if not cat:
        raise ActionError("找不到分类 #%d" % cid)
    updated, error = database.rename_category(cid, new_name)
    if error:
        raise ActionError(error)
    return {"ok": True, "message": "分类「%s」已改名为「%s」" % (cat.get("name") or "", new_name), "refresh": True}


def _confirm_delete_category(uid: int, args: dict) -> tuple[dict, str, str]:
    cid = _int(args.get("category_id"), "category_id")
    cat = database.get_category(cid)
    if not cat:
        raise ActionError("找不到分类 #%d" % cid)
    return {"category_id": cid}, "删除分类「%s」" % (cat.get("name") or ""), "仅当分类下没有子分类和账单时才能删除"


def _tool_delete_category(uid: int, args: dict) -> dict:
    cid = int(args["category_id"])
    cat = database.get_category(cid)
    if not cat:
        raise ActionError("找不到分类 #%d" % cid)
    ok, error = database.delete_category(cid)
    if error:
        raise ActionError(error)
    if not ok:
        raise ActionError("删除分类失败")
    return {"ok": True, "message": "已删除分类「%s」" % (cat.get("name") or ""), "refresh": True}


def _confirm_settle_debt(uid: int, args: dict) -> tuple[dict, str, str]:
    did = _int(args.get("debt_id"), "debt_id")
    debt = database.get_debt(did)
    if not debt:
        raise ActionError("找不到编号 %d 的借贷" % did)
    if debt.get("status") == "paid":
        raise ActionError("这笔借贷已经结清了")
    date = _text(args.get("date"), "日期", max_len=20) or None
    label = "借出" if debt.get("type") == "lend" else "借入"
    detail = "%s「%s」%s，剩余 %s" % (label, debt.get("contact_name"), _money(debt.get("amount")), _money(debt.get("remaining")))
    return {"debt_id": did, "date": date}, "结清借贷 #%d" % did, detail


def _tool_settle_debt(uid: int, args: dict) -> dict:
    did = int(args["debt_id"])
    debt, record, error = database.settle_debt(did, args.get("date"))
    if error:
        raise ActionError(error)
    return {
        "ok": True,
        "message": "已结清与「%s」的借贷" % ((debt or {}).get("contact_name") or ""),
        "data": {"debt": debt, "record": record},
        "refresh": True,
    }


def _confirm_repay_debt(uid: int, args: dict) -> tuple[dict, str, str]:
    did = _int(args.get("debt_id"), "debt_id")
    debt = database.get_debt(did)
    if not debt:
        raise ActionError("找不到编号 %d 的借贷" % did)
    if debt.get("status") == "paid":
        raise ActionError("这笔借贷已经结清了")
    remaining = float(debt.get("remaining") or 0)
    amount = _num(args.get("amount"), "还款金额", minimum=0.01) if args.get("amount") not in (None, "") else remaining
    if amount > remaining + 0.005:
        raise ActionError("还款金额不能超过剩余待还 %s" % _money(remaining))
    account = _text(args.get("account"), "账户", max_len=40) or None
    date = _text(args.get("date"), "日期", max_len=20) or None
    detail = "向「%s」还款 %s（剩余 %s）" % (debt.get("contact_name"), _money(amount), _money(remaining))
    return {"debt_id": did, "amount": amount, "account": account, "date": date}, "借贷还款 #%d" % did, detail


def _tool_repay_debt(uid: int, args: dict) -> dict:
    did = int(args["debt_id"])
    debt, record, error = database.repay_debt(did, args["amount"], args.get("account"), args.get("date"))
    if error:
        raise ActionError(error)
    status = "已结清" if (debt or {}).get("status") == "paid" else "已还 %s，剩余 %s" % (
        _money(args["amount"]), _money((debt or {}).get("remaining") or 0)
    )
    return {
        "ok": True,
        "message": "还款成功：%s" % status,
        "data": {"debt": debt, "record": record},
        "refresh": True,
    }


def _confirm_update_budget(uid: int, args: dict) -> tuple[dict, str, str]:
    bid = _int(args.get("budget_id"), "budget_id")
    budget = database.get_budget(uid, bid)
    if not budget:
        raise ActionError("找不到这条预算")
    amount = _num(args.get("amount"), "预算金额", minimum=0.01)
    label = "总预算" if budget.get("scope") == "total" else "分类「%s」预算" % (budget.get("category_name") or "")
    detail = "%s 的%s：%s → %s" % (
        budget.get("period"), label, _money(budget.get("amount")), _money(amount)
    )
    return {"budget_id": bid, "amount": amount}, "修改预算金额", detail


def _tool_update_budget(uid: int, args: dict) -> dict:
    bid = int(args["budget_id"])
    budget = database.get_budget(uid, bid)
    if not budget:
        raise ActionError("找不到这条预算")
    updated = database.upsert_budget(
        uid, budget.get("scope") or "total", budget.get("category_id"),
        budget.get("period"), args["amount"],
    )
    if not updated:
        raise ActionError("预算保存失败")
    label = "总预算" if updated.get("scope") == "total" else "分类「%s」预算" % (updated.get("category_name") or "")
    return {
        "ok": True,
        "message": "已把 %s 的%s改为 %s" % (updated.get("period"), label, _money(updated.get("amount"))),
        "data": {"budget": updated},
        "refresh": True,
    }


def _find_recurring_template(uid: int, template_id: int) -> Optional[dict]:
    for item in database.list_recurring_templates(user_id=uid) or []:
        if int(item.get("id") or 0) == template_id:
            return item
    return None


def _confirm_delete_recurring(uid: int, args: dict) -> tuple[dict, str, str]:
    tid = _int(args.get("template_id"), "template_id")
    template = _find_recurring_template(uid, tid)
    if not template:
        raise ActionError("找不到编号 %d 的周期账单模板" % tid)
    detail = "「%s」每月 %d 号%s %s%s" % (
        template.get("name") or "",
        int(template.get("day_of_month") or 1),
        "收入" if template.get("record_type") == "income" else "支出",
        _money(template.get("amount")),
        ("，备注「%s」" % str(template.get("note"))[:20]) if template.get("note") else "",
    )
    return {"template_id": tid}, "删除周期账单「%s」" % (template.get("name") or ""), detail


def _tool_delete_recurring(uid: int, args: dict) -> dict:
    tid = int(args["template_id"])
    template = _find_recurring_template(uid, tid)
    if not template:
        raise ActionError("找不到编号 %d 的周期账单模板" % tid)
    ok = database.delete_recurring_template(tid, user_id=uid)
    if not ok:
        raise ActionError("删除周期账单模板失败")
    return {
        "ok": True,
        "message": "已删除周期账单「%s」" % (template.get("name") or ""),
        "data": {"template_id": tid},
        "refresh": True,
    }


def _confirm_reimburse_record(uid: int, args: dict) -> tuple[dict, str, str]:
    rid = _int(args.get("record_id"), "record_id")
    record = database.get_record(rid)
    if not record:
        raise ActionError("找不到编号 %d 的账单" % rid)
    if not record.get("is_reimbursable"):
        raise ActionError("账单 #%d 没有开启报销" % rid)
    total = round(float(record.get("total_reimbursement") or 0), 2)
    paid = round(float(record.get("reimbursed_amount") or 0), 2)
    remaining = round(total - paid, 2)
    if remaining <= 0:
        raise ActionError("账单 #%d 已经全部报销" % rid)
    amount = (
        _num(args.get("amount"), "报销金额", minimum=0.01)
        if args.get("amount") not in (None, "") else remaining
    )
    if amount > remaining + 0.005:
        raise ActionError("报销金额不能超过待报销 %s" % _money(remaining))
    account = _text(args.get("account"), "入账账户", max_len=40)
    if account:
        acc = _find_account(uid, account)
        if not acc:
            raise ActionError("找不到账户「%s」" % account)
        account = acc["name"]
    else:
        account = database.DEFAULT_ACCOUNT
        if not _find_account(uid, account):
            raise ActionError("请说明报销入账到哪个账户")
    date = _text(args.get("date"), "日期", max_len=20) or None
    params = {"record_id": rid, "amount": amount, "account": account, "date": date}
    detail = "把账单 #%d（%s）报销 %s 入账到「%s」" % (rid, _record_brief(record), _money(amount), account)
    return params, "报销入账 %s" % _money(amount), detail


def _tool_reimburse_record(uid: int, args: dict) -> dict:
    rid = int(args["record_id"])
    record, income_record, error = database.reimburse_record(
        rid, args.get("amount"), args.get("account"), args.get("date")
    )
    if error:
        raise ActionError(error)
    return {
        "ok": True,
        "message": "已报销入账 %s 到「%s」，并生成一条收入流水" % (
            _money((income_record or {}).get("amount") or args.get("amount")), args.get("account") or ""
        ),
        "data": {"record": record, "income_record": income_record},
        "refresh": True,
    }


def _batch_record_ids(args: dict) -> list[int]:
    raw = args.get("record_ids")
    if not isinstance(raw, list) or not raw:
        raise ActionError("record_ids 必须是非空数组，例如 [12, 15]")
    ids: list[int] = []
    for item in raw:
        rid = _int(item, "record_ids 里的编号")
        if rid not in ids:
            ids.append(rid)
    if len(ids) > 50:
        raise ActionError("一次最多批量修改 50 笔账单")
    return ids


_BATCH_UPDATE_KEYS = ("category", "note", "type")


def _confirm_batch_update_records(uid: int, args: dict) -> tuple[dict, str, str]:
    ids = _batch_record_ids(args)
    fields = {k: args.get(k) for k in _BATCH_UPDATE_KEYS if args.get(k) not in (None, "")}
    if not fields:
        raise ActionError("没有说要批量改哪一项（分类/备注/类型）")
    changes = []
    if fields.get("category"):
        cat_name = _text(fields["category"], "分类", max_len=30)
        cat_type = "income" if fields.get("type") == "income" else ("expense" if fields.get("type") in (None, "", "expense") else None)
        cat = _find_category(uid, cat_name, cat_type)
        if not cat:
            raise ActionError("找不到分类「%s」，请先用 list_categories 查看已有分类" % cat_name)
        fields["category"] = cat["name"]
        changes.append("分类改为「%s」" % cat["name"])
    if fields.get("type"):
        rtype = _text(fields["type"], "type", max_len=10)
        if rtype not in ("expense", "income", "transfer"):
            raise ActionError("type 只能是 expense / income / transfer")
        changes.append("类型改为 %s" % rtype)
    if fields.get("note"):
        changes.append("备注改为「%s」" % _text(fields["note"], "备注", max_len=60)[:20])
    records = []
    for rid in ids:
        record = database.get_record(rid)
        if not record:
            raise ActionError("找不到编号 %d 的账单" % rid)
        records.append(record)
    briefs = "；".join("#%d %s" % (r["id"], _record_brief(r)) for r in records[:4])
    if len(records) > 4:
        briefs += " 等 %d 笔" % len(records)
    detail = "将修改 %d 笔账单（%s）：%s" % (len(records), "，".join(changes), briefs[:240])
    params = {"record_ids": ids}
    params.update({k: _text(v, k, max_len=60) if k != "type" else v for k, v in fields.items()})
    return params, "批量修改 %d 笔账单" % len(records), detail


def _tool_batch_update_records(uid: int, args: dict) -> dict:
    ids = _batch_record_ids(args)
    for rid in ids:
        sub = {"record_id": rid}
        for key in _BATCH_UPDATE_KEYS:
            if args.get(key) not in (None, ""):
                sub[key] = args[key]
        _tool_update_record(uid, sub)
    return {
        "ok": True,
        "message": "已修改 %d 笔账单" % len(ids),
        "data": {"count": len(ids), "record_ids": ids},
        "refresh": True,
    }


# ---------------------------------------------------------------------------
# 工具注册表
# ---------------------------------------------------------------------------

def _tool(name: str, description: str, properties: Optional[dict] = None, required: Optional[list] = None) -> dict:
    return {
        "type": "function",
        "function": {
            "name": name,
            "description": description,
            "parameters": {
                "type": "object",
                "properties": properties or {},
                "required": required or [],
            },
        },
    }


_S = {"type": "string"}
_N = {"type": "number"}
_I = {"type": "integer"}
_B = {"type": "boolean"}

TOOL_SPECS = [
    # ---- 只读 ----
    _tool(
        "query_records",
        "查询账单明细，可按关键词、收支类型、分类、账户、日期/时间段、金额区间筛选并排序；"
        "返回 records 明细，以及按全部命中记录统计的 total_count/expense_total/income_total（不受 limit 截断）。"
        "用户问「最近记了什么/上个月某类花了多少/有没有超过100的某笔账」时用。"
        "按金额排序（amount_desc/amount_asc）且没传 type 时默认只查支出，避免转账混入；要查转账请显式传 type=transfer。",
        {
            "keyword": dict(_S, description="关键词，匹配备注/分类/账户"),
            "type": dict(_S, enum=["expense", "income", "transfer"]),
            "category": dict(_S, description="分类名，如 餐饮/外卖/交通"),
            "account": dict(_S, description="账户名，如 微信"),
            "period": dict(_S, description="时间段快捷值：today/yesterday/this_week/last_week/this_month/last_month/this_year/last_year/all/YYYY-MM/YYYY"),
            "start_date": dict(_S, description="开始日期 YYYY-MM-DD（优先于 period）"),
            "end_date": dict(_S, description="结束日期 YYYY-MM-DD（含当天）"),
            "min_amount": dict(_N, description="最小金额（含）"),
            "max_amount": dict(_N, description="最大金额（含）"),
            "sort": dict(_S, enum=["date_desc", "date_asc", "amount_desc", "amount_asc"], description="排序，默认 date_desc（最近优先）；按金额排序且未传 type 时默认只查支出"),
            "limit": dict(_I, description="返回明细条数，默认 10，最多 50"),
        },
    ),
    _tool(
        "get_summary",
        "查看收支汇总：收入、支出、结余、支出分类排行、账户总余额。"
        "period 支持 today/yesterday/this_week/last_week/this_month（默认）/last_month/this_year/last_year/all/YYYY-MM/YYYY；"
        "也可用 start_date+end_date 指定任意区间，或用 category/account 只看某分类/账户。",
        {
            "period": dict(_S, description="this_month / last_month / this_week / last_week / this_year / last_year / all / YYYY-MM / YYYY"),
            "start_date": dict(_S, description="开始日期 YYYY-MM-DD"),
            "end_date": dict(_S, description="结束日期 YYYY-MM-DD（含当天）"),
            "category": dict(_S, description="只看某个分类，如 餐饮"),
            "account": dict(_S, description="只看某个账户，如 微信"),
        },
    ),
    _tool("list_accounts", "查看全部账户及余额、分组、类型。", {}),
    _tool(
        "list_categories",
        "查看收支分类列表（含分类 id，供改名/删除分类时使用）。",
        {"type": dict(_S, enum=["expense", "income"])},
    ),
    _tool("list_budgets", "查看某月预算与执行情况（总预算、分类预算、已用、剩余）。", {"period": dict(_S, description="YYYY-MM，默认本月")}),
    _tool("list_debts", "查看借贷记录（含借贷 id、联系人、金额、已还、剩余、状态）。", {"status": dict(_S, enum=["unpaid", "paid"])}),
    _tool("list_contacts", "查看联系人列表（含联系人 id）。", {}),
    _tool("list_investments", "查看投资账户与持仓概览（市值、成本、盈亏）。", {}),
    _tool("list_recurring", "查看周期账单模板（含模板 id、名称、金额、每月几号、是否启用），删除前先用它查 id。", {}),
    _tool("list_reimbursements", "查看报销相关账单与进度。", {"status": dict(_S, enum=["all", "pending", "partial", "done"])}),
    _tool("list_fixed_deposits", "查看定期存款。", {"status": dict(_S)}),
    _tool("list_invoices", "查看发票记录。", {"status": dict(_S)}),
    _tool(
        "list_schedules",
        "查看日程/提醒列表（含日程 id、标题、日期、时间、重复规则）。用户问「我有哪些日程/12月27日有什么安排/查一下日程」时用；修改或删除日程前先用它查 id。",
        {
            "date": dict(_S, description="只查某天 YYYY-MM-DD"),
            "month": dict(_S, description="只查某月 YYYY-MM"),
        },
    ),
    # ---- 安全新增 / UI ----
    _tool(
        "add_record",
        "新增一笔收入或支出账单：只生成记账草稿卡片，用户点确认后才真正写入账本。用户说「记一笔/花了/收入」时用；金额必填。转账请用 add_transfer。",
        {
            "amount": dict(_N, description="金额，必须大于 0"),
            "type": dict(_S, enum=["expense", "income"], description="expense=支出（默认），income=收入"),
            "category": dict(_S, description="分类名，如 餐饮/交通；不确定时填 其他"),
            "note": dict(_S, description="备注/事由，简短"),
            "date": dict(_S, description="时间 YYYY-MM-DD HH:MM，默认现在"),
            "currency": dict(_S, description="三位币种代码如 CNY/USD，默认人民币"),
        },
        ["amount"],
    ),
    _tool(
        "set_budget",
        "设置当月预算（直接生效，已有同分类/同月预算会覆盖）：不传 category 设总预算；传 category 设该分类预算；金额必填。",
        {
            "amount": dict(_N, description="预算金额，必须大于 0"),
            "category": dict(_S, description="分类名，不传则为总预算"),
            "period": dict(_S, description="YYYY-MM，默认本月"),
        },
        ["amount"],
    ),
    _tool(
        "update_budget",
        "修改一条已有预算的金额（需用户确认后执行）。budget_id 从 list_budgets 获取。",
        {
            "budget_id": dict(_I, description="预算 id"),
            "amount": dict(_N, description="新的预算金额，必须大于 0"),
        },
        ["budget_id", "amount"],
    ),
    _tool(
        "create_account",
        "新建账户（直接生效）。",
        {
            "name": dict(_S, description="账户名，如 招商银行"),
            "balance": dict(_N, description="初始余额，默认 0"),
            "group": dict(_S, description="账户分组，如 资金账户/银行卡/现金；不确定可不传"),
            "type": dict(_S, enum=["normal", "investment"], description="普通账户或投资账户"),
            "kind": dict(_S, enum=["normal", "credit", "family"], description="普通/信用卡/家庭账户"),
            "currency": dict(_S, description="币种代码，默认 CNY"),
        },
        ["name"],
    ),
    _tool(
        "create_category",
        "新建收支分类（直接生效）。",
        {
            "name": dict(_S, description="分类名"),
            "type": dict(_S, enum=["expense", "income"], description="支出或收入分类，默认 expense"),
            "parent": dict(_S, description="父分类名（建二级分类时传）"),
        },
        ["name"],
    ),
    _tool(
        "create_contact",
        "新建联系人（直接生效）。",
        {
            "name": dict(_S, description="姓名"),
            "identity": dict(_S, description="关系，如 朋友/同事/家人"),
            "phone": dict(_S),
            "wechat": dict(_S),
        },
        ["name"],
    ),
    _tool(
        "create_debt",
        "新增一条借贷记录（直接生效）：借给别人用 debt_type=lend，向别人借入用 borrow；联系人不存在会自动创建。",
        {
            "contact": dict(_S, description="联系人姓名"),
            "amount": dict(_N, description="金额"),
            "debt_type": dict(_S, enum=["lend", "borrow"], description="lend=我借出（对方欠我），borrow=我借入（我欠对方）"),
            "account": dict(_S, description="资金账户，默认 现金"),
            "date": dict(_S, description="日期 YYYY-MM-DD，默认今天"),
            "due_date": dict(_S, description="到期日 YYYY-MM-DD，可空"),
            "interest": dict(_N, description="利息，默认 0"),
        },
        ["contact", "amount"],
    ),
    _tool(
        "create_recurring",
        "新建周期账单模板（直接生效，只建模板不自动记账）：如「每月15号交房租3000」「每月5号发工资」。",
        {
            "name": dict(_S, description="模板名称，如 房租/工资"),
            "amount": dict(_N, description="金额"),
            "record_type": dict(_S, enum=["expense", "income"], description="支出或收入，默认 expense"),
            "day_of_month": dict(_I, description="每月几号，1-31，默认 1"),
            "category": dict(_S, description="分类名，如 居住/工资薪酬"),
            "account": dict(_S, description="账户名，可空"),
            "note": dict(_S, description="备注，可空"),
        },
        ["name", "amount"],
    ),
    _tool(
        "create_schedule",
        "新建日程/提醒（直接生效）：如「12月27日高数期末考试」「每月15号交房租」。日期用公历 YYYY-MM-DD（相对日期按【当前日期】换算；只说月日没说年份时：今年没过就今年，已过就明年）；用户没说具体时间默认 09:00。",
        {
            "title": dict(_S, description="日程标题，如 高数期末考试"),
            "date": dict(_S, description="公历日期 YYYY-MM-DD"),
            "time": dict(_S, description="时间 HH:MM，默认 09:00"),
            "repeat": dict(_S, enum=["none", "yearly", "monthly"], description="不重复/每年/每月，默认 none"),
            "note": dict(_S, description="备注，可空"),
        },
        ["title", "date"],
    ),
    _tool(
        "set_theme",
        "切换应用主题（前端立即生效）。",
        {"mode": dict(_S, enum=["light", "dark", "system"], description="浅色/深色/跟随系统")},
        ["mode"],
    ),
    _tool(
        "navigate",
        "打开指定页面（前端立即生效）。",
        {"page": dict(_S, enum=["home", "assets", "bills", "charts", "profile", "calendar"])},
        ["page"],
    ),
    # ---- 需确认 ----
    _tool(
        "add_transfer",
        "账户间转账（需用户确认后执行）：从 account 转到 to_account。",
        {
            "account": dict(_S, description="转出账户名"),
            "to_account": dict(_S, description="转入账户名"),
            "amount": dict(_N, description="金额"),
            "fee": dict(_N, description="手续费，默认 0"),
            "note": dict(_S, description="备注，默认 转账"),
            "date": dict(_S, description="时间，默认现在"),
        },
        ["account", "to_account", "amount"],
    ),
    _tool(
        "update_record",
        "修改已有账单（需用户确认后执行）。只传要改的字段；用户没给 record_id 时，先调用 query_records 查到真实编号再改（说「它/那笔/最近一笔」也要先查），绝不猜编号。",
        {
            "record_id": dict(_I, description="账单编号 id"),
            "amount": _N,
            "type": dict(_S, enum=["expense", "income", "transfer"]),
            "category": _S,
            "note": _S,
            "date": dict(_S, description="YYYY-MM-DD HH:MM"),
            "account": _S,
            "to_account": _S,
            "fee": _N,
        },
        ["record_id"],
    ),
    _tool(
        "delete_record",
        "删除一笔账单（移入回收站，需用户确认后执行）。用户没给 record_id 时先用 query_records 查到真实编号（说「它/那笔/最近一笔」也要先查），绝不猜编号。",
        {"record_id": dict(_I, description="账单编号 id")},
        ["record_id"],
    ),
    _tool(
        "batch_update_records",
        "批量修改多笔账单的分类/备注/类型（需用户确认后执行，一次最多 50 笔）。"
        "用户说「把上个月超过100的外卖都改成大餐」这类批量操作时：先 query_records 查到所有 record_id，再调用本工具一次提交。",
        {
            "record_ids": {"type": "array", "items": _I, "description": "要修改的账单编号数组"},
            "category": dict(_S, description="统一改成的新分类名"),
            "note": dict(_S, description="统一改成的新备注"),
            "type": dict(_S, enum=["expense", "income", "transfer"]),
        },
        ["record_ids"],
    ),
    _tool(
        "delete_recurring",
        "删除周期账单模板（需用户确认后执行，只删模板不碰账目）。template_id 从 list_recurring 获取。",
        {"template_id": dict(_I, description="周期账单模板 id")},
        ["template_id"],
    ),
    _tool(
        "update_schedule",
        "修改已有日程的标题/日期/时间/重复/备注（需用户确认后执行）。schedule_id 从 list_schedules 获取，只传要改的字段。",
        {
            "schedule_id": dict(_I, description="日程 id"),
            "title": dict(_S),
            "date": dict(_S, description="YYYY-MM-DD"),
            "time": dict(_S, description="HH:MM"),
            "repeat": dict(_S, enum=["none", "yearly", "monthly"]),
            "note": dict(_S),
        },
        ["schedule_id"],
    ),
    _tool(
        "delete_schedule",
        "删除一条日程（需用户确认后执行）。schedule_id 从 list_schedules 获取。",
        {"schedule_id": dict(_I, description="日程 id")},
        ["schedule_id"],
    ),
    _tool(
        "reimburse_record",
        "把一条已开启报销的账单报销入账（需用户确认后执行）：会增加入账账户余额并生成一条收入流水。record_id 从 query_records 获取。",
        {
            "record_id": dict(_I, description="账单编号 id"),
            "amount": dict(_N, description="报销金额，不传默认结清剩余待报销"),
            "account": dict(_S, description="入账账户名，默认 现金"),
            "date": dict(_S, description="入账日期 YYYY-MM-DD，默认今天"),
        },
        ["record_id"],
    ),
    _tool(
        "delete_budget",
        "删除一条预算（需用户确认后执行）。预算 id 从 list_budgets 获取。",
        {"budget_id": dict(_I)},
        ["budget_id"],
    ),
    _tool(
        "update_account",
        "修改账户余额/分组/类型（需用户确认后执行）。余额修改会自动生成一条调整流水。",
        {
            "name": dict(_S, description="账户名"),
            "balance": dict(_N, description="新的余额"),
            "group": dict(_S, description="新分组"),
            "type": dict(_S, enum=["normal", "investment"]),
            "kind": dict(_S, enum=["normal", "credit", "family"]),
        },
        ["name"],
    ),
    _tool(
        "delete_account",
        "删除账户（需用户确认后执行；会连带移除该账户的投资持仓）。",
        {"name": dict(_S, description="账户名")},
        ["name"],
    ),
    _tool(
        "rename_category",
        "重命名分类（需用户确认后执行）。分类 id 从 list_categories 获取。",
        {"category_id": dict(_I), "new_name": dict(_S)},
        ["category_id", "new_name"],
    ),
    _tool(
        "delete_category",
        "删除分类（需用户确认后执行；分类下还有子分类或账单时会失败）。分类 id 从 list_categories 获取。",
        {"category_id": dict(_I)},
        ["category_id"],
    ),
    _tool(
        "settle_debt",
        "结清一笔借贷（需用户确认后执行）。debt_id 从 list_debts 获取。",
        {"debt_id": dict(_I), "date": dict(_S, description="结清日期，默认今天")},
        ["debt_id"],
    ),
    _tool(
        "repay_debt",
        "归还部分或全部借贷（需用户确认后执行）：会扣/加账户余额并生成流水。debt_id 从 list_debts 获取。",
        {"debt_id": dict(_I), "amount": dict(_N, description="还款金额，不传默认还清剩余"), "account": dict(_S), "date": dict(_S)},
        ["debt_id"],
    ),
]

_HANDLERS = {
    "query_records": _tool_query_records,
    "get_summary": _tool_get_summary,
    "list_accounts": _tool_list_accounts,
    "list_categories": _tool_list_categories,
    "list_budgets": _tool_list_budgets,
    "list_debts": _tool_list_debts,
    "list_contacts": _tool_list_contacts,
    "list_investments": _tool_list_investments,
    "list_recurring": _tool_list_recurring,
    "list_reimbursements": _tool_list_reimbursements,
    "list_fixed_deposits": _tool_list_fixed_deposits,
    "list_invoices": _tool_list_invoices,
    "add_record": _tool_add_record,
    "set_budget": _tool_set_budget,
    "create_account": _tool_create_account,
    "create_category": _tool_create_category,
    "create_contact": _tool_create_contact,
    "create_debt": _tool_create_debt,
    "create_recurring": _tool_create_recurring,
    "set_theme": _tool_set_theme,
    "navigate": _tool_navigate,
    "add_transfer": _tool_add_transfer,
    "update_record": _tool_update_record,
    "delete_record": _tool_delete_record,
    "batch_update_records": _tool_batch_update_records,
    "delete_budget": _tool_delete_budget,
    "update_budget": _tool_update_budget,
    "update_account": _tool_update_account,
    "delete_account": _tool_delete_account,
    "rename_category": _tool_rename_category,
    "delete_category": _tool_delete_category,
    "settle_debt": _tool_settle_debt,
    "repay_debt": _tool_repay_debt,
    "delete_recurring": _tool_delete_recurring,
    "reimburse_record": _tool_reimburse_record,
    "list_schedules": _tool_list_schedules,
    "create_schedule": _tool_create_schedule,
    "update_schedule": _tool_update_schedule,
    "delete_schedule": _tool_delete_schedule,
}

_CONFIRM_BUILDERS = {
    "add_transfer": _confirm_add_transfer,
    "update_record": _confirm_update_record,
    "delete_record": _confirm_delete_record,
    "batch_update_records": _confirm_batch_update_records,
    "delete_budget": _confirm_delete_budget,
    "update_budget": _confirm_update_budget,
    "update_account": _confirm_update_account,
    "delete_account": _confirm_delete_account,
    "rename_category": _confirm_rename_category,
    "delete_category": _confirm_delete_category,
    "settle_debt": _confirm_settle_debt,
    "repay_debt": _confirm_repay_debt,
    "delete_recurring": _confirm_delete_recurring,
    "reimburse_record": _confirm_reimburse_record,
    "update_schedule": _confirm_update_schedule,
    "delete_schedule": _confirm_delete_schedule,
}

# 需要用户二次确认的工具：/api/mascot/action 只允许执行这个集合里的工具
CONFIRM_TOOLS = frozenset(_CONFIRM_BUILDERS.keys())


def _parse_args(args: Any) -> dict:
    if isinstance(args, dict):
        return args
    if isinstance(args, str):
        text = args.strip()
        if not text:
            return {}
        try:
            parsed = json.loads(text)
        except (ValueError, TypeError):
            raise ActionError("参数不是合法 JSON")
        if not isinstance(parsed, dict):
            raise ActionError("参数必须是 JSON 对象")
        return parsed
    return {}


def execute(uid: int, name: str, args: Any = None, force: bool = False, user_text: Any = None) -> dict:
    """统一入口。永不抛异常（除极端编程错误），失败以 {"ok": False, "message": ...} 返回。

    user_text：用户这一轮的原话（可选）。用于日程日期兜底：只说「1月8日」没说年份、
    模型却写成今年已过去的日期时，自动顺延到明年；带年份/「去年」等表述时保持原样。
    """
    name = str(name or "").strip()
    handler = _HANDLERS.get(name)
    if handler is None:
        return {"ok": False, "message": "不支持的操作：%s" % name, "refresh": False}
    try:
        parsed = _parse_args(args)
        if isinstance(parsed, dict) and name in ("create_schedule", "update_schedule") and parsed.get("date"):
            parsed = dict(parsed)
            parsed["date"] = _infer_future_schedule_date(parsed.get("date"), user_text)
        if name in _CONFIRM_BUILDERS and not force:
            params, title, detail = _CONFIRM_BUILDERS[name](uid, parsed)
            return {
                "ok": True,
                "message": "这个操作需要你确认后才会执行",
                "needs_confirm": {"tool": name, "title": title, "detail": detail, "params": params},
                "refresh": False,
            }
        result = handler(uid, parsed)
        if not isinstance(result, dict):
            result = {"ok": True, "message": "操作完成"}
        result.setdefault("ok", True)
        result.setdefault("refresh", False)
        return result
    except ActionError as exc:
        return {"ok": False, "message": str(exc), "refresh": False}
    except Exception:
        # 数据库/代码异常不把堆栈或内部细节暴露给模型和用户
        return {"ok": False, "message": "操作没成功，稍后再试或换个说法", "refresh": False}


def result_for_model(result: dict) -> dict:
    """裁剪给模型看的工具结果：去掉大字段，限制长度。"""
    if not isinstance(result, dict):
        return {"ok": False, "message": "操作失败"}
    out = {"ok": bool(result.get("ok", True)), "message": result.get("message", "")}
    if not out["ok"]:
        # 失败时明确告诉模型这是可纠正的失败，引导它按 message 改参数重试或如实告知用户
        out["hint"] = "操作失败：请根据 message 修正参数后重试一次，或如实告诉用户原因，不要说已完成"
    for key in ("draft", "needs_confirm", "ui"):
        if result.get(key):
            out[key] = result[key]
    data = result.get("data")
    if data is not None:
        try:
            text = json.dumps(data, ensure_ascii=False, default=str)
        except (TypeError, ValueError):
            text = str(data)
        if len(text) <= 1600:
            out["data"] = data
        elif isinstance(data, dict) and isinstance(data.get("records"), list):
            # 明细太多：按条裁剪 records，保证给模型的是合法 JSON 且合计字段完整
            records = list(data["records"])
            total_count = data.get("total_count", len(records))
            slim = None
            for keep in range(len(records) - 1, -1, -1):
                candidate = dict(data)
                candidate["records"] = records[:keep]
                candidate["count"] = keep
                candidate["truncated"] = True
                candidate["total_count"] = total_count
                try:
                    if len(json.dumps(candidate, ensure_ascii=False, default=str)) <= 1600:
                        slim = candidate
                        break
                except (TypeError, ValueError):
                    break
            out["data"] = slim if slim is not None else (text[:1600] + "…")
        else:
            out["data"] = text[:1600] + "…"
    return out


# ---------------------------------------------------------------------------
# 确定性快路径：主题切换 / 打开页面（不经过模型，0 延迟、绝不"口头完成"）
# ---------------------------------------------------------------------------

_THEME_DARK_RE = re.compile(r"深色|暗色|夜间|黑夜|暗黑|黑色主题|黑色模式|夜间模式")
_THEME_LIGHT_RE = re.compile(r"浅色|亮色|白色|白天|日间|浅色模式|亮色模式")
_THEME_SYSTEM_RE = re.compile(r"跟随系统|系统主题|系统模式")
_THEME_VERB_RE = re.compile(r"切换|换|改|打开|开启|关闭|设置|变成|用|调")
_THEME_NOUN_RE = re.compile(r"(模式|主题)$")
_COMPOUND_RE = re.compile(r"然后|并且|顺便|同时|还有|再帮我|再帮我|接着")
_NAV_RE = re.compile(
    r"(?:打开|去|进入|跳到|切到|切换到|回到|返回)\s*[「“\"]?"
    r"(首页|主页|资产|账户|账单|流水|图表|统计|我的|设置|个人中心|日历)"
    r"[」”\"]?(?:页|页面|那页|一下)?"
)
_NAV_LABELS = {
    "首页": ("home", "首页"), "主页": ("home", "首页"),
    "资产": ("assets", "资产"), "账户": ("assets", "资产"),
    "账单": ("bills", "账单"), "流水": ("bills", "账单"),
    "图表": ("charts", "图表"), "统计": ("charts", "图表"),
    "我的": ("profile", "我的"), "设置": ("profile", "我的"), "个人中心": ("profile", "我的"),
    "日历": ("calendar", "日历"),
}


def quick_command(message: Any) -> Optional[dict]:
    """极简确定性指令：切换主题 / 打开某页。

    仅匹配「短句 + 单一意图」；含复合指令或问句一律返回 None 交给模型 Agent。
    返回 {"ui": {...}, "reply": str, "refresh": False}，不命中返回 None。
    """
    text = str(message or "").strip()
    if not text or len(text) > 24 or _COMPOUND_RE.search(text):
        return None
    if re.search(r"[?？]|吗$|呢$|怎么|如何|为什么|能不能|可以吗", text):
        return None

    mode = None
    if _THEME_SYSTEM_RE.search(text):
        mode = "system"
    elif _THEME_DARK_RE.search(text):
        mode = "dark"
    elif _THEME_LIGHT_RE.search(text):
        mode = "light"
    if mode and (mode == "system" or _THEME_VERB_RE.search(text) or _THEME_NOUN_RE.search(text)):
        label = {"light": "浅色", "dark": "深色", "system": "跟随系统"}[mode]
        return {
            "ui": {"type": "theme", "mode": mode},
            "reply": "已切换为%s模式。" % label,
            "refresh": False,
        }

    match = _NAV_RE.search(text)
    if match:
        page, label = _NAV_LABELS[match.group(1)]
        return {
            "ui": {"type": "navigate", "page": page},
            "reply": "已打开「%s」页。" % label,
            "refresh": False,
        }
    return None


# ---------------------------------------------------------------------------
# 确定性快路径：添加日程（不经过模型，0 延迟）
#
# 「帮我设置1月8日放假的日程」「1月8日放假提醒我」「明天下午3点开会」这类短句，
# 结构固定、字段明确，走模型要等 5~30 秒（免费模型波动大）。这里用纯正则解析
# 标题/日期/时间，直接调 create_schedule 落库；解析不出来的一律返回 None 交回模型，
# 宁可少命中也不猜错。
# ---------------------------------------------------------------------------

_SCHED_WEEKDAYS = {"一": 0, "二": 1, "三": 2, "四": 3, "五": 4, "六": 5, "日": 6, "天": 6}
_SCHED_CN_DIGITS = {
    "零": 0, "〇": 0, "一": 1, "二": 2, "两": 2, "三": 3,
    "四": 4, "五": 5, "六": 6, "七": 7, "八": 8, "九": 9,
}
_SCHED_CN_HOURS = {
    "一": 1, "二": 2, "两": 2, "三": 3, "四": 4, "五": 5, "六": 6,
    "七": 7, "八": 8, "九": 9, "十": 10, "十一": 11, "十二": 12,
}
_SCHED_TRIGGER_RE = re.compile(
    r"日程|提醒我|提醒一下|设个?提醒|定个?提醒|待办|备忘|闹钟|安排|计划|记得|别忘"
)
_SCHED_EVENT_RE = re.compile(
    r"开会|会议|面试|答辩|考试|复诊|就诊|体检|讲座|上课|约会|聚餐|纪念日|生日|"
    r"航班|高铁|火车|出发|值机|抢票|交房租|交水电|缴费|还款日|见客户|比赛|演出"
)
# 命中这些词说明不是「加日程」：查询/改删/周期模板/记账/金额，一律交回模型或别的链路
_SCHED_REJECT_RE = re.compile(
    r"删|改|修改|更新|取消|查|看一?下|有哪些|列出|什么|多少|几个|吗|呢|哪|[?？]|"
    r"预算|花了|买了|付了|收入|工资|转账|记一笔|记账|借|还钱|报销|周期|"
    r"每月|每天|每周|每年|重复|农历|阴历|阳历|元|块|￥|¥|买|卖|吃|喝|打车|加油"
)
_SCHED_FULL_DATE_RE = re.compile(r"(?:(\d{4})\s*年\s*)?(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]?")
_SCHED_ISO_DATE_RE = re.compile(r"(?<!\d)(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?!\d)")
_SCHED_SLASH_DATE_RE = re.compile(r"(?<!\d)(\d{1,2})[-/](\d{1,2})(?!\d)")
_SCHED_REL_DATE_RE = re.compile(r"大后天|后天|明天|明日|明晚|明早|今天|今日|今晚|今早")
_SCHED_WEEKDAY_RE = re.compile(r"(下下|下|本|这)?(?:个)?(?:周|星期|礼拜)([一二三四五六日天])")
_SCHED_BARE_DAY_RE = re.compile(r"(?<!\d)(\d{1,2})\s*[号日]")
_SCHED_PERIOD_PATTERN = r"(凌晨|早上|早晨|上午|中午|下午|傍晚|晚上|夜里|夜间)"
_SCHED_TIME_RE = re.compile(
    _SCHED_PERIOD_PATTERN
    + r"?\s*(\d{1,2}|[零〇一二两三四五六七八九十]{1,3})\s*[点:：时]\s*"
    r"(半|\d{1,2}|[零〇一二三四五六七八九十]{1,3})?\s*分?"
)
_SCHED_PERIOD_ONLY_RE = re.compile(_SCHED_PERIOD_PATTERN)
_SCHED_PERIOD_DEFAULT = {
    "凌晨": "06:00", "早上": "08:00", "早晨": "08:00", "上午": "09:00",
    "中午": "12:00", "下午": "14:00", "傍晚": "18:00", "晚上": "19:00",
    "夜里": "21:00", "夜间": "21:00",
}
_SCHED_LEAD_RE = re.compile(
    r"^(?:(?:设置|添加|新建|创建|建立|建|加|设|定|安排|记|写|录)"
    r"(?:一个|一条|一项|个|条|下|一下)?|"
    r"请|麻烦|帮我|帮忙|给我|为我|我要|我想|想要|要|你|提醒我|提醒一下|"
    r"记得|别忘|别忘了|的)+"
)
_SCHED_VERB_ONE_RE = re.compile(
    r"^(?:设置|添加|新建|创建|建立|建|加|设|定|安排|记|写|录|提醒)(?:一个|一条|一项|个|条|下|一下)?"
)
_SCHED_TAIL_RE = re.compile(
    r"(?:的)?(?:日程|提醒|待办|备忘|闹钟)(?:提醒|通知)?$|(?:提醒我|提醒一下|记得|别忘|别忘了)$"
)


def _sched_number(raw: Any) -> Optional[int]:
    text = str(raw or "").strip()
    if not text:
        return None
    if text.isdigit():
        return int(text)
    return _SCHED_CN_HOURS.get(text)


def _parse_schedule_date(text: str, today: datetime.date) -> Optional[tuple[str, tuple[int, int]]]:
    """从短句里抽日期 → (YYYY-MM-DD, 在原文里的 span)。只说月日没说年份：今年已过就算明年。"""
    match = _SCHED_ISO_DATE_RE.search(text)
    if match:
        try:
            day = datetime.date(int(match.group(1)), int(match.group(2)), int(match.group(3)))
        except ValueError:
            day = None
        if day is not None:
            return day.isoformat(), match.span()

    match = _SCHED_FULL_DATE_RE.search(text)
    if match:
        year = int(match.group(1)) if match.group(1) else None
        month, day_num = int(match.group(2)), int(match.group(3))
        try:
            if year is not None:
                day = datetime.date(year, month, day_num)
            else:
                day = datetime.date(today.year, month, day_num)
                if day < today:
                    day = datetime.date(today.year + 1, month, day_num)
        except ValueError:
            return None
        return day.isoformat(), match.span()

    match = _SCHED_SLASH_DATE_RE.search(text)
    if match:
        month, day_num = int(match.group(1)), int(match.group(2))
        try:
            day = datetime.date(today.year, month, day_num)
            if day < today:
                day = datetime.date(today.year + 1, month, day_num)
        except ValueError:
            day = None
        if day is not None:
            return day.isoformat(), match.span()

    match = _SCHED_REL_DATE_RE.search(text)
    if match:
        offsets = {
            "今天": 0, "今日": 0, "今晚": 0, "今早": 0,
            "明天": 1, "明日": 1, "明晚": 1, "明早": 1, "后天": 2, "大后天": 3,
        }
        offset = offsets.get(match.group(0))
        if offset is not None:
            return (today + datetime.timedelta(days=offset)).isoformat(), match.span()

    match = _SCHED_WEEKDAY_RE.search(text)
    if match:
        prefix = match.group(1) or ""
        target = _SCHED_WEEKDAYS[match.group(2)]
        monday = today - datetime.timedelta(days=today.weekday())
        if prefix == "下下":
            base = monday + datetime.timedelta(days=14)
        elif prefix == "下":
            base = monday + datetime.timedelta(days=7)
        else:
            base = monday
        day = base + datetime.timedelta(days=target)
        if day < today:
            day += datetime.timedelta(days=7)
        return day.isoformat(), match.span()

    match = _SCHED_BARE_DAY_RE.search(text)
    if match:
        day_num = int(match.group(1))
        if 1 <= day_num <= 31:
            try:
                day = datetime.date(today.year, today.month, day_num)
                if day < today:
                    month = today.month + 1
                    year = today.year
                    if month > 12:
                        month, year = 1, year + 1
                    day = datetime.date(year, month, day_num)
            except ValueError:
                return None
            return day.isoformat(), match.span()
    return None


def _parse_schedule_time(text: str) -> tuple[Optional[str], Optional[tuple[int, int]]]:
    """抽时刻 → ("HH:MM", span)。只说「下午」没给点数按 14:00 等常用时段兜底。"""
    match = _SCHED_TIME_RE.search(text)
    if match:
        period = match.group(1)
        hour = _sched_number(match.group(2))
        minute_raw = match.group(3)
        minute = 0
        if minute_raw:
            if minute_raw == "半":
                minute = 30
            else:
                minute_val = _sched_number(minute_raw)
                if minute_val is None or not (0 <= minute_val <= 59):
                    return None, None
                minute = minute_val
        if hour is None or not (0 <= hour <= 24):
            return None, None
        if period in ("下午", "傍晚", "晚上", "夜里", "夜间") and hour < 12:
            hour += 12
        elif period == "中午" and hour < 11:
            hour += 12
        elif period == "凌晨" and hour == 12:
            hour = 0
        if hour == 24:
            hour = 0
        return "%02d:%02d" % (hour, minute), match.span()

    match = _SCHED_PERIOD_ONLY_RE.search(text)
    if match:
        return _SCHED_PERIOD_DEFAULT.get(match.group(1), "09:00"), match.span()
    return None, None


def _extract_schedule_title(text: str, spans: list[tuple[int, int]]) -> str:
    """把日期/时间片段挖掉，再剥掉礼貌前缀、动词和「的日程/提醒我」尾巴，剩下的就是标题。"""
    pieces: list[str] = []
    cursor = 0
    for start, end in sorted(spans):
        if start > cursor:
            pieces.append(text[cursor:start])
        cursor = max(cursor, end)
    if cursor < len(text):
        pieces.append(text[cursor:])
    title = "".join(pieces)
    for _ in range(4):
        before = title
        title = title.strip(" \t，,。.！!？?、~～;；:：")
        title = _SCHED_LEAD_RE.sub("", title, count=1)
        title = _SCHED_VERB_ONE_RE.sub("", title, count=1)
        title = _SCHED_TAIL_RE.sub("", title, count=1)
        if title == before:
            break
    title = title.strip(" \t，,。.！!？?、~～;；:：")
    title = re.sub(r"\s+", "", title)
    return title


def quick_schedule(message: Any, today: Optional[datetime.date] = None) -> Optional[dict]:
    """「加日程」确定性快路径：命中返回 {"tool": "create_schedule", "args": {...}}，否则 None。

    只吃短句（≤40 字）+ 单一意图 + 明确日期；问句、改删、周期、记账、带金额的一律不碰。
    """
    text = str(message or "").strip()
    if not text or len(text) > 40:
        return None
    if _COMPOUND_RE.search(text) or _SCHED_REJECT_RE.search(text):
        return None
    has_trigger = bool(_SCHED_TRIGGER_RE.search(text))
    has_event = bool(_SCHED_EVENT_RE.search(text))
    if not has_trigger and not has_event:
        return None

    base = today if isinstance(today, datetime.date) else _now().date()
    parsed_date = _parse_schedule_date(text, base)
    if parsed_date is None:
        return None
    date_iso, date_span = parsed_date
    if not _valid_day(date_iso):
        return None

    time_text, time_span = _parse_schedule_time(text)
    if time_text is None:
        if re.search(r"今晚|明晚", text):
            time_text = "19:00"
        elif re.search(r"今早|明早", text):
            time_text = "08:00"
        else:
            time_text = "09:00"
    if not re.match(r"^([01]\d|2[0-3]):[0-5]\d$", time_text):
        return None

    # 日期/时间前紧跟的「在/于」一起挖掉，避免标题里残留「在放假」
    spans: list[tuple[int, int]] = []
    for span in (date_span, time_span):
        if not span:
            continue
        start, end = span
        if start > 0 and text[start - 1] in "在于":
            start -= 1
        spans.append((start, end))
    title = _extract_schedule_title(text, spans)
    if not title or len(title) > 20:
        return None
    if title in ("的", "了", "一下"):
        return None
    return {
        "tool": "create_schedule",
        "args": {"title": title, "date": date_iso, "time": time_text, "repeat": "none"},
    }


# ---------------------------------------------------------------------------
# 确定性快路径：常见时间段收支查询（「上个月外卖花了多少」「这个月花了多少」）
#
# 这类句子只需要「时间段 + 可选分类/账户/关键词 + 支出/收入合计」，
# 走模型要 2 轮（调工具 + 生成回答）动辄 10~30 秒；这里直接查库、按模板出话术，
# 0 延迟且数字 100% 来自数据库。句式不完整/带分析诉求（预算、排行、对比、建议）的一律交回模型。
# ---------------------------------------------------------------------------

_QQ_RE = re.compile(
    r"^(?:请|帮我|帮忙|麻烦|你)?\s*(?:查一下|查查|查询|查|看看|看一下|问一下|统计一下|算一下|告诉我)?\s*"
    r"(?P<period>今天|今日|昨天|昨日|前天|本周|这周|上周|本月|这个月|上月|上个月|今年|去年|"
    r"\d{4}\s*年\s*\d{1,2}\s*月|\d{4}-\d{1,2})\s*(?:的|里|内)?\s*"
    r"(?P<scope>[\u4e00-\u9fa5A-Za-z]{1,6}?)?\s*"
    r"(?P<ask>一共花了多少|总共花了多少|共花了多少|一共支出多少|总共支出多少|花了多少钱|花了多少|"
    r"花销|花费|支出合计|支出多少|支出|消费了多少|消费多少|用了多少|"
    r"收入合计|收入多少|收入|赚了多少|进账多少|挣了多少)"
    r"\s*(?:了|呀|啊|呢|吗)?[?？。！!]*$"
)
_QQ_PERIOD_ALIAS = {
    "今天": "today", "今日": "today", "昨天": "yesterday", "昨日": "yesterday",
    "本周": "this_week", "这周": "this_week", "上周": "last_week",
    "本月": "this_month", "这个月": "this_month", "上月": "last_month", "上个月": "last_month",
    "今年": "this_year", "去年": "last_year",
}
_QQ_SCOPE_TOTAL = frozenset({"", "一共", "总共", "共", "全部", "所有", "都", "总的", "一共的", "全部的"})
_QQ_INCOME_RE = re.compile(r"收入|赚|进账|挣")


def quick_query_available(message: Any) -> bool:
    """纯正则判断「这句话是不是简单时间段收支查询」（不查库，给快路径分流用）。"""
    text = str(message or "").strip()
    if not text or len(text) > 24:
        return False
    if re.search(r"预算|超支|还剩|剩多少|最大|哪一?笔|哪类|排行|前三|对比|平均|每天|趋势|建议|为什么|怎么|如何|占比", text):
        return False
    return bool(_QQ_RE.match(text))


def _qq_period_args(period_text: str, today: datetime.date) -> dict:
    raw = re.sub(r"\s+", "", str(period_text or ""))
    if raw in _QQ_PERIOD_ALIAS:
        return {"period": _QQ_PERIOD_ALIAS[raw]}
    if raw == "前天":
        day = (today - datetime.timedelta(days=2)).isoformat()
        return {"start_date": day, "end_date": day}
    match = re.match(r"^(\d{4})年(\d{1,2})月$", raw)
    if match:
        return {"period": "%s-%02d" % (match.group(1), int(match.group(2)))}
    match = re.match(r"^(\d{4})-(\d{1,2})$", raw)
    if match:
        return {"period": "%s-%02d" % (match.group(1), int(match.group(2)))}
    return {}


def quick_query(uid: int, message: Any) -> Optional[dict]:
    """简单时间段收支查询 → 直接查库出话术（0 延迟）。不命中/查不到明确对象返回 None 交回模型。"""
    text = str(message or "").strip()
    if not quick_query_available(text):
        return None
    match = _QQ_RE.match(text)
    if not match:
        return None
    period_text = match.group("period")
    scope = (match.group("scope") or "").strip()
    ask = match.group("ask") or ""
    period_args = _qq_period_args(period_text, _now().date())
    if not period_args:
        return None
    rtype = "income" if _QQ_INCOME_RE.search(ask) else "expense"
    args: dict[str, Any] = {"period": period_args.get("period", ""), "type": rtype, "limit": 1}
    if period_args.get("start_date"):
        args["start_date"] = period_args["start_date"]
        args["end_date"] = period_args["end_date"]

    scope_label = ""
    if scope not in _QQ_SCOPE_TOTAL:
        # 先看是不是账户名，再看是不是分类名，都不是就当备注/商户关键词
        account_names = [str(item.get("name") or "") for item in _accounts(uid)]
        category_names = [str(item.get("name") or "") for item in _categories_flat(uid)]
        if scope in account_names:
            args["account"] = scope
            scope_label = "账户「%s」" % scope
        elif scope in category_names or any(scope in name for name in category_names):
            args["category"] = scope
            scope_label = "「%s」" % scope
        else:
            args["keyword"] = scope
            scope_label = "「%s」" % scope

    result = _tool_query_records(uid, args)
    data = result.get("data") or {}
    count = int(data.get("total_count") or 0)
    # 词命中了分类名但该分类下 0 笔：可能用户是记在别的分类、备注里写了这个词 → 退一步按关键词再查一次
    if count <= 0 and args.get("category"):
        retry_args = dict(args)
        retry_args.pop("category", None)
        retry_args["keyword"] = scope
        result = _tool_query_records(uid, retry_args)
        data = result.get("data") or {}
        count = int(data.get("total_count") or 0)
    amount = float(data.get("income_total" if rtype == "income" else "expense_total") or 0)
    kind = "收入" if rtype == "income" else "支出"
    label = period_text + ("的" if scope_label else "")
    if count <= 0:
        reply = "%s%s没有查到%s记录。" % (label, scope_label, kind)
    else:
        reply = "%s%s共 %d 笔%s，合计 ¥%.2f。" % (label, scope_label, count, kind, amount)
    return {
        "reply": reply,
        "data": {"count": count, "amount": round(amount, 2), "type": rtype},
        "refresh": False,
    }


# ---------------------------------------------------------------------------
# 按指令裁剪工具集：只把这一轮用得到的工具发给模型（降输入 token、提速）
# ---------------------------------------------------------------------------

_CORE_TOOL_NAMES = ("query_records", "get_summary", "list_accounts", "list_categories")

_TOOL_GROUPS: list[tuple[re.Pattern, tuple[str, ...]]] = [
    (re.compile(r"预算|超支|额度|还剩多少|剩多少"), ("list_budgets", "set_budget", "update_budget", "delete_budget")),
    (re.compile(r"记一笔|记账|记一下|记个|记下|添加一笔|新增一笔|花了|消费了|收入了|买了|吃了|喝了|加油|打车"), ("add_record",)),
    (re.compile(r"删|修改|改成|改为|更新|批量|重命名|改一下|改掉|回收站|编辑"), ("update_record", "delete_record", "batch_update_records")),
    (re.compile(r"转账"), ("add_transfer",)),
    (re.compile(r"报销"), ("list_reimbursements", "reimburse_record")),
    (re.compile(r"账户|余额|银行卡|信用卡|现金"), ("create_account", "update_account", "delete_account")),
    (re.compile(r"分类"), ("create_category", "rename_category", "delete_category")),
    (re.compile(r"借|欠|还款|归还|结清|联系人|通讯录"), ("list_contacts", "create_contact", "list_debts", "create_debt", "settle_debt", "repay_debt")),
    (re.compile(r"周期|定期账单|每月|每个月|自动扣款"), ("list_recurring", "create_recurring", "delete_recurring")),
    (re.compile(r"日程|提醒|日历|安排|计划|生日|纪念日|考试|会议|约会"), ("list_schedules", "create_schedule", "update_schedule", "delete_schedule")),
    (re.compile(r"投资|持仓|基金|股票|市值|盈亏|收益"), ("list_investments",)),
    (re.compile(r"定存|定期存款"), ("list_fixed_deposits",)),
    (re.compile(r"发票"), ("list_invoices",)),
    (re.compile(r"主题|深色|浅色|夜间|暗色|亮色|打开|跳转|跳到|切换到|切换成|页面|首页|账单页|图表页|资产页|日历页"), ("set_theme", "navigate")),
]


def select_tools(message: Any) -> list[dict]:
    """按用户这句话裁剪工具列表：核心查询工具 + 命中的业务组；全不命中则给全量。

    只影响「发给模型的工具定义体积」，不影响 execute() 能执行的工具集合；
    宁可多给一组（避免漏工具），也不让模型拿不到需要的能力。
    """
    text = str(message or "").strip()
    names: list[str] = list(_CORE_TOOL_NAMES)
    matched = False
    if text:
        for pattern, group in _TOOL_GROUPS:
            if pattern.search(text):
                matched = True
                for name in group:
                    if name not in names:
                        names.append(name)
    if not matched:
        return list(TOOL_SPECS)
    return [spec for spec in TOOL_SPECS if spec["function"]["name"] in names]
