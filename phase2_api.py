"""v0.16.47 · Phase 2 增效功能蓝图（标签 / 预算 / 分账 / 分期 / 退款 / 账单合并 / 首页卡片 / 攒钱目标）

从 app.py 抽出的第六个蓝图，行为与抽出前逐行一致：25 条路由 + 2 个蓝图级错误处理器。

    /api/tags*                     标签（多对多）
    /api/budgets*                  预算
    /api/records/<id>/members      分账
    /api/records/<id>/installment  分期（只展示，不改统计）
    /api/records/<id>/refund       退款（只展示，不改统计）
    /api/records/<id>/combine      账单合并（只做关联标记，不改统计）
    /api/home-cards                首页卡片偏好
    /api/goals*                    攒钱 / 省钱目标

边界约定
--------
1. 鉴权沿用 app.py 的 before_request（`_identity_guard` 写 `g.current_user`）+ 路由上的
   `@login_required` 二次确认；本蓝图不新增也不放宽任何守卫。
2. user_id 一律显式取 `g.current_user["id"]` 并透传数据层函数，不依赖隐式上下文。
3. 他人的数据一律按「不存在」返回 404，不泄漏存在性；records 表零改动。
4. 错误处理：数据层未就绪 → 503 `phase2_not_ready`；`database.RecordError` → 400
   （其子类 `Phase2NotFoundError` → 404），由蓝图级 errorhandler 统一翻译。
5. 参数校验小工具 `_p2_*` 只服务本模块，原样随区块搬入，未改任何校验口径。
"""

from __future__ import annotations

import datetime
import math
import re

from flask import Blueprint, g, jsonify, request

import cache_ext
import database
from auth_guard import login_required

phase2_bp = Blueprint("phase2_api_v01647", __name__)


# ==================== Phase 2 增效功能 API（v0.16 · 落地契约第四节） ====================
# 竞品对标六项功能的后端接口，全部收拢在本区块，既有路由 / 函数一行未动。
# 硬约束（勿改）：
#   1. 鉴权复用 _identity_guard（未登录直接 401）+ @login_required（路由内二次确认）；
#   2. user_id 一律显式取 g.current_user["id"] 并透传数据层函数，不依赖隐式上下文（双保险）；
#   3. 他人的数据一律按「不存在」返回 404，不泄漏存在性（records 之外的资源用 user_id 过滤）；
#   4. records 表零改动：标签 / 预算 / 分账 / 分期 / 退款 / 合并全部读写独立新表；
#      退款与分期只存展示数据，不参与既有统计口径（统计增强留待后续迭代）；
#   5. 所有写操作后清账目缓存；参数不合法统一 400 + {"error": "..."}。


class _Phase2NotReady(Exception):
    """数据层函数尚未落地时的占位异常（data-engineer 并行开发期间使用）。"""


class _Phase2Data(object):
    """数据层薄代理：只做「函数是否存在」检查，调用签名严格按契约第三节传参。"""

    def __getattr__(self, name):
        fn = getattr(database, name, None)
        if not callable(fn):
            raise _Phase2NotReady(name)
        return fn


_p2_db = _Phase2Data()


@phase2_bp.errorhandler(_Phase2NotReady)
def _phase2_data_not_ready(error):
    """数据层未就绪时回 503 + 明确提示，而不是 AttributeError 500 打穿堆栈。"""
    return (
        jsonify(error="Phase 2 数据层尚未就绪（缺少函数 %s）" % error, code="phase2_not_ready"),
        503,
    )


# 数据层校验异常的兜底翻译：本区块的接口在调用前已做前置校验，
# 但数据层自己也会抛（空名 / 重名 / 金额不守恒 / 退款超额 / 非法 scope…），
# 一律翻成 400，绝不因为漏了 try 就 500。
# Phase2NotFoundError 是 RecordError 的子类，Flask 会优先命中更具体的那个 → 404。
@phase2_bp.errorhandler(database.RecordError)
def _phase2_record_error(error):
    if isinstance(error, getattr(database, "Phase2NotFoundError", ())):
        return jsonify(error=str(error) or "资源不存在"), 404
    return jsonify(error=str(error) or "参数不合法"), 400


