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
    start_date = _text(args.get("start_date"), "start_date", max_len=10)
    end_date = _text(args.get("end_date"), "end_date", max_len=10)
    limit = _int(args.get("limit"), "limit", minimum=1) if args.get("limit") not in (None, "") else 10
    limit = min(limit, 50)

    conn = database.get_conn()
    try:
        where = ["user_id = ?", "deleted_at IS NULL"]
        params: list[Any] = [uid]
        if rtype:
            where.append("type = ?")
            params.append(rtype)
        if category:
            cat = _find_category(uid, category)
            if cat:
                where.append("(category_id = ? OR category = ?)")
                params.extend([cat["id"], cat["name"]])
            else:
                where.append("category LIKE ?")
                params.append("%" + category + "%")
        if account:
            where.append("(account = ? OR (type = 'transfer' AND to_account = ?))")
            params.extend([account, account])
        if keyword:
            where.append("(note LIKE ? OR category LIKE ? OR account LIKE ? OR to_account LIKE ?)")
            like = "%" + keyword + "%"
            params.extend([like, like, like, like])
        if start_date:
            where.append("substr(date, 1, 10) >= ?")
            params.append(start_date[:10])
        if end_date:
            where.append("substr(date, 1, 10) <= ?")
            params.append(end_date[:10])
        sql = (
            "SELECT id, date, type, amount, category, account, to_account, note "
            "  FROM records WHERE " + " AND ".join(where) + " ORDER BY id DESC LIMIT ?"
        )
        params.append(limit)
        rows = conn.execute(sql, params).fetchall()
    finally:
        conn.close()

    records = []
    expense_total = 0.0
    income_total = 0.0
    for row in rows:
        item = dict(row)
        item["date"] = str(item.get("date") or "")[:16]
        item["amount"] = round(float(item.get("amount") or 0), 2)
        item["note"] = str(item.get("note") or "")[:40]
        if item.get("type") == "expense":
            expense_total += item["amount"]
        elif item.get("type") == "income":
            income_total += item["amount"]
        records.append(item)

    if not records:
        return {"ok": True, "message": "没有找到符合条件的账单", "data": {"count": 0, "records": []}, "refresh": False}
    message = "找到 %d 笔账单（支出合计 %s，收入合计 %s）" % (
        len(records), _money(expense_total), _money(income_total)
    )
    return {"ok": True, "message": message, "data": {"count": len(records), "records": records}, "refresh": False}


