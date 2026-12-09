"""v0.16.20 · 财务洞察聚合 API（B4）

五个只读聚合端点，供给前端「图表看板（F9）」与「月度结单（F10）」：

    GET /api/insights/month-trend      本月每日支出 + 日均 + 月底预测
    GET /api/insights/month-compare    近 6 个月 收入 vs 支出
    GET /api/insights/sankey           收入分类 → 账户 → 支出分类（桑基图）
    GET /api/insights/category-rank    本月支出分类排行 TOP N
    GET /api/insights/monthly-report   月度结单全量数据（含消费人格 / 同比 / 连续记账）

设计约束（与契约一致，不要擅自放宽）
----------------------------------
1. **多用户隔离**：所有 SQL 一律显式 `WHERE user_id = ?`，且 uid 只从 JWT
   （app.py 的 before_request 解析后放进 `g.current_user`）取，**绝不从 query /
   body 取 uid** —— 否则就是一个水平越权洞。缓存 key 天然含 uid。
2. **口径与既有统计接口对齐**（database.get_statistics / recent_7_days）：
   `deleted_at IS NULL` 必带；`type='transfer'`（转账）不计入收支，
   只在 type IN ('income','expense') 上做聚合，避免把「自己账户互转」算成收入或支出。
3. **缓存复用 cache_ext 现有体系**，不新建清理入口（cache_ext.py 不在本 agent
   的文件边界内）。做法照抄 `_statistics_cached(user_id, generation)`：
   每个端点一个 `@cache.memoize(timeout=600)` 的取数函数，签名带
   `generation = cache_ext.current_generation()`。写操作后
   `cache_ext.invalidate_record_caches()` 会 `_bump_generation()`，
   代际号一变，本文件所有缓存 key 自动作废 —— **这就是覆盖新缓存的机制**，
   不需要（也不允许）去改 cache_ext.py 里的 delete_memoized 列表。
4. **前端不崩**：任何异常都收敛成 `{"ok": false, "error": "..."}` + **HTTP 200**，
   由前端看 `ok` 分支；空数据返回空数组 / 0，不返回 500，也不返回 null 让前端崩。
5. **只读**：本模块不写库、不动余额、不做任何 UPDATE/INSERT/DELETE。

响应约定
-------
成功：`{"ok": true, ...payload}`（payload 各端点见下）
失败：`{"ok": false, "error": "中文提示", "code": "insight_error"}`，HTTP 200
参数非法（如 `month=2026-13`）：同样走 `ok:false` + 200，前端只需判断 `ok`。

月份参数
-------
四个按月聚合的端点都支持可选 `?month=YYYY-MM`；不传 = 服务器当天所在月。
显式支持 `month` 是为了：(a) 月度结单翻月；(b) 当月还没记账时仍能看历史月；
(c) 缓存 key 里永远是具体月份，跨月瞬间不会返回上个月的缓存。
"""

from __future__ import annotations

import calendar
import datetime
import functools
import re
import sys
import traceback

from flask import Blueprint, g, jsonify, request

import cache_ext
import database

insight_bp = Blueprint("insight_api_v01620", __name__)

CACHE_TIMEOUT = cache_ext.CACHE_TIMEOUT  # 600s，与 cache_ext 保持一致

MONTH_RE = re.compile(r"^(\d{4})-(\d{2})$")

# 分类排行 / 桑基图节点上限。330 条量级的真实数据里分类通常 8~12 个，
# 取 8 是为了手机上条形图 / 桑基图不糊成一团。
TOP_N = 8

# 桑基图三层：0 收入分类 → 1 账户 → 2 支出分类
LAYER_LABELS = ("收入", "账户", "支出")

# 消费人格规则：**逐条照抄 static/dashboard-v017.js 的 PERSONA_RULES**
# （v0.16.17 已上线，前端用它渲染 #v017-persona）。
# 前端判定式：top 分类名 indexOf(key) >= 0 且 ratio > threshold（严格大于），
# 命中第一条即停；全不命中 → 「精打细算 💰」。后端保持同一顺序、同一阈值、
# 同一「严格大于」与同一 indexOf 子串匹配语义，保证前后端人格不打架。
PERSONA_RULES = (
    {"key": "餐饮", "name": "干饭王", "emoji": "🍚", "kind": "food", "threshold": 0.5},
    {"key": "购物", "name": "剁手党", "emoji": "🛍️", "kind": "shopping", "threshold": 0.4},
    {"key": "交通", "name": "通勤达人", "emoji": "🚗", "kind": "commute", "threshold": 0.35},
    {"key": "娱乐", "name": "快乐玩家", "emoji": "🎮", "kind": "fun", "threshold": 0.3},
    {"key": "居住", "name": "租房一族", "emoji": "🏠", "kind": "home", "threshold": 0.45},
)
PERSONA_FALLBACK = {"name": "精打细算", "emoji": "💰", "kind": "thrifty"}

# 【已废弃，留注释防止有人再来加一遍】v0.16.20 曾短暂实现过「top1 无条件授衔」
# （TOP_TITLES：居住→房东的心头好、购物→购物车清道夫……）。主控复核后**收回**该指令：
#   1) 阈值放宽/兜底授衔会稀释标签可信度（"购物 31% 也叫剁手党"）；
#   2) 人格规则的另一半在 static/dashboard-v017.js，只改后端必然前后端两个人格；
#   3) 年度账单的好笑来自「真实数字 + 意外措辞」，不是硬贴头衔。
# 因此 persona **保持与 dashboard-v017.js 同规则同阈值**，结单的"梗"改由
# humor.topCategoryLine（事实句）+ humor.diversifiedLine（分散时的趣味补足）承担。
# 若产品以后确实要放开，必须"本文件 + dashboard-v017.js"同一次提交一起改。

# 【v0.16.22 已移除】原 GOAL_LINES 自嘲文案池（"距离存够第一桶金…"等）不再使用：
# 用户从没设过首付目标，任何"目标进度"文案都必须来自 /api/goals 的真实设置。
# 没设目标 → goalLine 空串（前端据此隐藏目标区），绝不编造用户的财务目标。


# ---------------------------------------------------------------------------
# 基础设施：鉴权 / 响应包装 / 月份与金额工具
# ---------------------------------------------------------------------------


def _current_uid():
    """从 JWT 上下文取当前用户 id；未登录返回 None。

    身份来源**只有** `g.current_user`（app.py `_identity_guard` 用 JWT 解出来的
    真实用户，且已回表校验存在）。不接受 query / body / header 里的任何 uid，
    这是防水平越权的第一道门。
    """
    try:
        user = g.get("current_user")
    except RuntimeError:  # 不在请求上下文（理论上不会发生，兜底不抛）
        return None
    if not user:
        return None
    try:
        uid = int(user["id"])
    except (KeyError, TypeError, ValueError):
        return None
    return uid if uid > 0 else None