# ---------------- 公共小工具（只服务本区块） ----------------

_HEX_COLOR_RE = re.compile(r"^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$")
_PERIOD_RE = re.compile(r"^\d{4}-(0[1-9]|1[0-2])$")
_MAX_AMOUNT = 99999999.99


def _p2_uid():
    """当前登录用户 id。identity_guard 已保证这里一定是合法登录用户。"""
    return int(g.current_user["id"])


def _p2_body():
    """取请求体并要求是 JSON 对象；不是对象就返回 None（调用方回 400）。"""
    data = request.get_json(silent=True)
    return data if isinstance(data, dict) else None


def _p2_bad(message):
    """统一的 400 响应。"""
    return jsonify(error=message), 400


def _p2_missing(what="记录"):
    """统一的 404 响应：越权与不存在在这里是同一种结果。"""
    return jsonify(error="%s不存在" % what), 404


def _p2_touch_records():
    """写操作后清账目缓存；缓存层缺失时静默跳过，不让缓存拖垮写接口。"""
    invalidate = getattr(cache_ext, "invalidate_record_caches", None)
    if callable(invalidate):
        invalidate()


def _p2_text(raw, field, max_len=32, required=True):
    """文本校验：返回 (清洗后的文本, 错误信息)。"""
    if raw is None:
        raw = ""
    if not isinstance(raw, str):
        return None, "%s必须是字符串" % field
    text = raw.strip()
    if not text:
        if required:
            return None, "%s不能为空" % field
        return "", None
    if len(text) > max_len:
        return None, "%s不能超过 %d 个字符" % (field, max_len)
    return text, None


def _p2_number(raw, field, minimum=None, maximum=None, required=True):
    """数值/金额校验：返回 (四舍五入到分的数值, 错误信息)。

    字符串数字也收（前端 input 直接传字符串很常见），bool 单独排掉。
    """
    if raw is None or (isinstance(raw, str) and not raw.strip()):
        if required:
            return None, "%s不能为空" % field
        return None, None
    if isinstance(raw, bool):
        return None, "%s必须是数字" % field
    try:
        value = float(raw)
    except (TypeError, ValueError):
        return None, "%s必须是数字" % field
    # NaN / inf 会让后面的大小比较全部失效，必须单独拦掉
    if value != value or value in (float("inf"), float("-inf")):
        return None, "%s必须是有效数字" % field
    value = round(value, 2)
    if minimum is not None and value < minimum:
        return None, "%s不能小于 %s" % (field, minimum)
    if maximum is not None and value > maximum:
        return None, "%s不能大于 %s" % (field, maximum)
    return value, None


def _p2_int(raw, field, minimum=None, maximum=None, required=True):
    """整数校验：收 int、整值 float、纯数字字符串；返回 (整数, 错误信息)。"""
    if raw is None or (isinstance(raw, str) and not raw.strip()):
        if required:
            return None, "%s不能为空" % field
        return None, None
    if isinstance(raw, bool):
        return None, "%s必须是整数" % field
    if isinstance(raw, int):
        value = raw
    elif isinstance(raw, float) and float(raw).is_integer():
        value = int(raw)
    elif isinstance(raw, str) and re.fullmatch(r"[+-]?\d+", raw.strip()):
        value = int(raw.strip())
    else:
        return None, "%s必须是整数" % field
    if minimum is not None and value < minimum:
        return None, "%s不能小于 %d" % (field, minimum)
    if maximum is not None and value > maximum:
        return None, "%s不能大于 %d" % (field, maximum)
    return value, None


def _p2_flag(raw, field, default=False):
    """布尔开关校验（兼容 true/false、1/0、"1"/"0"）。"""
    if raw is None:
        return default, None
    if isinstance(raw, bool):
        return raw, None
    if isinstance(raw, int) and raw in (0, 1):
        return bool(raw), None
    if isinstance(raw, str):
        text = raw.strip().lower()
        if text in ("1", "true", "yes", "on"):
            return True, None
        if text in ("0", "false", "no", "off", ""):
            return False, None
    return None, "%s必须是布尔值" % field


