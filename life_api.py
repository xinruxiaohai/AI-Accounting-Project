"""v0.16.48 · 生活账务蓝图（黄金 / 订阅 / 日程提醒）

从 app.py 抽出的第七个蓝图，行为与抽出前逐行一致：24 条路由 + 3 个校验辅助函数。

    /api/gold/price                  今日金价（24h 内命中 gold_prices 表缓存）
    /api/subscriptions*              订阅管理（新增 / 编辑 / 删除 / 到期检查）
    /api/schedules*                  日程提醒（月视图 / 今日 / 增删改）

边界约定
--------
1. 鉴权沿用 app.py 的 before_request（JWT → `g.current_user`）+ 路由上的 `@login_required`；
   本蓝图不新增也不放宽任何守卫。
2. 数据读写全部走 database 的高层 API（get_gold_price / subscription_* / schedule_*），
   database 层按 contextvar uid 隔离，不直接写 SQL。
3. 金额/日期/枚举校验沿用抽出前的 `_v024_*` / `_validate_*` 口径（inf/nan、上限、
   YYYY-MM-DD、HH:MM 正则），未改任何错误文案。
"""

from __future__ import annotations

import datetime
import math
import re

from flask import Blueprint, current_app, g, jsonify, request

import cache_ext
import database
import exchange_service
from auth_guard import login_required

life_bp = Blueprint("life_api_v01648", __name__)


# ============================================================================
# v0.16.24 黄金 / 订阅 / 日程 API（Z1）
# 全部走全局 JWT before_request + @login_required；database 层按 contextvar uid 隔离。
# ============================================================================


def _v024_body():
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return None, (jsonify(ok=False, error="请求体必须是 JSON 对象", code="bad_request"), 400)
    return data, None


def _v024_text(data, key, label, max_len=200, required=False, default=""):
    if key not in data or data.get(key) is None:
        if required:
            return None, "请填写%s" % label
        return default, None
    value = str(data.get(key)).strip()
    if not value:
        if required:
            return None, "请填写%s" % label
        return default, None
    if len(value) > max_len:
        return None, "%s不能超过 %d 个字符" % (label, max_len)
    return value, None


def _v024_amount(data, key, label, required=False):
    if key not in data or data.get(key) is None or str(data.get(key)).strip() == "":
        if required:
            return None, "请填写%s" % label
        return None, None
    try:
        value = float(data.get(key))
    except (TypeError, ValueError):
        return None, "%s格式不正确" % label
    if not math.isfinite(value):
        return None, "%s必须为有限数值" % label
    if value <= 0:
        return None, "%s必须大于 0" % label
    if value > 1000000000:
        return None, "%s超出上限" % label
    return round(value, 2), None


def _v024_date(data, key, label, required=False):
    if key not in data or data.get(key) is None or str(data.get(key)).strip() == "":
        if required:
            return None, "请填写%s" % label
        return None, None
    value = str(data.get(key)).strip()[:10]
    try:
        datetime.date.fromisoformat(value)
    except (TypeError, ValueError):
        return None, "%s必须是 YYYY-MM-DD 格式" % label
    return value, None


def _validate_subscription_payload(data, creating):
    name, err = _v024_text(data, "name", "订阅名称", 100, creating)
    if err:
        return err
    amount, err = _v024_amount(data, "amount", "订阅金额", creating)
    if err:
        return err
    due, err = _v024_date(data, "next_charge_date", "下次扣款日期", creating)
    if err:
        return err
    if "billing_cycle" in data and str(data.get("billing_cycle") or "") not in database.SUBSCRIPTION_BILLING_CYCLES:
        return "billing_cycle 只能是 " + " / ".join(database.SUBSCRIPTION_BILLING_CYCLES)
    if "status" in data and str(data.get("status") or "") not in database.SUBSCRIPTION_STATUSES:
        return "status 只能是 " + " / ".join(database.SUBSCRIPTION_STATUSES)
    if "reminder_state" in data and str(data.get("reminder_state") or "") not in database.SUBSCRIPTION_REMINDER_STATES:
        return "reminder_state 只能是 " + " / ".join(database.SUBSCRIPTION_REMINDER_STATES)
    if "cycle_days" in data and data.get("cycle_days") is not None:
        try:
            days = int(data.get("cycle_days"))
        except (TypeError, ValueError):
            return "cycle_days 必须是整数"
        if days < 0 or days > 3650:
            return "cycle_days 必须在 0 ~ 3650 之间"
    if "note" in data and data.get("note") is not None and len(str(data.get("note"))) > 255:
        return "note 不能超过 255 个字符"
    if "account" in data and data.get("account") is not None and not str(data.get("account")).strip():
        return "account 不能为空"
    return None