def _tool_get_summary(uid: int, args: dict) -> dict:
    period = _text(args.get("period"), "period", max_len=16) or "this_month"
    today = datetime.date.today()
    start = end = None
    label = "全部时间"
    if period in ("this_month", "month", "本月"):
        start = today.replace(day=1).isoformat()
        nxt = (today.replace(day=28) + datetime.timedelta(days=4)).replace(day=1)
        end = nxt.isoformat()
        label = today.strftime("%Y-%m")
    elif period in ("last_month", "上月", "上个月"):
        first = today.replace(day=1)
        prev_last = first - datetime.timedelta(days=1)
        start = prev_last.replace(day=1).isoformat()
        end = first.isoformat()
        label = prev_last.strftime("%Y-%m")
    elif period in ("this_year", "year", "今年"):
        start = today.replace(month=1, day=1).isoformat()
        end = today.replace(year=today.year + 1, month=1, day=1).isoformat()
        label = "%d 年" % today.year
    elif period == "all":
        pass
    elif len(period) == 7 and period[4] == "-":
        start = period + "-01"
        year, month = int(period[:4]), int(period[5:7])
        end = "%04d-%02d-01" % (year + 1, 1) if month == 12 else "%04d-%02d-01" % (year, month + 1)
        label = period
    else:
        raise ActionError("period 只能是 this_month / last_month / this_year / all / YYYY-MM")

    conn = database.get_conn()
    try:
        where = ["user_id = ?", "deleted_at IS NULL", "type IN ('income', 'expense')",
                 "(exclude_from_stats IS NULL OR exclude_from_stats = 0)"]
        params: list[Any] = [uid]
        if start and end:
            where.append("date >= ? AND date < ?")
            params.extend([start, end])
        rows = conn.execute(
            "SELECT type, COALESCE(SUM(amount), 0) AS total, COUNT(*) AS cnt FROM records WHERE "
            + " AND ".join(where) + " GROUP BY type",
            params,
        ).fetchall()
        cat_rows = conn.execute(
            "SELECT category, COALESCE(SUM(amount), 0) AS total, COUNT(*) AS cnt FROM records WHERE "
            + " AND ".join(where + ["type = 'expense'"])
            + " GROUP BY category ORDER BY total DESC LIMIT 5",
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
            "income": income,
            "expense": expense,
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
    return {
        "ok": True,
        "message": "共 %d 个周期账单模板" % len(templates),
        "data": {"templates": templates[:30]},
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
        params["category"] = cat_name
        changes.append("分类「%s」→「%s」" % (old.get("category") or "", cat_name))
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
        if cat:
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
        "查询账单明细，可按关键词、收支类型、分类、账户、日期范围筛选；用户问「最近记了什么/某类花了多少/有没有某笔账」时用。",
        {
            "keyword": dict(_S, description="关键词，匹配备注/分类/账户"),
            "type": dict(_S, enum=["expense", "income", "transfer"]),
            "category": dict(_S, description="分类名，如 餐饮"),
            "account": dict(_S, description="账户名，如 微信"),
            "start_date": dict(_S, description="开始日期 YYYY-MM-DD"),
            "end_date": dict(_S, description="结束日期 YYYY-MM-DD"),
            "limit": dict(_I, description="返回条数，默认 10，最多 50"),
        },
    ),
    _tool(
        "get_summary",
        "查看收支汇总：收入、支出、支出分类排行、账户总余额。period 可选 this_month（默认本月）/last_month/this_year/all/YYYY-MM。",
        {"period": dict(_S, description="this_month / last_month / this_year / all / YYYY-MM")},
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
    _tool("list_recurring", "查看周期账单模板（定期账单）。", {}),
    _tool("list_reimbursements", "查看报销相关账单与进度。", {"status": dict(_S, enum=["all", "pending", "partial", "done"])}),
    _tool("list_fixed_deposits", "查看定期存款。", {"status": dict(_S)}),
    _tool("list_invoices", "查看发票记录。", {"status": dict(_S)}),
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
        "设置当月预算（直接生效）：不传 category 设总预算；传 category 设该分类预算；金额必填。",
        {
            "amount": dict(_N, description="预算金额，必须大于 0"),
            "category": dict(_S, description="分类名，不传则为总预算"),
            "period": dict(_S, description="YYYY-MM，默认本月"),
        },
        ["amount"],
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
        "修改已有账单（需用户确认后执行）。只传要改的字段；用户没给 record_id 时先用 query_records 查到。",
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
        "删除一笔账单（移入回收站，需用户确认后执行）。用户没给 record_id 时先用 query_records 查到。",
        {"record_id": dict(_I, description="账单编号 id")},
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
    "set_theme": _tool_set_theme,
    "navigate": _tool_navigate,
    "add_transfer": _tool_add_transfer,
    "update_record": _tool_update_record,
    "delete_record": _tool_delete_record,
    "delete_budget": _tool_delete_budget,
    "update_account": _tool_update_account,
    "delete_account": _tool_delete_account,
    "rename_category": _tool_rename_category,
    "delete_category": _tool_delete_category,
    "settle_debt": _tool_settle_debt,
    "repay_debt": _tool_repay_debt,
}

_CONFIRM_BUILDERS = {
    "add_transfer": _confirm_add_transfer,
    "update_record": _confirm_update_record,
    "delete_record": _confirm_delete_record,
    "delete_budget": _confirm_delete_budget,
    "update_account": _confirm_update_account,
    "delete_account": _confirm_delete_account,
    "rename_category": _confirm_rename_category,
    "delete_category": _confirm_delete_category,
    "settle_debt": _confirm_settle_debt,
    "repay_debt": _confirm_repay_debt,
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


def execute(uid: int, name: str, args: Any = None, force: bool = False) -> dict:
    """统一入口。永不抛异常（除极端编程错误），失败以 {"ok": False, "message": ...} 返回。"""
    name = str(name or "").strip()
    handler = _HANDLERS.get(name)
    if handler is None:
        return {"ok": False, "message": "不支持的操作：%s" % name, "refresh": False}
    try:
        parsed = _parse_args(args)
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
    for key in ("draft", "needs_confirm", "ui"):
        if result.get(key):
            out[key] = result[key]
    data = result.get("data")
    if data is not None:
        try:
            text = json.dumps(data, ensure_ascii=False, default=str)
        except (TypeError, ValueError):
            text = str(data)
        out["data"] = data if len(text) <= 1600 else text[:1600] + "…"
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