def _p2_color(raw):
    """标签颜色：不传给默认色，传了必须是 #RGB / #RRGGBB / #RRGGBBAA。"""
    if raw is None or (isinstance(raw, str) and not raw.strip()):
        return "#5b8def", None
    if not isinstance(raw, str):
        return None, "color 必须是形如 #5b8def 的颜色值"
    text = raw.strip()
    if not _HEX_COLOR_RE.match(text):
        return None, "color 必须是形如 #5b8def 的颜色值"
    return text, None


def _p2_period(raw):
    """预算周期 YYYY-MM；不传默认当月（前端首屏就不必自己拼月份）。"""
    if raw is None or (isinstance(raw, str) and not raw.strip()):
        return datetime.date.today().strftime("%Y-%m"), None
    if not isinstance(raw, str):
        return None, "period 必须形如 2026-10"
    text = raw.strip()
    if not _PERIOD_RE.match(text):
        return None, "period 必须形如 2026-10（年-月）"
    return text, None


def _p2_date(raw):
    """退款日期 YYYY-MM-DD；不传默认今天。"""
    if raw is None or (isinstance(raw, str) and not raw.strip()):
        return datetime.date.today().strftime("%Y-%m-%d"), None
    if not isinstance(raw, str):
        return None, "refund_date 必须形如 2026-10-26"
    text = raw.strip()
    try:
        parsed = datetime.datetime.strptime(text, "%Y-%m-%d")
    except ValueError:
        return None, "refund_date 必须形如 2026-10-26"
    return parsed.strftime("%Y-%m-%d"), None


def _p2_owned_record(record_id):
    """取「当前用户自己的」账目；他人的账目在这里等价于不存在（get_record 带 user_id 过滤）。

    回收站里的账目也按不存在处理，避免给已删除账单挂分账 / 分期 / 标签。
    """
    record = database.get_record(record_id)
    if not record or record.get("deleted_at"):
        return None
    return record


def _p2_id_list(raw, field, min_len=1, max_len=50):
    """整数数组校验：去重保序，返回 (ids, 错误信息)。"""
    if not isinstance(raw, list):
        return None, "%s 必须是数组" % field
    if len(raw) < min_len:
        return None, "%s 至少需要 %d 项" % (field, min_len)
    if len(raw) > max_len:
        return None, "%s 最多 %d 项" % (field, max_len)
    ids = []
    for item in raw:
        value, error = _p2_int(item, field, minimum=1, maximum=2147483647)
        if error:
            return None, error
        if value not in ids:
            ids.append(value)
    if len(ids) < min_len:
        return None, "%s 至少需要 %d 项" % (field, min_len)
    return ids, None


# ---------------- 功能 1：标签（多对多） ----------------

@phase2_bp.route("/api/tags", methods=["GET"])
@login_required
def phase2_list_tags():
    """当前用户的标签列表（软删的不返回）。"""
    return jsonify(tags=_p2_db.list_tags(_p2_uid()))


@phase2_bp.route("/api/tags", methods=["POST"])
@login_required
def phase2_create_tag():
    """新建标签：name 必填 ≤20 字且同名不重复，color 缺省 #5b8def。"""
    data = _p2_body()
    if data is None:
        return _p2_bad("请求体必须是 JSON 对象")

    name, error = _p2_text(data.get("name"), "标签名称", 20)
    if error:
        return _p2_bad(error)
    color, error = _p2_color(data.get("color"))
    if error:
        return _p2_bad(error)

    # 重名在这里先拦一道：数据层撞唯一约束的行为由 data-engineer 决定，接口不该靠异常表达 400
    uid = _p2_uid()
    for tag in _p2_db.list_tags(uid):
        if (tag.get("name") or "").strip() == name:
            return _p2_bad("标签名称「%s」已存在" % name)

    tag = _p2_db.create_tag(uid, name, color)
    if not tag:
        return _p2_bad("标签创建失败")
    _p2_touch_records()
    return jsonify(tag=tag)