def _validate_schedule_payload(data, creating):
    title, err = _v024_text(data, "title", "日程标题", 200, creating)
    if err:
        return err
    day, err = _v024_date(data, "date", "日程日期", creating)
    if err:
        return err
    if "calendar_type" in data and str(data.get("calendar_type") or "") not in database.SCHEDULE_CALENDAR_TYPES:
        return "calendar_type 只能是 " + " / ".join(database.SCHEDULE_CALENDAR_TYPES)
    if "repeat" in data and str(data.get("repeat") or "") not in database.SCHEDULE_REPEAT_TYPES:
        return "repeat 只能是 " + " / ".join(database.SCHEDULE_REPEAT_TYPES)
    if "time" in data and data.get("time") not in (None, ""):
        value = str(data.get("time")).strip()
        if not re.match(r"^([01]\d|2[0-3]):[0-5]\d$", value):
            return "time 必须是 HH:MM 格式"
    for key in ("lunar", "lunarDate"):
        if key in data and data.get(key) is not None and len(str(data.get(key))) > 64:
            return "%s 不能超过 64 个字符" % key
    if "note" in data and data.get("note") is not None and len(str(data.get("note"))) > 500:
        return "note 不能超过 500 个字符"
    return None


# ---------------- 模块 A：黄金 ----------------


@life_bp.route("/api/gold/price", methods=["GET"])
@login_required
def gold_price_api():
    """今日金价（¥/克）。24h 内命中 gold_prices 表缓存；抓取失败返回上次价 + stale:true。

    ?force=1 仅供排障强制刷新（仍受上游超时约束），前端日常不要传。
    """
    force = request.args.get("force") in ("1", "true", "yes")
    payload, error = database.get_gold_price(force_refresh=force)
    if error:
        return jsonify(ok=False, code="gold_unavailable", error=error), 503
    return jsonify(ok=True, **payload)


@life_bp.route("/api/gold/history", methods=["GET"])
@login_required
def gold_history_api():
    """近 N 日金价走势（1~31，默认 7）。只读 gold_prices，不抓上游、不写库。"""
    try:
        days = int(request.args.get("days") or 7)
    except (TypeError, ValueError):
        return jsonify(ok=False, error="days 必须是整数"), 400
    if days < 1 or days > 31:
        return jsonify(ok=False, error="days 必须在 1 ~ 31 之间"), 400
    history = database.list_gold_history(days)
    return jsonify(ok=True, days=days, count=len(history), history=history)


# ---------------- 模块 B：订阅 ----------------


@life_bp.route("/api/subscriptions", methods=["GET"])
@login_required
def list_subscriptions_api():
    status = (request.args.get("status") or "").strip()
    if status and status not in database.SUBSCRIPTION_STATUSES:
        return jsonify(ok=False, error="status 只能是 " + " / ".join(database.SUBSCRIPTION_STATUSES)), 400
    items = database.list_subscriptions(status=status or None)
    return jsonify(ok=True, count=len(items), subscriptions=items)


@life_bp.route("/api/subscriptions", methods=["POST"])
@login_required
def create_subscription_api():
    data, failure = _v024_body()
    if failure:
        return failure
    error = _validate_subscription_payload(data, creating=True)
    if error:
        return jsonify(ok=False, error=error), 400
    if "amount" not in data or data.get("amount") is None:
        return jsonify(ok=False, error="请填写订阅金额"), 400
    return jsonify(ok=True, subscription=database.create_subscription(data)), 201


@life_bp.route("/api/subscriptions/check-due", methods=["POST"])
@login_required
def check_subscription_dues_api():
    """登录时由前端调用：到期自动扣款（有审计、可关闭）+ 扣款前 5 天提醒。

    幂等：扣款与推进 next_charge_date 同事务；重复调用不会对同一到期日二次扣款。
    """
    result = database.process_subscription_dues()
    if result["debited"]:
        cache_ext.invalidate_record_caches()  # 新账单 → 统计/图表缓存必须失效
    return jsonify(
        ok=True,
        debited=result["debited"],
        reminders=result["reminders"],
        skipped=result["skipped"],
        checkedAt=datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
    )