def _require_user(view):
    """路由级二次确认（与 app.py 的 login_required 等价，但不引入循环 import）。"""

    @functools.wraps(view)
    def wrapped(*args, **kwargs):
        if _current_uid() is None:
            return jsonify(ok=False, error="请先登录", code="auth_required"), 401
        return view(*args, **kwargs)

    return wrapped


def _ok(payload):
    body = {"ok": True}
    body.update(payload)
    return jsonify(body)


def _fail(message, code="insight_error"):
    """统一的失败出口：HTTP 200 + ok:false，前端只判 ok，不写 try/catch 也不会崩。"""
    if isinstance(message, BaseException):
        print(
            "[insight_api] %s: %s" % (type(message).__name__, message),
            file=sys.stderr,
            flush=True,
        )
        traceback.print_exc()
        detail = "财务洞察数据暂时无法生成，请稍后重试"
    else:
        detail = str(message)
    return jsonify(ok=False, error=detail, code=code), 200


def _today():
    return datetime.date.today()


def _month_index(year, month):
    """年月 → 连续整数下标，方便做月份加减（跨年自动进位）。"""
    return year * 12 + (month - 1)


def _from_index(index):
    return index // 12, index % 12 + 1


def _month_key(year, month):
    return "%04d-%02d" % (year, month)


def _parse_month(value):
    """'YYYY-MM' → (year, month)；空 / 非法 → None（绝不抛异常）。"""
    if not isinstance(value, str):
        return None
    match = MONTH_RE.match(value.strip())
    if not match:
        return None
    year, month = int(match.group(1)), int(match.group(2))
    if not (1 <= month <= 12) or not (1970 <= year <= 2999):
        return None
    return year, month


def _month_or_now(value):
    """把可选 month 解析成确定的 'YYYY-MM'。

    默认月在这里就固化，保证缓存 key 永远是具体月份：跨月那一瞬间不会命中
    上个月的缓存（否则 1 号凌晨可能看到上个月的曲线）。
    """
    parsed = _parse_month(value)
    if parsed is None:
        today = _today()
        parsed = (today.year, today.month)
    return _month_key(*parsed)


def _month_bounds(year, month):
    """返回 (start, end, days)。区间左闭右开，直接用字符串比较。

    records.date 是 'YYYY-MM-DD HH:MM' 文本，与既有代码（monthly_settlement）
    保持同一写法：'2026-11-30 23:59' < '2026-12-01 00:00' 成立，跨月不会漏账。
    """
    days = calendar.monthrange(year, month)[1]
    start = "%04d-%02d-01 00:00" % (year, month)
    next_year, next_month = _from_index(_month_index(year, month) + 1)
    end = "%04d-%02d-01 00:00" % (next_year, next_month)
    return start, end, days


def _money(value):
    """任意值 → 两位小数 float；脏数据一律当 0，绝不让接口 500。"""
    try:
        return round(float(value or 0), 2)
    except (TypeError, ValueError):
        return 0.0


def _money_text(value):
    """金额文案：千分位 + 两位小数，给幽默文案直接用。"""
    return "{:,.2f}".format(_money(value))


def _pct(part, whole):
    """占比（0~100，两位小数）。分母 0 时回 0，不抛 ZeroDivisionError。"""
    part, whole = _money(part), _money(whole)
    if whole <= 0:
        return 0.0
    return round(part / whole * 100.0, 2)


def _goal_money(value):
    """目标文案金额：不带千分位、整数免小数（¥3000 / ¥100000），便于审计对拍。"""
    v = _money(value)
    if abs(v - round(v)) < 1e-9:
        return "%d" % int(round(v))
    return "%.2f" % v


def _goal_line_for(user_id, income, expense):
    """基于用户真实目标生成结单文案；没设目标 / 目标脏数据 → 空串。

    口径（v0.16.22 契约，简化版，不累计历史月份）：
      savings → 本月结余 = 收入 - 支出；进度 = 结余 / 目标；剩余 = 目标 - 结余。
      expense → 本月支出 直接与目标月度上限对比，达成 / 超出都说真实数字。
    只按当月切片，与结单其它数字（income/expense/net）同口径，避免两处打架。
    """
    goal = database.get_user_goal(user_id)
    if not goal:
        return ""
    name = goal.get("name") or ""
    target = _money(goal.get("targetAmount"))
    if target <= 0:
        return ""
    gtype = goal.get("type")
    if gtype == database.USER_GOAL_TYPE_SAVINGS:
        net = _money(income - expense)
        pct = round(net / target * 100.0, 1)
        remain = round(target - net, 2)
        if remain < 0:
            remain = 0.0
        return "「%s」目标 ¥%s，这个月结余 ¥%s，已完成 %s%%（还差 ¥%s）。" % (
            name, _goal_money(target), _goal_money(net), pct, _goal_money(remain)
        )
    if gtype == database.USER_GOAL_TYPE_EXPENSE:
        spent = _money(expense)
        if spent <= target:
            return "「%s」目标每月 ≤¥%s，本月已花 ¥%s，达成！" % (
                name, _goal_money(target), _goal_money(spent)
            )
        return "「%s」目标每月 ≤¥%s，本月已花 ¥%s，超出 ¥%s。" % (
            name, _goal_money(target), _goal_money(spent), _goal_money(spent - target)
        )
    return ""


def _change_pct(current, previous):
    """环比百分比。上月为 0 时没有「增长百分比」可言，返回 None（前端显示「上月无数据」）。"""
    current, previous = _money(current), _money(previous)
    if previous <= 0:
        return None
    return round((current - previous) / previous * 100.0, 1)


def _connect():
    """复用 database 的连接层：SQLAlchemy / db_compat / 原生 sqlite3 三态由它决定。

    用 database.get_conn() 而不是自己 sqlite3.connect，是为了让
    `ZHZ_SQLITE_PATH`（QA 隔离库）与 `DB_URI`（MySQL）两条路都自动生效。
    """
    return database.get_conn()


# ---------------------------------------------------------------------------
# 1) 本月每日支出 + 日均 + 月底预测
# ---------------------------------------------------------------------------