@phase2_bp.route("/api/tags/<int:tag_id>", methods=["PUT"])
@login_required
def phase2_update_tag(tag_id):
    """改名 / 改色。标签不存在或属于他人 → 404。"""
    data = _p2_body()
    if data is None:
        return _p2_bad("请求体必须是 JSON 对象")

    name, error = _p2_text(data.get("name"), "标签名称", 20)
    if error:
        return _p2_bad(error)
    color, error = _p2_color(data.get("color"))
    if error:
        return _p2_bad(error)

    uid = _p2_uid()
    for tag in _p2_db.list_tags(uid):
        if tag.get("id") == tag_id:
            continue
        if (tag.get("name") or "").strip() == name:
            return _p2_bad("标签名称「%s」已存在" % name)

    tag = _p2_db.update_tag(uid, tag_id, name, color)
    if not tag:
        return _p2_missing("标签")
    _p2_touch_records()
    return jsonify(tag=tag)


@phase2_bp.route("/api/tags/<int:tag_id>", methods=["DELETE"])
@login_required
def phase2_delete_tag(tag_id):
    """软删标签：只删标签，账目一条不动（关联关系由数据层清理）。"""
    if not _p2_db.delete_tag(_p2_uid(), tag_id):
        return _p2_missing("标签")
    _p2_touch_records()
    return jsonify(ok=True)


@phase2_bp.route("/api/tags/<int:tag_id>/records", methods=["GET"])
@login_required
def phase2_tag_records(tag_id):
    """【契约外补充·只读】按标签取账单 id 列表，供账单页标签筛选使用。"""
    uid = _p2_uid()
    if not any(tag.get("id") == tag_id for tag in _p2_db.list_tags(uid)):
        return _p2_missing("标签")
    record_ids = _p2_db.list_record_ids_by_tag(uid, tag_id)
    return jsonify(tag_id=tag_id, count=len(record_ids), record_ids=record_ids)


@phase2_bp.route("/api/records/<int:record_id>/tags", methods=["GET"])
@login_required
def phase2_get_record_tags(record_id):
    """一条账目的标签列表。"""
    if _p2_owned_record(record_id) is None:
        return _p2_missing()
    return jsonify(tags=_p2_db.get_record_tags(_p2_uid(), record_id))


@phase2_bp.route("/api/records/<int:record_id>/tags", methods=["POST"])
@login_required
def phase2_set_record_tags(record_id):
    """整条覆盖式设置标签（传空数组等于清空）。标签 id 必须属于当前用户。"""
    data = _p2_body()
    if data is None:
        return _p2_bad("请求体必须是 JSON 对象")
    if _p2_owned_record(record_id) is None:
        return _p2_missing()

    tag_ids, error = _p2_id_list(data.get("tag_ids"), "tag_ids", min_len=0, max_len=20)
    if error:
        return _p2_bad(error)

    uid = _p2_uid()
    owned = {tag.get("id") for tag in _p2_db.list_tags(uid)}
    for tag_id in tag_ids:
        if tag_id not in owned:
            return _p2_bad("标签 %d 不存在或不属于当前用户" % tag_id)

    saved = _p2_db.set_record_tags(uid, record_id, tag_ids)
    _p2_touch_records()
    return jsonify(tag_ids=saved if saved is not None else tag_ids)


# ---------------- 功能 2：预算 ----------------

@phase2_bp.route("/api/budgets", methods=["GET"])
@login_required
def phase2_list_budgets():
    """某月（默认当月）的预算列表。"""
    period, error = _p2_period(request.args.get("period"))
    if error:
        return _p2_bad(error)
    return jsonify(period=period, budgets=_p2_db.list_budgets(_p2_uid(), period))