@life_bp.route("/api/subscriptions/audit", methods=["GET"])
@login_required
def list_subscription_audit_api():
    try:
        limit = int(request.args.get("limit") or 50)
    except (TypeError, ValueError):
        return jsonify(ok=False, error="limit 必须是整数"), 400
    logs = database.list_subscription_audit(limit)
    return jsonify(ok=True, count=len(logs), logs=logs)


@life_bp.route("/api/subscriptions/<int:subscription_id>/respond", methods=["POST"])
@login_required
def respond_subscription_api(subscription_id):
    """用户对提醒的响应：kept 本次不再提醒仍扣款；cancelled 停扣且保留历史账单。"""
    data, failure = _v024_body()
    if failure:
        return failure
    action = str(data.get("action") or "").strip().lower()
    if action not in ("kept", "cancelled"):
        return jsonify(ok=False, error="action 只能是 kept / cancelled",
                       code="bad_request"), 400
    sub = database.respond_subscription(subscription_id, action)
    if sub is None:
        return jsonify(ok=False, error="订阅不存在"), 404
    message = (
        "已记录：本次扣费不再提醒，到期照常扣款"
        if action == "kept" else
        "已关闭自动续费：历史账单全部保留，请到对应 App / 银行卡的续费管理页手动关闭服务"
    )
    return jsonify(ok=True, subscription=sub, message=message)


@life_bp.route("/api/subscriptions/<int:subscription_id>", methods=["PUT"])
@login_required
def update_subscription_api(subscription_id):
    data, failure = _v024_body()
    if failure:
        return failure
    error = _validate_subscription_payload(data, creating=False)
    if error:
        return jsonify(ok=False, error=error), 400
    sub = database.update_subscription(subscription_id, data)
    if sub is None:
        return jsonify(ok=False, error="订阅不存在"), 404
    return jsonify(ok=True, subscription=sub)


@life_bp.route("/api/subscriptions/<int:subscription_id>", methods=["DELETE"])
@login_required
def delete_subscription_api(subscription_id):
    if not database.delete_subscription(subscription_id):
        return jsonify(ok=False, error="订阅不存在"), 404
    return jsonify(ok=True, deleted=True, keepHistory=True)


# ---------------- 模块 C：日程提醒 ----------------


@life_bp.route("/api/schedules", methods=["GET"])
@login_required
def list_schedules_api():
    day = (request.args.get("date") or "").strip()
    month = (request.args.get("month") or "").strip()
    include_holidays = (request.args.get("includeHolidays") or "1") not in ("0", "false")
    database.ensure_holiday_schedules(g.current_user["id"])  # 新用户也能拿到默认节日
    items = database.list_schedules(
        date=day or None, month=month or None, include_holidays=include_holidays
    )
    return jsonify(ok=True, count=len(items), schedules=items)


@life_bp.route("/api/schedules/today", methods=["GET"])
@login_required
def today_schedules_api():
    """登录提醒用：当天日程（含法定节假日）。"""
    database.ensure_holiday_schedules(g.current_user["id"])
    day = (request.args.get("date") or "").strip() or datetime.date.today().isoformat()
    items = database.list_schedules_for_day(day)
    return jsonify(ok=True, date=day, count=len(items), schedules=items)


@life_bp.route("/api/schedules", methods=["POST"])
@login_required
def create_schedule_api():
    data, failure = _v024_body()
    if failure:
        return failure
    error = _validate_schedule_payload(data, creating=True)
    if error:
        return jsonify(ok=False, error=error), 400
    return jsonify(ok=True, schedule=database.create_schedule(data)), 201


@life_bp.route("/api/schedules/<int:schedule_id>", methods=["PUT"])
@login_required
def update_schedule_api(schedule_id):
    data, failure = _v024_body()
    if failure:
        return failure
    error = _validate_schedule_payload(data, creating=False)
    if error:
        return jsonify(ok=False, error=error), 400
    item = database.update_schedule(schedule_id, data)
    if item is None:
        return jsonify(ok=False, error="日程不存在"), 404
    return jsonify(ok=True, schedule=item)