def _month_trend_impl(user_id, month_key):
    """month-trend 取数实现（无缓存，纯函数式）。

    口径
    ----
    * 只算 `type='expense'`，`deleted_at IS NULL`，`user_id=?`；
    * 按 **自然日** 分组（`substr(date,1,10)`），缺账的天补 0，保证折线连续；
    * 当月只回「已过去的天」（1 号~今天），历史月回整月，未来月回空数组。

    预测取值（契约要求「两者取较稳者」，这里明确选**较小值**）
    -------------------------------------------------------
    两个候选：
      A. 已发生日均 = 本月已花总额 / 已过天数   —— 样本长但会被月初的空窗期稀释；
      B. 近 7 个「有账日」日均 = 最近 7 个有支出记录的自然日总额 / 天数
         —— 更贴近近期节奏，但样本短、且容易被一笔大额（如交房租）拉爆。
    规则：近 7 有账日样本 ≥3 天时，取 A、B **较小者**；否则用 A。
    为什么取小：这是给用户看的「月底预测」，宁可略保守（低）也不要虚高 ——
    虚高的预测会让人误以为已经超支而产生焦虑，低估只是最后「惊喜」。
    实际选用了哪一个口径会通过 `forecastBasis` / `elapsedDailyAvg` /
    `recent7DailyAvg` 三个字段原样暴露，前端和验收都能复核，不做黑盒。
    """
    today = _today()
    year, month = int(month_key[:4]), int(month_key[5:7])
    index = _month_index(year, month)
    current_index = _month_index(today.year, today.month)

    start, end, total_days = _month_bounds(year, month)
    if index == current_index:
        elapsed = today.day                     # 当月：1 号到今天
    elif index > current_index:
        elapsed = 0                             # 未来月：没有任何已发生数据
    else:
        elapsed = total_days                    # 历史月：整月

    conn = _connect()
    try:
        rows = conn.execute(
            "SELECT substr(date, 1, 10) AS d, SUM(amount) AS amount "
            "FROM records "
            "WHERE user_id = ? AND deleted_at IS NULL AND type = 'expense' "
            "  AND date IS NOT NULL AND date <> '' AND date >= ? AND date < ? "
            "  AND (exclude_from_stats IS NULL OR exclude_from_stats = 0) "
            "GROUP BY substr(date, 1, 10) ORDER BY d ASC",
            (user_id, start, end),
        ).fetchall()
    finally:
        conn.close()

    spent_by_day = {}
    for row in rows:
        day_key = (row["d"] or "")[:10]
        if not day_key:
            continue
        spent_by_day[day_key] = spent_by_day.get(day_key, 0.0) + _money(row["amount"])

    days = []
    for day in range(1, elapsed + 1):
        day_key = "%04d-%02d-%02d" % (year, month, day)
        days.append({"date": day_key, "amount": _money(spent_by_day.get(day_key, 0.0))})

    total_spent = _money(sum(spent_by_day.values()))
    elapsed_avg = _money(total_spent / elapsed) if elapsed > 0 else 0.0

    active_days = [d for d in sorted(spent_by_day) if spent_by_day[d] > 0]
    recent_days = active_days[-7:]
    recent_total = sum(spent_by_day[d] for d in recent_days)
    recent_avg = _money(recent_total / len(recent_days)) if recent_days else 0.0

    if elapsed <= 0:
        forecast_avg, basis = 0.0, "empty"
    elif len(recent_days) >= 3 and recent_avg > 0 and elapsed_avg > 0:
        if recent_avg <= elapsed_avg:
            forecast_avg, basis = recent_avg, "recent7"
        else:
            forecast_avg, basis = elapsed_avg, "elapsed"
    else:
        forecast_avg, basis = elapsed_avg, "elapsed"

    if index < current_index:
        # 月已结束：预测即事实，直接用实际总额（避免 0 支出日把均值摊薄后又乘回去的误差）
        projected = total_spent
    else:
        projected = _money(forecast_avg * total_days)

    return {
        "month": month_key,
        "days": days,
        "dailyAvg": forecast_avg,           # 前端 markLine「日均 ¥XX」用这个（与预测同口径）
        "projectedTotal": projected,        # 前端虚线终点
        "totalSpent": total_spent,
        "elapsedDays": elapsed,
        "totalDays": total_days,
        "elapsedDailyAvg": elapsed_avg,
        "recent7DailyAvg": recent_avg,
        "recent7SampleDays": len(recent_days),
        "forecastBasis": basis,             # elapsed / recent7 / empty
        "isCurrentMonth": index == current_index,
        "hasData": total_spent > 0,
    }


@cache_ext.cache.memoize(timeout=CACHE_TIMEOUT)
def _month_trend_cached(user_id, generation, month_key):
    """缓存层。key = 函数名 + user_id + generation + month_key。

    generation 不参与查询，只用于写操作后让所有 worker 的旧 key 自然失效。
    """
    return _month_trend_impl(user_id, month_key)


def month_trend_data(user_id, month_key):
    return _month_trend_cached(user_id, cache_ext.current_generation(), month_key)


# ---------------------------------------------------------------------------
# 2) 近 6 个月 收入 vs 支出
# ---------------------------------------------------------------------------


def _month_compare_impl(user_id, month_key, count=6):
    """近 N 个月收入/支出对比。

    排序：**按年月升序**（最早的在数组第 0 位）。
    理由：时间序列图的 x 轴习惯「左旧右新」，前端可以直接把数组 map 成
    xAxis.data，不用再 reverse；跨年时（2026-11, 2026-12, 2027-01）也天然连续。
    缺月补 0（有账但只有转账的月份也算 0），保证柱状图不会少一根柱子。
    """
    today = _today()
    year, month = int(month_key[:4]), int(month_key[5:7])
    try:
        count = int(count)
    except (TypeError, ValueError):
        count = 6
    count = max(1, min(count, 24))

    end_index = _month_index(year, month)
    buckets = []
    for offset in range(count - 1, -1, -1):
        buckets.append(_from_index(end_index - offset))

    first_year, first_month = buckets[0]
    start, _, _ = _month_bounds(first_year, first_month)
    last_year, last_month = buckets[-1]
    _, end, _ = _month_bounds(last_year, last_month)

    conn = _connect()
    try:
        rows = conn.execute(
            "SELECT substr(date, 1, 7) AS ym, "
            "  COALESCE(SUM(CASE WHEN type = 'income' THEN amount ELSE 0 END), 0) AS income, "
            "  COALESCE(SUM(CASE WHEN type = 'expense' THEN amount ELSE 0 END), 0) AS expense, "
            "  SUM(CASE WHEN type IN ('income', 'expense') THEN 1 ELSE 0 END) AS cnt "
            "FROM records "
            "WHERE user_id = ? AND deleted_at IS NULL "
            "  AND type IN ('income', 'expense') AND date >= ? AND date < ? "
            "  AND (exclude_from_stats IS NULL OR exclude_from_stats = 0) "
            "GROUP BY substr(date, 1, 7)",
            (user_id, start, end),
        ).fetchall()
    finally:
        conn.close()

    by_month = {}
    for row in rows:
        ym = (row["ym"] or "").strip()
        if not ym:
            continue
        by_month[ym] = {
            "income": _money(row["income"]),
            "expense": _money(row["expense"]),
            "count": int(row["cnt"] or 0),
        }

    months = []
    total_income = 0.0
    total_expense = 0.0
    for bucket_year, bucket_month in buckets:
        ym = _month_key(bucket_year, bucket_month)
        item = by_month.get(ym) or {"income": 0.0, "expense": 0.0, "count": 0}
        income, expense = item["income"], item["expense"]
        total_income += income
        total_expense += expense
        months.append(
            {
                "month": ym,
                "income": income,
                "expense": expense,
                "net": _money(income - expense),
                # 超支标记：前端「支出超收入用警示红」可以直接用，避免各端各算一套
                "over": expense > income and expense > 0,
                "count": item["count"],
            }
        )

    return {
        "months": months,
        "count": len(months),
        "rangeStart": months[0]["month"] if months else month_key,
        "rangeEnd": months[-1]["month"] if months else month_key,
        "totalIncome": _money(total_income),
        "totalExpense": _money(total_expense),
        "hasData": (total_income + total_expense) > 0,
    }