@phase2_bp.route("/api/budgets", methods=["POST"])
@login_required
def phase2_upsert_budget():
    """设置 / 更新预算：同一 (scope, category_id, period) 幂等覆盖，不产生重复行。"""
    data = _p2_body()
    if data is None:
        return _p2_bad("请求体必须是 JSON 对象")

    scope, error = _p2_text(data.get("scope"), "scope", 16)
    if error:
        return _p2_bad(error)
    if scope not in ("total", "category"):
        return _p2_bad("scope 只能是 total 或 category")

    period, error = _p2_period(data.get("period"))
    if error:
        return _p2_bad(error)

    amount, error = _p2_number(data.get("amount"), "预算金额", minimum=0.01, maximum=_MAX_AMOUNT)
    if error:
        return _p2_bad(error)

    category_id = None
    if scope == "category":
        category_id, error = _p2_int(data.get("category_id"), "category_id", minimum=1)
        if error:
            return _p2_bad(error)
        # get_category 自带 user_id 过滤，别人的分类在这里等价于不存在
        if database.get_category(category_id) is None:
            return _p2_bad("category_id 对应的分类不存在或不属于当前用户")
    elif data.get("category_id") not in (None, "", 0):
        return _p2_bad("scope=total 时不要传 category_id")

    budget = _p2_db.upsert_budget(_p2_uid(), scope, category_id, period, amount)
    if not budget:
        return _p2_bad("预算保存失败")
    _p2_touch_records()
    return jsonify(budget=budget)


@phase2_bp.route("/api/budgets/<int:budget_id>", methods=["DELETE"])
@login_required
def phase2_delete_budget(budget_id):
    """删一条预算；不是自己的预算等于不存在。"""
    if not _p2_db.delete_budget(_p2_uid(), budget_id):
        return _p2_missing("预算")
    _p2_touch_records()
    return jsonify(ok=True)


@phase2_bp.route("/api/budgets/status", methods=["GET"])
@login_required
def phase2_budget_status():
    """预算执行情况：已用金额由数据层从 records 只读聚合，不改统计口径。"""
    period, error = _p2_period(request.args.get("period"))
    if error:
        return _p2_bad(error)
    return jsonify(period=period, status=_p2_db.budget_status(_p2_uid(), period))


# ---------------- 功能 3：分账 ----------------

@phase2_bp.route("/api/records/<int:record_id>/members", methods=["GET"])
@login_required
def phase2_get_record_members(record_id):
    """一条账目的分账参与人。"""
    if _p2_owned_record(record_id) is None:
        return _p2_missing()
    return jsonify(members=_p2_db.get_record_members(_p2_uid(), record_id))


@phase2_bp.route("/api/records/<int:record_id>/members", methods=["POST"])
@login_required
def phase2_set_record_members(record_id):
    """整条覆盖式设置分账：各参与人金额之和必须等于账单金额（误差 ≤0.01）。

    传空数组等于清空分账。付款人最多一位。金额守恒由后端把关，前端只负责提示。
    """
    data = _p2_body()
    if data is None:
        return _p2_bad("请求体必须是 JSON 对象")
    record = _p2_owned_record(record_id)
    if record is None:
        return _p2_missing()

    raw_members = data.get("members")
    if not isinstance(raw_members, list):
        return _p2_bad("members 必须是数组")
    if len(raw_members) > 50:
        return _p2_bad("members 最多 50 人")

    uid = _p2_uid()
    members = []
    payer_count = 0
    for index, item in enumerate(raw_members):
        if not isinstance(item, dict):
            return _p2_bad("members[%d] 必须是对象" % index)

        contact_id = None
        if item.get("contact_id") not in (None, "", 0):
            contact_id, error = _p2_int(item.get("contact_id"), "members[%d].contact_id" % index, minimum=1)
            if error:
                return _p2_bad(error)
            # 联系人必须是自己的，防止把别人的联系人挂到自己的账上
            if database.get_contact(contact_id) is None:
                return _p2_bad("members[%d].contact_id 对应的联系人不存在或不属于当前用户" % index)

        member_name, error = _p2_text(
            item.get("member_name"), "members[%d].member_name" % index, 32, required=False
        )
        if error:
            return _p2_bad(error)
        if not member_name and contact_id is None:
            return _p2_bad("members[%d] 必须提供 member_name 或 contact_id" % index)

        amount, error = _p2_number(
            item.get("amount"), "members[%d].amount" % index, minimum=0, maximum=_MAX_AMOUNT
        )
        if error:
            return _p2_bad(error)

        is_payer, error = _p2_flag(item.get("is_payer"), "members[%d].is_payer" % index)
        if error:
            return _p2_bad(error)
        if is_payer:
            payer_count += 1
            if payer_count > 1:
                return _p2_bad("分账只能有一位付款人（is_payer=1）")

        members.append(
            {
                "contact_id": contact_id,
                "member_name": member_name,
                "amount": amount,
                "is_payer": 1 if is_payer else 0,
            }
        )

    if members:
        total = round(float(record.get("amount") or 0), 2)
        allocated = round(sum(member["amount"] for member in members), 2)
        if abs(allocated - total) > 0.01:
            return _p2_bad(
                "分账金额之和必须等于账单金额 %.2f（当前 %.2f）" % (total, allocated)
            )

    saved = _p2_db.set_record_members(uid, record_id, members)
    _p2_touch_records()
    return jsonify(members=saved if saved is not None else members)