@life_bp.route("/api/schedules/<int:schedule_id>", methods=["DELETE"])
@login_required
def delete_schedule_api(schedule_id):
    if not database.delete_schedule(schedule_id):
        return jsonify(ok=False, error="日程不存在"), 404
    return jsonify(ok=True, deleted=True)


# ============================================================================
# v0.16.31 多币种 API（D1）
# 全部走全局 JWT before_request + @login_required；uid 只取 JWT，不读请求体参数。
# ============================================================================


@life_bp.route("/api/currencies", methods=["GET"])
@login_required
def currencies_api():
    """全量币种元数据（161 种法定货币）+ 常用置顶 12 种；内置常量，不打网络。"""
    currencies, common = database.list_currencies()
    return jsonify(ok=True, count=len(currencies), currencies=currencies, common=common)


def _v028_pref_payload(uid):
    """多币种偏好的统一响应体：开关 + 主货币 + 可选币种列表。"""
    pref = database.get_currency_pref(uid)
    return {
        "ok": True,
        "enabled": pref["enabled"],
        "primary": pref["primary"],
        "supported": database.list_supported_currencies_ordered(),
    }


@life_bp.route("/api/currency-pref", methods=["GET"])
@login_required
def currency_pref_get_api():
    """读多币种偏好：默认关闭 + CNY；supported 供前端下拉。"""
    return jsonify(**_v028_pref_payload(int(g.current_user["id"])))


@life_bp.route("/api/currency-pref", methods=["POST"])
@login_required
def currency_pref_set_api():
    """写多币种偏好（enabled 必须 bool，primary 必须受支持）；写后回读同结构。"""
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(ok=False, code="bad_request", error="请求体必须是 JSON 对象"), 400
    uid = int(g.current_user["id"])
    if "enabled" in data or "primary" in data:
        enabled = data.get("enabled")
        if "enabled" in data and not isinstance(enabled, bool):
            return jsonify(
                ok=False, code="invalid_enabled", error="enabled 必须是布尔值"
            ), 400
        if "enabled" not in data:
            enabled = database.get_currency_pref(uid)["enabled"]
        try:
            database.set_currency_pref(uid, enabled, data.get("primary"))
        except database.RecordError as exc:
            return jsonify(ok=False, code="invalid_currency", error=str(exc)), 400
    return jsonify(**_v028_pref_payload(uid))


@life_bp.route("/api/foreign-currencies", methods=["GET"])
@login_required
def foreign_currencies_api():
    """外币视图：只列非主货币分组；多币种关闭时 groups 为空。"""
    return jsonify(ok=True, **database.get_foreign_currency_groups())


def _v027_fx_pair(params):
    """从 query / body 取 from、to 并校验；失败返回 (None, None, (响应, 状态码))。"""
    from_code = exchange_service.normalize_code(params.get("from"))
    to_code = exchange_service.normalize_code(params.get("to"))
    if (
        from_code is None or to_code is None
        or not exchange_service.is_supported(from_code)
        or not exchange_service.is_supported(to_code)
    ):
        return None, None, (
            jsonify(
                ok=False,
                code="invalid_currency",
                error="from / to 必须是支持的 3 位 ISO 币种代码",
            ),
            400,
        )
    return from_code, to_code, None


@life_bp.route("/api/exchange/rate", methods=["GET"])
@login_required
def exchange_rate_api():
    """查询币种对汇率（1 from = rate to）。24h 缓存；失败返回 stale:true / fallback。

    ?force=1 仅供排障强制刷新（仍受上游 8s 超时约束），前端日常不要传。
    """
    from_code, to_code, failure = _v027_fx_pair(request.args)
    if failure is not None:
        return failure
    force = request.args.get("force") in ("1", "true", "yes")
    payload, error = database.get_exchange_rate(from_code, to_code, force_refresh=force)
    if payload is None or error is not None:
        return jsonify(
            ok=False, code="rate_unavailable", error=error or "汇率暂不可用"
        ), 503
    return jsonify(ok=True, **payload)