@cache_ext.cache.memoize(timeout=CACHE_TIMEOUT)
def _month_compare_cached(user_id, generation, month_key, count):
    return _month_compare_impl(user_id, month_key, count)


def month_compare_data(user_id, month_key, count=6):
    return _month_compare_cached(user_id, cache_ext.current_generation(), month_key, count)


# ---------------------------------------------------------------------------
# 3) 桑基图：收入分类 → 账户 → 支出分类
# ---------------------------------------------------------------------------


def _top_with_other(totals, limit, other_label):
    """取金额最大的前 limit 项，剩余项合并成 other_label 一个节点。

    返回 (kept_or_merged_dict, is_other_label_created)。
    合并而不是丢弃：桑基图的边宽代表金额，直接砍掉小分类会让「收入总额 ≠ 支出总额」
    的视觉差更离谱，合并后至少总量守恒。
    """
    ordered = sorted(totals.items(), key=lambda kv: (-kv[1], kv[0]))
    if len(ordered) <= limit:
        return dict(ordered), False
    merged = dict(ordered[:limit])
    merged[other_label] = _money(sum(value for _, value in ordered[limit:]))
    return merged, True


def _sankey_impl(user_id, month_key, top_n=TOP_N):
    """三层资金流向：收入分类 → 账户 → 支出分类。

    * 中间层用账本里的真实账户（信用卡 / 储蓄卡 / 微信 / 支付宝 / 现金……），
      不是虚构的「钱包」概念，用户点开能对上自己的账；
    * 转账（type='transfer'）**整条排除**：自己账户互转不是资金流入也不是流出，
      混进来会让桑基图变成一团乱麻（契约红线）；
    * 节点名**必须全局唯一**：ECharts sankey 用 name 做节点主键，同名节点会被
      合并成同一个（还会报 "Duplicate node name"）。而「其他」这种分类名很可能
      同时出现在收入侧和支出侧，所以这里做重名消歧：
        第一次出现的名字保持干净；后续层撞名时补后缀「（收入）/（账户）/（支出）」；
      同时把干净原名放进 `display` 字段，前端想用 `label.formatter` 还原即可。
    * 数据太少：节点 < 3 或边 < 2 → `insufficient: true`，前端降级雷达图。
    """
    year, month = int(month_key[:4]), int(month_key[5:7])
    start, end, _ = _month_bounds(year, month)

    conn = _connect()
    try:
        rows = conn.execute(
            "SELECT type AS type, "
            "  COALESCE(category, '') AS category, "
            "  COALESCE(account, '') AS account, "
            "  SUM(amount) AS amount, COUNT(*) AS cnt "
            "FROM records "
            "WHERE user_id = ? AND deleted_at IS NULL "
            "  AND type IN ('income', 'expense') AND date >= ? AND date < ? "
            "  AND (exclude_from_stats IS NULL OR exclude_from_stats = 0) "
            "GROUP BY type, COALESCE(category, ''), COALESCE(account, '')",
            (user_id, start, end),
        ).fetchall()
    finally:
        conn.close()

    # 原始三元组流向：(type, 分类, 账户) -> 金额
    flows = []
    cat_in, cat_out, acct_total = {}, {}, {}
    for row in rows:
        record_type = (row["type"] or "").strip()
        category = (row["category"] or "").strip() or "未分类"
        account = (row["account"] or "").strip() or "未指定账户"
        amount = _money(row["amount"])
        if amount <= 0:
            continue
        flows.append({"type": record_type, "category": category, "account": account, "amount": amount})
        acct_total[account] = acct_total.get(account, 0.0) + amount
        if record_type == "income":
            cat_in[category] = cat_in.get(category, 0.0) + amount
        else:
            cat_out[category] = cat_out.get(category, 0.0) + amount

    in_map, in_has_other = _top_with_other(cat_in, top_n, "其他收入")
    out_map, out_has_other = _top_with_other(cat_out, top_n, "其他支出")
    acct_map, acct_has_other = _top_with_other(acct_total, top_n, "其他账户")

    def _fold(mapping, name, other_label, has_other):
        """把被合并掉的小分类名折叠到 other_label 上。"""
        if name in mapping:
            return name
        return other_label if has_other else name

    used_names = set()
    nodes = []

    def _add_node(raw_name, layer_index, value):
        """登记节点并保证 name 全局唯一；返回最终 name。"""
        base = raw_name or "未分类"
        name = base
        if name in used_names:
            name = "%s（%s）" % (base, LAYER_LABELS[layer_index])
            suffix = 2
            while name in used_names:
                name = "%s（%s%d）" % (base, LAYER_LABELS[layer_index], suffix)
                suffix += 1
        used_names.add(name)
        nodes.append(
            {
                "name": name,
                "display": base,          # 干净原名，前端 label.formatter 可用
                "layer": LAYER_LABELS[layer_index],
                "depth": layer_index,     # ECharts sankey 按 depth 分层
                "value": _money(value),
            }
        )
        return name

    income_nodes = {}
    for category, amount in sorted(in_map.items(), key=lambda kv: (-kv[1], kv[0])):
        income_nodes[category] = _add_node(category, 0, amount)

    account_nodes = {}
    for account, amount in sorted(acct_map.items(), key=lambda kv: (-kv[1], kv[0])):
        account_nodes[account] = _add_node(account, 1, amount)

    expense_nodes = {}
    for category, amount in sorted(out_map.items(), key=lambda kv: (-kv[1], kv[0])):
        expense_nodes[category] = _add_node(category, 2, amount)

    edge_values = {}

    def _add_edge(source, target, value):
        value = _money(value)
        if not source or not target or value <= 0:
            return
        edge_values[(source, target)] = edge_values.get((source, target), 0.0) + value

    for flow in flows:
        account = _fold(acct_map, flow["account"], "其他账户", acct_has_other)
        account_name = account_nodes.get(account)
        if not account_name:
            continue
        if flow["type"] == "income":
            category = _fold(in_map, flow["category"], "其他收入", in_has_other)
            source = income_nodes.get(category)
            if source:
                _add_edge(source, account_name, flow["amount"])
        else:
            category = _fold(out_map, flow["category"], "其他支出", out_has_other)
            target = expense_nodes.get(category)
            if target:
                _add_edge(account_name, target, flow["amount"])

    links = [
        {"source": source, "target": target, "value": _money(value)}
        for (source, target), value in sorted(
            edge_values.items(), key=lambda kv: (-kv[1], kv[0][0], kv[0][1])
        )
    ]

    total_income = _money(sum(in_map.values()))
    total_expense = _money(sum(out_map.values()))
    insufficient = len(nodes) < 3 or len(links) < 2

    return {
        "month": month_key,
        "nodes": nodes,
        "links": links,
        "layers": list(LAYER_LABELS),
        "insufficient": insufficient,
        "totalIncome": total_income,
        "totalExpense": total_expense,
        "hasData": total_income > 0 or total_expense > 0,
        "note": "" if not insufficient else "本月资金流向数据过少，前端已可降级为消费均衡度雷达图",
    }