# ---------------- 功能 4：分期（只展示，不改统计） ----------------

@phase2_bp.route("/api/records/<int:record_id>/installment", methods=["GET"])
@login_required
def phase2_get_record_installment(record_id):
    """分期信息；没设置过返回 null。"""
    if _p2_owned_record(record_id) is None:
        return _p2_missing()
    return jsonify(installment=_p2_db.get_record_installment(_p2_uid(), record_id))


@phase2_bp.route("/api/records/<int:record_id>/installment", methods=["POST"])
@login_required
def phase2_set_record_installment(record_id):
    """设置分期：只存展示数据（总期数 / 已还期数 / 每期金额），账单金额与统计不变。"""
    data = _p2_body()
    if data is None:
        return _p2_bad("请求体必须是 JSON 对象")
    if _p2_owned_record(record_id) is None:
        return _p2_missing()

    total_periods, error = _p2_int(data.get("total_periods"), "total_periods", minimum=1, maximum=600)
    if error:
        return _p2_bad(error)
    paid_periods, error = _p2_int(
        data.get("paid_periods", 0), "paid_periods", minimum=0, maximum=total_periods
    )
    if error:
        return _p2_bad(error)
    monthly_amount, error = _p2_number(
        data.get("monthly_amount"), "monthly_amount", minimum=0.01, maximum=_MAX_AMOUNT
    )
    if error:
        return _p2_bad(error)

    installment = _p2_db.set_record_installment(
        _p2_uid(), record_id, total_periods, paid_periods, monthly_amount
    )
    if not installment:
        return _p2_bad("分期保存失败")
    _p2_touch_records()
    return jsonify(installment=installment)


# ---------------- 功能 5：退款（只展示，不改统计） ----------------

@phase2_bp.route("/api/records/<int:record_id>/refund", methods=["GET"])
@login_required
def phase2_get_record_refund(record_id):
    """【契约外补充·只读】退款信息；没退款返回 null，供账单详情展示退款徽标。"""
    if _p2_owned_record(record_id) is None:
        return _p2_missing()
    return jsonify(refund=_p2_db.get_record_refund(_p2_uid(), record_id))


@phase2_bp.route("/api/records/<int:record_id>/refund", methods=["POST"])
@login_required
def phase2_set_record_refund(record_id):
    """登记退款：金额必须 >0 且不超过账单金额（误差 ≤0.01），只存展示数据。"""
    data = _p2_body()
    if data is None:
        return _p2_bad("请求体必须是 JSON 对象")
    record = _p2_owned_record(record_id)
    if record is None:
        return _p2_missing()

    refund_amount, error = _p2_number(
        data.get("refund_amount"), "退款金额", minimum=0.01, maximum=_MAX_AMOUNT
    )
    if error:
        return _p2_bad(error)
    record_total = round(float(record.get("amount") or 0), 2)
    if refund_amount > record_total + 0.01:
        return _p2_bad("退款金额不能超过账单金额 %.2f" % record_total)

    refund_date, error = _p2_date(data.get("refund_date"))
    if error:
        return _p2_bad(error)

    refund = _p2_db.set_record_refund(_p2_uid(), record_id, refund_amount, refund_date)
    if not refund:
        return _p2_bad("退款登记失败")
    _p2_touch_records()
    return jsonify(refund=refund)