@life_bp.route("/api/exchange/convert", methods=["POST"])
@login_required
def exchange_convert_api():
    """金额换算：body {amount, from, to}；Decimal 8 位小数精度，不写入任何账目。"""
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(ok=False, code="invalid_body", error="请求体必须是 JSON 对象"), 400
    from_code, to_code, failure = _v027_fx_pair(data)
    if failure is not None:
        return failure
    amount = data.get("amount")
    if isinstance(amount, bool) or not isinstance(amount, (int, float)):
        return jsonify(ok=False, code="invalid_amount", error="amount 必须是数字"), 400
    converted, rate, stale, source = database.convert_amount(amount, from_code, to_code)
    if converted is None:
        return jsonify(
            ok=False, code="rate_unavailable", error="汇率暂不可用，无法换算"
        ), 503
    return jsonify(
        ok=True,
        amount=amount,
        converted=converted,
        rate=rate,
        stale=stale,
        source=source,
    )


# ============================================================================
# K2 投资收益历史快照 API —— 仅末尾追加，上方既有路由/鉴权/缓存一行未改
# uid 唯一来源是 JWT 解析出的 g.current_user；body / query 里塞的 uid 一律无视。
# ============================================================================

@life_bp.route("/api/invest/return-series", methods=["GET"])
@login_required
def invest_return_series_api():
    """近 7 天 / 近 30 天 / 今年以来收益序列；快照不足如实标注，不造数据。"""
    try:
        days = int(request.args.get("days", "30"))
    except (TypeError, ValueError):
        return jsonify(ok=False, error="days 只能是 7 / 30 / 365"), 400
    if days not in (7, 30, 365):
        return jsonify(ok=False, error="days 只能是 7 / 30 / 365"), 400

    uid = int(g.current_user["id"])
    try:
        payload = database.get_return_series(uid, days)
    except Exception as exc:  # noqa: BLE001 - 单用户查询失败不影响其它接口
        current_app.logger.warning("[历史快照] 收益序列失败 uid=%s: %s", uid, exc)
        return jsonify(ok=False, error="收益序列读取失败"), 500
    return jsonify(payload)


@life_bp.route("/api/invest/snapshot", methods=["POST"])
@login_required
def invest_snapshot_api():
    """手动触发当天快照（登录后可调一次）。已有当天快照则 created:false。"""
    uid = int(g.current_user["id"])
    try:
        snapshot, created = database.ensure_daily_snapshot(uid)
    except Exception as exc:  # noqa: BLE001 - 快照失败不阻断主流程
        current_app.logger.warning("[历史快照] 落快照失败 uid=%s: %s", uid, exc)
        return jsonify(ok=False, error="快照写入失败"), 500
    # 与全局 after_request 双保险；invalidate_record_caches 本身幂等，不冲突。
    cache_ext.invalidate_record_caches()
    return jsonify(ok=True, created=created, snapshot=snapshot)


# ============================================================================
# A1 账户详情：分期计划 / 核对汇总（只读聚合）
# 仅末尾追加两个 GET 端点，不改既有路由；账户不存在或不属于当前用户一律 404。
# ============================================================================

def _a1_account_missing():
    """A1 统一 404：越权与不存在同一种结果，不泄漏他人账户是否存在（只读端点）。"""
    return jsonify(ok=False, error="账户不存在"), 404


@life_bp.route("/api/accounts/<name>/installments", methods=["GET"])
@login_required
def account_installments_api(name):
    """账户下所有未删除账单的分期计划 + 汇总。

    返回 {"ok": true, "account": {...}, "installments": [...], "summary": {...}}；
    账户不存在 / 不属于当前用户：404 {"ok": false, "error": "账户不存在"}。
    """
    data = database.list_account_installments(name)
    if data is None:
        return _a1_account_missing()
    account = database.account_public_snapshot(name)
    if account is None:
        # 极端竞态：查询与快照之间账户被删，仍按「不存在」处理
        return _a1_account_missing()
    return jsonify(ok=True, account=account, **data)


@life_bp.route("/api/accounts/<name>/reconcile", methods=["GET"])
@login_required
def account_reconcile_api(name):
    """账户核对汇总：账面余额 / 流水净额 / 推算期初 / 本月收支。

    返回 {"ok": true, "account": {...}, "summary": {...}, "as_of": "..."}；
    账户不存在 / 不属于当前用户：404 {"ok": false, "error": "账户不存在"}。
    """
    data = database.account_reconcile_summary(name)
    if data is None:
        return _a1_account_missing()
    return jsonify(ok=True, **data)