@cache_ext.cache.memoize(timeout=CACHE_TIMEOUT)
def _sankey_cached(user_id, generation, month_key):
    return _sankey_impl(user_id, month_key)


def sankey_data(user_id, month_key):
    return _sankey_cached(user_id, cache_ext.current_generation(), month_key)


# ---------------------------------------------------------------------------
# 4) 本月支出分类排行
# ---------------------------------------------------------------------------


def _category_rank_impl(user_id, month_key, limit=TOP_N):
    """支出分类排行 TOP N。

    percent 的分母是**本月支出总额**（含未进 TOP N 的长尾分类），
    这样各条 percent 相加 ≤ 100，用户能看出「前 8 名之外还剩多少」；
    分母若用「TOP N 之和」会把占比抬高，看着像全花在这几类上。
    """
    year, month = int(month_key[:4]), int(month_key[5:7])
    start, end, _ = _month_bounds(year, month)
    try:
        limit = int(limit)
    except (TypeError, ValueError):
        limit = TOP_N
    limit = max(1, min(limit, 50))

    conn = _connect()
    try:
        rows = conn.execute(
            "SELECT COALESCE(category, '') AS category, SUM(amount) AS amount, "
            "  COUNT(*) AS cnt "
            "FROM records "
            "WHERE user_id = ? AND deleted_at IS NULL AND type = 'expense' "
            "  AND date >= ? AND date < ? "
            "  AND (exclude_from_stats IS NULL OR exclude_from_stats = 0) "
            "GROUP BY COALESCE(category, '') ORDER BY amount DESC",
            (user_id, start, end),
        ).fetchall()
    finally:
        conn.close()

    totals = []
    for row in rows:
        name = (row["category"] or "").strip() or "未分类"
        amount = _money(row["amount"])
        if amount <= 0:
            continue
        totals.append({"category": name, "amount": amount, "count": int(row["cnt"] or 0)})

    total = _money(sum(item["amount"] for item in totals))
    items = []
    for rank, item in enumerate(totals[:limit], start=1):
        items.append(
            {
                "rank": rank,
                "category": item["category"],
                "amount": item["amount"],
                "count": item["count"],
                "percent": _pct(item["amount"], total),
            }
        )

    covered = _money(sum(item["amount"] for item in items))
    return {
        "month": month_key,
        "items": items,
        "total": total,
        "count": len(totals),
        "coveredAmount": covered,
        "coveredPercent": _pct(covered, total),
        "hasData": total > 0,
    }


@cache_ext.cache.memoize(timeout=CACHE_TIMEOUT)
def _category_rank_cached(user_id, generation, month_key, limit):
    return _category_rank_impl(user_id, month_key, limit)


def category_rank_data(user_id, month_key, limit=TOP_N):
    return _category_rank_cached(user_id, cache_ext.current_generation(), month_key, limit)


# ---------------------------------------------------------------------------
# 5) 月度结单（F10 的全部数据）
# ---------------------------------------------------------------------------


def _persona_for(top_categories, expense_total):
    """消费人格：**严格阈值**判定，规则与 static/dashboard-v017.js 逐条一致。

    * 取支出金额最高的分类（与前端 monthExpenseByCategory 的 top 一致）；
    * ratio = 该分类金额 / 当月支出总额；
    * 规则顺序遍历，分类名包含 key 且 ratio **严格大于** threshold 即命中；
    * 全不命中 → 精打细算 💰（kind=thrifty），`matched=False`。

    为什么不做「top1 无条件授衔」（v0.16.20 主控复核结论）：
      阈值放宽会让标签失真（购物 31% 也叫剁手党，标签可信度被稀释）；
      而且人格规则的另一半在 dashboard-v017.js，只改后端必然前后端两个人格。
    结单页需要"有梗"时用 `humor.topCategoryLine`（真实数字 + 分类指向）和
    `humor.diversifiedLine`（确实分散时的趣味补足），而不是硬贴头衔。
    """
    if not top_categories or expense_total <= 0:
        return {
            "name": PERSONA_FALLBACK["name"],
            "emoji": PERSONA_FALLBACK["emoji"],
            "label": "%s %s" % (PERSONA_FALLBACK["name"], PERSONA_FALLBACK["emoji"]),
            "kind": PERSONA_FALLBACK["kind"],
            "category": "",
            "ratio": 0.0,
            "threshold": None,
            "matched": False,
        }

    top = top_categories[0]
    category = top["category"]
    # 用**未取整**的比值做阈值判定：前端 JS 是 `ratio > threshold`，
    # 若这里先 round(·, 2)，0.5034 会变成 0.5 从而判不中「干饭王」，
    # 前后端就会在阈值边界上打架。展示值另外 round 到 4 位。
    ratio = (float(top["amount"]) / float(expense_total)) if expense_total > 0 else 0.0
    for rule in PERSONA_RULES:
        if rule["key"] in category and ratio > rule["threshold"]:
            return {
                "name": rule["name"],
                "emoji": rule["emoji"],
                "label": "%s %s" % (rule["name"], rule["emoji"]),
                "kind": rule["kind"],
                "category": category,
                "ratio": round(ratio, 4),
                "threshold": rule["threshold"],
                "matched": True,
            }
    return {
        "name": PERSONA_FALLBACK["name"],
        "emoji": PERSONA_FALLBACK["emoji"],
        "label": "%s %s" % (PERSONA_FALLBACK["name"], PERSONA_FALLBACK["emoji"]),
        "kind": PERSONA_FALLBACK["kind"],
        "category": category,
        "ratio": round(ratio, 4),
        "threshold": None,
        "matched": False,
    }