# ---------------- 功能 6：账单合并（只做关联标记，不改统计） ----------------

@phase2_bp.route("/api/records/combine", methods=["POST"])
@login_required
def phase2_combine_records():
    """把 2~50 条自己的账单合并成一组；返回 group_id，账目金额一条都不动。"""
    data = _p2_body()
    if data is None:
        return _p2_bad("请求体必须是 JSON 对象")

    record_ids, error = _p2_id_list(data.get("record_ids"), "record_ids", min_len=2, max_len=50)
    if error:
        return _p2_bad(error)

    # 逐条确认归属：只要有一条不属于自己，整组拒绝（不做部分成功，避免半合并脏数据）
    for record_id in record_ids:
        if _p2_owned_record(record_id) is None:
            return _p2_missing("账单 %d " % record_id)

    result = _p2_db.combine_records(_p2_uid(), record_ids) or {}
    group_id = result.get("group_id")
    if not group_id:
        return _p2_bad("合并失败")
    _p2_touch_records()
    return jsonify(group_id=group_id, record_ids=record_ids)


@phase2_bp.route("/api/records/<int:record_id>/combine", methods=["GET"])
@login_required
def phase2_get_record_combine(record_id):
    """【契约外补充·只读】这条账目所属的合并组；没合并返回 null。"""
    if _p2_owned_record(record_id) is None:
        return _p2_missing()
    return jsonify(group=_p2_db.get_record_combine_group(_p2_uid(), record_id))


# ---------------- 功能 7：首页卡片偏好（存 app_settings，不新建表） ----------------

@phase2_bp.route("/api/home-cards", methods=["GET"])
@login_required
def phase2_get_home_cards():
    """首页卡片布局；从没存过时数据层返回默认 6 张卡配置。"""
    return jsonify(cards=_p2_db.get_home_cards(_p2_uid()))


@phase2_bp.route("/api/home-cards", methods=["POST"])
@login_required
def phase2_save_home_cards():
    """整份覆盖式保存卡片布局：每项 {id, visible, order}，id 不允许重复。

    这里不白名单校验卡片 id：新增卡片属于前端迭代范畴，后端只保证结构合法。
    """
    data = _p2_body()
    if data is None:
        return _p2_bad("请求体必须是 JSON 对象")

    raw_cards = data.get("cards")
    if not isinstance(raw_cards, list):
        return _p2_bad("cards 必须是数组")
    if not raw_cards:
        return _p2_bad("cards 不能为空")
    if len(raw_cards) > 20:
        return _p2_bad("cards 最多 20 项")

    cards = []
    seen_ids = set()
    for index, item in enumerate(raw_cards):
        if not isinstance(item, dict):
            return _p2_bad("cards[%d] 必须是对象" % index)
        card_id, error = _p2_text(item.get("id"), "cards[%d].id" % index, 32)
        if error:
            return _p2_bad(error)
        if card_id in seen_ids:
            return _p2_bad("cards 里的 id 不能重复（%s）" % card_id)
        seen_ids.add(card_id)

        visible, error = _p2_flag(item.get("visible"), "cards[%d].visible" % index, default=True)
        if error:
            return _p2_bad(error)
        order, error = _p2_int(item.get("order", index), "cards[%d].order" % index, minimum=0, maximum=99)
        if error:
            return _p2_bad(error)

        cards.append({"id": card_id, "visible": visible, "order": order})

    saved = _p2_db.save_home_cards(_p2_uid(), cards)
    _p2_touch_records()
    return jsonify(cards=saved if saved is not None else cards)


# ---------------- 攒钱 / 省钱目标（uid 隔离，复用 app_settings，零 DDL） ----------------


@phase2_bp.route("/api/goals", methods=["GET"])
@login_required
def user_get_goal():
    """读当前用户目标；没设过返回 goal:null（结单据此隐藏目标区）。

    uid 只从 g.current_user 取，body / query 里塞的 uid 一律无视。
    """
    return jsonify(ok=True, goal=database.get_user_goal(g.current_user["id"]))