def _streak_from_days(day_set):
    """连续记账天数，返回 (现存连胜, 结束日, 本月最长连胜, 最长连胜区间)。

    * **现存连胜**（streakDays）：从该月**最后一个有账日**往前数，遇到空档即停。
      为什么不从「今天」或「月末」起算：那样只要 1 号没记账就直接是 0，
      对 8 号才开始用的用户完全不公平，也没信息量。它表达的是
      「你最近一次记账，已经连续坚持了几天」。
    * **本月最长连胜**（maxStreakDays）：整月里最长的一段连续记账区间。
      结单文案里两种说法都有用（「已连续 5 天」/「本月最长连续 12 天」），
      两个数都算好给前端，避免前端自己再扫一遍日期。
    """
    if not day_set:
        return 0, "", 0, ""

    ordered = sorted(day_set)

    streak = 1
    cursor = ordered[-1]
    while (cursor - datetime.timedelta(days=1)) in day_set:
        cursor = cursor - datetime.timedelta(days=1)
        streak += 1

    best = 1
    best_end = ordered[0]
    current = 1
    for previous, day in zip(ordered, ordered[1:]):
        if (day - previous).days == 1:
            current += 1
        else:
            current = 1
        if current >= best:
            best = current
            best_end = day
    best_start = best_end - datetime.timedelta(days=best - 1)

    return (
        streak,
        ordered[-1].strftime("%Y-%m-%d"),
        best,
        "%s~%s" % (best_start.strftime("%Y-%m-%d"), best_end.strftime("%Y-%m-%d")),
    )


def _monthly_report_impl(user_id, month_key):
    """月度结单全量数据（F10 直接拿去渲染，不需要再拼第二个接口）。"""
    today = _today()
    year, month = int(month_key[:4]), int(month_key[5:7])
    start, end, total_days = _month_bounds(year, month)
    # 「已过天数」口径与 month-trend 完全一致：历史月 = 整月，当月 = 到今天，未来月 = 0。
    # 两个接口的日均必须同口径，否则前端把趋势卡和结单页并排放会出现两个不一样的日均。
    index = _month_index(year, month)
    current_index = _month_index(today.year, today.month)
    if index == current_index:
        elapsed_days = today.day
    elif index > current_index:
        elapsed_days = 0
    else:
        elapsed_days = total_days
    prev_index = _month_index(year, month) - 1
    prev_year, prev_month = _from_index(prev_index)
    prev_start, prev_end, _ = _month_bounds(prev_year, prev_month)
    next_year, next_month = _from_index(_month_index(year, month) + 1)

    conn = _connect()
    try:
        total = conn.execute(
            "SELECT "
            "  COALESCE(SUM(CASE WHEN type = 'income' THEN amount ELSE 0 END), 0) AS income, "
            "  COALESCE(SUM(CASE WHEN type = 'expense' THEN amount ELSE 0 END), 0) AS expense, "
            "  SUM(CASE WHEN type IN ('income', 'expense') THEN 1 ELSE 0 END) AS cnt "
            "FROM records "
            "WHERE user_id = ? AND deleted_at IS NULL "
            "  AND type IN ('income', 'expense') AND date >= ? AND date < ? "
            "  AND (exclude_from_stats IS NULL OR exclude_from_stats = 0)",
            (user_id, start, end),
        ).fetchone()

        biggest = conn.execute(
            "SELECT amount, date, COALESCE(note, '') AS note, "
            "  COALESCE(category, '') AS category, COALESCE(account, '') AS account "
            "FROM records "
            "WHERE user_id = ? AND deleted_at IS NULL AND type = 'expense' "
            "  AND date >= ? AND date < ? "
            "  AND (exclude_from_stats IS NULL OR exclude_from_stats = 0) "
            "ORDER BY amount DESC, id DESC LIMIT 1",
            (user_id, start, end),
        ).fetchone()

        category_rows = conn.execute(
            "SELECT COALESCE(category, '') AS category, SUM(amount) AS amount, "
            "  COUNT(*) AS cnt "
            "FROM records "
            "WHERE user_id = ? AND deleted_at IS NULL AND type = 'expense' "
            "  AND date >= ? AND date < ? "
            "  AND (exclude_from_stats IS NULL OR exclude_from_stats = 0) "
            "GROUP BY COALESCE(category, '') ORDER BY amount DESC",
            (user_id, start, end),
        ).fetchall()

        prev = conn.execute(
            "SELECT "
            "  COALESCE(SUM(CASE WHEN type = 'income' THEN amount ELSE 0 END), 0) AS income, "
            "  COALESCE(SUM(CASE WHEN type = 'expense' THEN amount ELSE 0 END), 0) AS expense, "
            "  SUM(CASE WHEN type IN ('income', 'expense') THEN 1 ELSE 0 END) AS cnt "
            "FROM records "
            "WHERE user_id = ? AND deleted_at IS NULL "
            "  AND type IN ('income', 'expense') AND date >= ? AND date < ? "
            "  AND (exclude_from_stats IS NULL OR exclude_from_stats = 0)",
            (user_id, prev_start, prev_end),
        ).fetchone()

        day_rows = conn.execute(
            "SELECT DISTINCT substr(date, 1, 10) AS d FROM records "
            "WHERE user_id = ? AND deleted_at IS NULL "
            "  AND type IN ('income', 'expense') "
            "  AND date IS NOT NULL AND date <> '' AND date >= ? AND date < ? "
            "  AND (exclude_from_stats IS NULL OR exclude_from_stats = 0)",
            (user_id, start, end),
        ).fetchall()

        # 该用户「所有有账的月份」（倒序），给 F10 的月份下拉/左右箭头用。
        # v0.16.20 追加：F10 原本为了拿这个列表要额外打一次 /api/biz/monthly-settlement，
        # 这里直接给全，省掉一次请求（大账单用户省流）。口径与上面完全一致：
        # 只要 income/expense（排除 transfer）、未删、date 非空。
        month_rows = conn.execute(
            "SELECT DISTINCT substr(date, 1, 7) AS ym FROM records "
            "WHERE user_id = ? AND deleted_at IS NULL "
            "  AND type IN ('income', 'expense') "
            "  AND date IS NOT NULL AND date <> '' "
            "  AND (exclude_from_stats IS NULL OR exclude_from_stats = 0) "
            "ORDER BY ym DESC",
            (user_id,),
        ).fetchall()
    finally:
        conn.close()

    available_months = [
        (row["ym"] or "").strip() for row in month_rows if (row["ym"] or "").strip()
    ]

    income = _money(total["income"])
    expense = _money(total["expense"])
    count = int(total["cnt"] or 0)
    prev_income = _money(prev["income"])
    prev_expense = _money(prev["expense"])

    categories = []
    for row in category_rows:
        name = (row["category"] or "").strip() or "未分类"
        amount = _money(row["amount"])
        if amount <= 0:
            continue
        categories.append(
            {
                "category": name,
                "amount": amount,
                "count": int(row["cnt"] or 0),
                "percent": _pct(amount, expense),
            }
        )

    day_set = set()
    for row in day_rows:
        raw = (row["d"] or "")[:10]
        try:
            day_set.add(datetime.date(int(raw[0:4]), int(raw[5:7]), int(raw[8:10])))
        except (ValueError, IndexError):
            continue
    streak_days, streak_ends_at, max_streak_days, max_streak_range = _streak_from_days(day_set)

    biggest_payload = None
    if biggest is not None:
        raw_date = (biggest["date"] or "").strip()
        day_of_month = None
        if len(raw_date) >= 10:
            try:
                day_of_month = int(raw_date[8:10])
            except ValueError:
                day_of_month = None
        biggest_payload = {
            "amount": _money(biggest["amount"]),
            "date": raw_date,                       # 'YYYY-MM-DD HH:MM' 原样
            "day": day_of_month,                    # 「M 月 D 日」文案直接用
            "note": (biggest["note"] or "").strip(),
            "category": (biggest["category"] or "").strip() or "未分类",
            "account": (biggest["account"] or "").strip(),
        }

    persona = _persona_for(categories, expense)
    expense_change = _change_pct(expense, prev_expense)
    income_change = _change_pct(income, prev_income)
    if expense_change is None:
        expense_direction = "none"
    elif expense_change > 0.05:
        expense_direction = "up"
    elif expense_change < -0.05:
        expense_direction = "down"
    else:
        expense_direction = "flat"

    # 幽默文案素材：全部后端生成，F10 直接 textContent 塞进模板，避免前端各写一套
    count_line = "这个月，你一共记了 %d 笔账。" % count
    if biggest_payload and biggest_payload["day"]:
        biggest_line = "你最大的一笔支出是 %d 月 %d 日的「%s」，金额 ¥%s。" % (
            month,
            biggest_payload["day"],
            biggest_payload["note"] or biggest_payload["category"],
            _money_text(biggest_payload["amount"]),
        )
    else:
        biggest_line = "这个月还没有支出记录。"
    if categories:
        top = categories[0]
        if persona["matched"]:
            # 只有真命中阈值才用"当之无愧"句式（主控使用约定：不失真）
            persona_line = "你在「%s」上花了 ¥%s，是当之无愧的「%s」。" % (
                top["category"],
                _money_text(top["amount"]),
                persona["name"],
            )
        else:
            # 未命中阈值：中性句，不当头衔用；结单的分类主句请优先用 topCategoryLine
            persona_line = "你在「%s」上花了 ¥%s，整体花得还算稳。" % (
                top["category"],
                _money_text(top["amount"]),
            )
    else:
        persona_line = "这个月还没有任何支出。"
    # v0.16.22：goalLine 只反映用户真实设置的目标；没设目标返回空串，
    # 前端 U8 据此不渲染目标区，绝不再出现硬编码的"首付 / 100 万 / 买房"。
    goal_line = _goal_line_for(user_id, income, expense)

    # 追加（F10 联调反馈）：真实用户的分类通常很分散，严格阈值（0.3~0.5）命中不了，
    # 「是当之无愧的 XX」那句梗就出不来。这里**不新造第二套人格规则**（那会让图表页和
    # 结单页对同一个用户给出两个人格，比没梗更糟），而是补两条**纯事实**的文案：
    #   topCategoryLine —— 无条件说清「本月最大开销去向」，不授衔，永不撒谎；
    #   diversifiedLine —— 只有在"确实没大头"时才出现，把"分散"本身讲成梗。
    if categories and expense > 0:
        top_category_line = "本月最大开销去向是「%s」：¥%s，占 %.1f%%。" % (
            categories[0]["category"],
            _money_text(categories[0]["amount"]),
            categories[0]["percent"],
        )
    else:
        top_category_line = "这个月还没有支出记录。"
    if not persona["matched"] and len(categories) >= 3:
        # 仅在"没命中人格"且分类确实分散时补一句趣味文案；命中人格时不加这句废话。
        diversified_line = "你的支出分散在 %d 个分类上，没有单一「大头」——日子过得挺丰富。" % len(categories)
    else:
        diversified_line = ""

    has_data = count > 0

    return {
        "month": month_key,
        "hasData": has_data,
        "count": count,                     # 「你一共记了 N 笔账」
        "income": income,
        "expense": expense,
        "net": _money(income - expense),
        "daysRecorded": len(day_set),
        # avgDaily：按「已过天数」平均，与 month-trend 的 elapsedDailyAvg 同口径
        "avgDaily": _money(expense / elapsed_days) if elapsed_days > 0 else 0.0,
        "elapsedDays": elapsed_days,
        # avgRecordedDay：只在「有记账的那些天」平均，结单文案里另一种说法
        "avgRecordedDay": _money(expense / len(day_set)) if day_set else 0.0,
        "totalDays": total_days,
        "biggestExpense": biggest_payload,   # 无支出时为 null（前端判 null 显示空态）
        "topCategories": categories[:5],
        "categoryCount": len(categories),
        "persona": persona,
        "prevMonth": {
            "month": _month_key(prev_year, prev_month),
            "income": prev_income,
            "expense": prev_expense,
            "count": int(prev["cnt"] or 0),
        },
        "expenseChangePct": expense_change,  # None = 上月为 0，无法算环比
        "incomeChangePct": income_change,
        "expenseDirection": expense_direction,  # up / down / flat / none
        "streakDays": streak_days,
        "streakEndsAt": streak_ends_at,
        "maxStreakDays": max_streak_days,       # 本月最长连续记账天数
        "maxStreakRange": max_streak_range,     # 'YYYY-MM-DD~YYYY-MM-DD'
        "prevMonthKey": _month_key(prev_year, prev_month),
        "nextMonthKey": _month_key(next_year, next_month),
        # 有账月份列表（倒序，最新在前）：F10 的月份下拉/箭头可据此禁用无效翻月
        "availableMonths": available_months,
        "latestMonth": available_months[0] if available_months else "",
        "humor": {
            "countLine": count_line,
            "personaLine": persona_line,
            "biggestLine": biggest_line,
            "goalLine": goal_line,
            # 无条件的事实句：分类分散、没命中人格时结单页也有话可说
            "topCategoryLine": top_category_line,
            # 仅在「确实没有大头」时非空，把分散本身讲成梗
            "diversifiedLine": diversified_line,
            "emptyLine": "这个月还没记账哦。" if not has_data else "",
        },
    }