@phase2_bp.route("/api/goals", methods=["PUT"])
@login_required
def user_put_goal():
    """设置 / 覆盖目标：type ∈ {savings,expense}、targetAmount>0、name≤30 字可空。

    body 里即使传了 uid 也不读——身份唯一来源是 JWT 解析出的 g.current_user。
    写成功后 bump 缓存代际号，让 /api/insights/monthly-report 立即反映新目标。
    """
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(ok=False, error="请求体必须是 JSON 对象"), 400
    gtype = data.get("type")
    if gtype not in database.USER_GOAL_TYPES:
        return jsonify(
            ok=False,
            error="type 只能是 " + " / ".join(database.USER_GOAL_TYPES),
        ), 400
    amount, error = _p2_number(
        data.get("targetAmount"),
        "targetAmount",
        minimum=database.USER_GOAL_AMOUNT_MIN,
        maximum=database.USER_GOAL_AMOUNT_MAX,
    )
    if error:
        return jsonify(ok=False, error=error), 400
    name, error = _p2_text(
        data.get("name", ""),
        "name",
        max_len=database.USER_GOAL_NAME_MAX,
        required=False,
    )
    if error:
        return jsonify(ok=False, error=error), 400
    try:
        goal = database.set_user_goal(
            g.current_user["id"],
            {"type": gtype, "name": name, "targetAmount": amount},
        )
    except database.RecordError as exc:
        return jsonify(ok=False, error=str(exc)), 400
    _p2_touch_records()
    return jsonify(ok=True, goal=goal)


@phase2_bp.route("/api/goals", methods=["DELETE"])
@login_required
def user_delete_goal():
    """清除当前用户目标（幂等：没设过也返回 ok:true）。"""
    removed = database.delete_user_goal(g.current_user["id"])
    _p2_touch_records()
    return jsonify(ok=True, deleted=bool(removed))


# ============================================================================
# v0.16.24 账户类型（普通 / 信贷 / 亲情）
# 新字段用 account_kind（也兼容 account_type）落到 accounts.account_type 列；
# 老字段 type（normal / investment）语义不变，两者正交。
# ============================================================================


def _v024_account_kind(data, default=None):
    """读新三类型；account_kind 优先，account_type 兼容，两者都没给返回 default。"""
    value = None
    for key in ("account_kind", "account_type"):
        if key in data and data.get(key) not in (None, ""):
            value = data.get(key)
            break
    if value is None:
        return default
    text = str(value).strip().lower()
    if text not in database.ACCOUNT_KINDS:
        return "__invalid__"
    return text


def _v024_account_extras(data, creating=False):
    """校验并归一账户类型专属字段，返回 (extras, error)。"""
    extras = {}
    for key, label in (("credit_limit", "信用额度"), ("monthly_limit", "每月额度"),
                       ("used_this_month", "本月已用")):
        if key not in data or data.get(key) is None:
            continue
        try:
            value = float(data.get(key))
        except (TypeError, ValueError):
            return None, "%s必须是数字" % label
        if not math.isfinite(value) or value < 0:
            return None, "%s必须是不小于 0 的有限数值" % label
        extras[key] = round(value, 2)
    for key, label in (("bill_day", "账单日"), ("repay_day", "还款日")):
        if key not in data or data.get(key) is None or str(data.get(key)).strip() == "":
            continue
        try:
            value = int(data.get(key))
        except (TypeError, ValueError):
            return None, "%s必须是 1 ~ 28 的整数" % label
        if value < 1 or value > 28:
            return None, "%s必须是 1 ~ 28 的整数" % label
        extras[key] = value
    if "giver" in data and data.get("giver") is not None:
        text = str(data.get("giver")).strip()
        if len(text) > 100:
            return None, "赠卡人不能超过 100 个字符"
        extras["giver"] = text
    return extras, None


@phase2_bp.route("/api/accounts/net-worth", methods=["GET"])
@login_required
def account_net_worth_api():
    """账户维度净资产：亲情账户排除、信贷负余额计负债。"""
    return jsonify(ok=True, **database.get_net_worth())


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