@cache_ext.cache.memoize(timeout=CACHE_TIMEOUT)
def _monthly_report_cached(user_id, generation, month_key):
    return _monthly_report_impl(user_id, month_key)


def monthly_report_data(user_id, month_key):
    return _monthly_report_cached(user_id, cache_ext.current_generation(), month_key)


# ---------------------------------------------------------------------------
# 路由
# ---------------------------------------------------------------------------


def _query_month_param():
    """读取 ?month=YYYY-MM。返回 (month_key 或 None, 错误信息 或 None)。

    空 / 缺省 → (None, None)，由各端点回落到当月。
    """
    raw = (request.args.get("month") or "").strip()
    if not raw:
        return None, None
    if _parse_month(raw) is None:
        return None, "month 参数必须是 YYYY-MM 格式（例如 2026-11）"
    return raw, None


def _query_int_param(name, default, low, high):
    try:
        value = int((request.args.get(name) or "").strip() or default)
    except (TypeError, ValueError):
        return default
    return max(low, min(value, high))


@insight_bp.route("/api/insights/month-trend", methods=["GET"])
@_require_user
def api_month_trend():
    """本月每日支出 + 日均 + 月底预测。

    响应：{ok, month, days:[{date,amount}], dailyAvg, projectedTotal, totalSpent,
           elapsedDays, totalDays, elapsedDailyAvg, recent7DailyAvg,
           recent7SampleDays, forecastBasis, isCurrentMonth, hasData}
    """
    uid = _current_uid()
    month, error = _query_month_param()
    if error:
        return _fail(error, code="bad_month")
    try:
        return _ok(month_trend_data(uid, _month_or_now(month)))
    except Exception as exc:  # noqa: BLE001 - 前端不崩是第一优先级
        return _fail(exc)


@insight_bp.route("/api/insights/month-compare", methods=["GET"])
@_require_user
def api_month_compare():
    """近 6 个月 收入 vs 支出（按年月升序，最早在最前）。

    响应：{ok, months:[{month,income,expense,net,over,count}], count,
           rangeStart, rangeEnd, totalIncome, totalExpense, hasData}
    """
    uid = _current_uid()
    month, error = _query_month_param()
    if error:
        return _fail(error, code="bad_month")
    count = _query_int_param("count", 6, 1, 24)
    try:
        return _ok(month_compare_data(uid, _month_or_now(month), count))
    except Exception as exc:  # noqa: BLE001
        return _fail(exc)


@insight_bp.route("/api/insights/sankey", methods=["GET"])
@_require_user
def api_sankey():
    """资金流向桑基图：收入分类 → 账户 → 支出分类。

    响应：{ok, month, nodes:[{name,display,layer,depth,value}],
           links:[{source,target,value}], layers, insufficient, totalIncome,
           totalExpense, hasData, note}
    `insufficient=true` 表示节点 <3 或边 <2，前端应降级为雷达图。
    """
    uid = _current_uid()
    month, error = _query_month_param()
    if error:
        return _fail(error, code="bad_month")
    try:
        return _ok(sankey_data(uid, _month_or_now(month)))
    except Exception as exc:  # noqa: BLE001
        return _fail(exc)


@insight_bp.route("/api/insights/category-rank", methods=["GET"])
@_require_user
def api_category_rank():
    """本月支出分类排行 TOP N（默认 8）。

    响应：{ok, month, items:[{rank,category,amount,count,percent}], total,
           count, coveredAmount, coveredPercent, hasData}
    """
    uid = _current_uid()
    month, error = _query_month_param()
    if error:
        return _fail(error, code="bad_month")
    limit = _query_int_param("limit", TOP_N, 1, 50)
    try:
        return _ok(category_rank_data(uid, _month_or_now(month), limit))
    except Exception as exc:  # noqa: BLE001
        return _fail(exc)


@insight_bp.route("/api/insights/monthly-report", methods=["GET"])
@_require_user
def api_monthly_report():
    """月度结单全量数据。?month=YYYY-MM，缺省当月。

    响应：{ok, month, hasData, count, income, expense, net, daysRecorded,
           avgDaily, elapsedDays, avgRecordedDay, totalDays, biggestExpense,
           topCategories, categoryCount, persona, prevMonth, expenseChangePct,
           incomeChangePct, expenseDirection, streakDays, streakEndsAt,
           maxStreakDays, maxStreakRange, prevMonthKey, nextMonthKey,
           availableMonths, latestMonth,
           humor:{countLine,personaLine,biggestLine,goalLine,topCategoryLine,
                  diversifiedLine,emptyLine}}
    `avgDaily` 与 /api/insights/month-trend 的 elapsedDailyAvg 同口径（按已过天数）。
    `availableMonths` 是该用户全部有账月份（倒序），F10 的月份切换用它，
    不必再额外请求 /api/biz/monthly-settlement 取 available_months。

    `persona` 结构（v0.16.20 定稿）：
      {name, emoji, label, kind, category, ratio, threshold, matched}
      * 规则与 static/dashboard-v017.js 的 PERSONA_RULES 完全一致（同顺序/同阈值/
        严格大于/同样子串匹配），**两边永远同一结论**；
      * `matched=true` → 真命中阈值，此时 humor.personaLine 才是"是当之无愧的「XX」"；
      * `matched=false` → 中性称号「精打细算 💰」，结单的分类主句请改用
        humor.topCategoryLine（真实数字 + 分类指向），不要用 personaLine 当主句。
    """
    uid = _current_uid()
    month, error = _query_month_param()
    if error:
        return _fail(error, code="bad_month")
    try:
        return _ok(monthly_report_data(uid, _month_or_now(month)))
    except Exception as exc:  # noqa: BLE001
        return _fail(exc)


# 缓存清理说明（给后来维护的人看，别在这里另建入口）
# ------------------------------------------------------------------
# 写账 / 改账 / 删账 / 平账 之后，app.py 的 after_request 会调
# `cache_ext.invalidate_record_caches()`，它做两件事：
#   1) delete_memoized(_statistics_cached / _recent_7_days_cached)
#   2) _bump_generation() 递增共享代际号
# 本文件的 5 个缓存函数都把 generation 作为第 2 个形参，所以第 2 步会让它们
# 的 key 全部换新 —— 这就是「新缓存被现有清理入口覆盖」的实现方式。
# 若将来有人把 generation 从签名里去掉，写操作后就会返回最长 600s 的旧数据，
# 所以**签名的第 2 个参数必须永远是 generation**。

__all__ = [
    "insight_bp",
    "month_trend_data",
    "month_compare_data",
    "sankey_data",
    "category_rank_data",
    "monthly_report_data",
]
