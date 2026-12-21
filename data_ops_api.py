"""v0.16.49 · 数据进出与周期业务蓝图（导出 / 拖拽排序 / 月度结账 / 周期模板 / 报销进阶 / 三端同步）

从 app.py 抽出的第八个蓝图，行为与抽出前逐行一致：16 条路由。

    GET  /api/export                          导出 CSV（带 BOM）
    PUT  /api/categories/order                分类拖拽排序
    PUT  /api/accounts/order                  账户拖拽排序
    /api/biz/*                                月度结账 / 周期模板 / 报销进阶（BIZ-V0151，9 条）
    /api/sync/*                               三端同步协议 v1（4 条）

边界约定
--------
1. 鉴权沿用 app.py 的 before_request（JWT → `g.current_user`）+ 路由上的 `@login_required`；
   本蓝图不新增也不放宽任何守卫。
2. 数据读写全部走 database 的高层 API（list_records / reorder_* / biz_* / sync_*），不直接写 SQL。
3. 财务红线不变：唯一动余额的入口是周期账单生成 `/api/biz/recurring/generate`，
   且只经 `database.generate_recurring_bill -> add_record`；本蓝图未改任何一行口径。
"""

from __future__ import annotations

import datetime
import io

from flask import Blueprint, Response, g, jsonify, request

import database
from auth_guard import login_required

data_ops_bp = Blueprint("data_ops_api_v01649", __name__)


# ---------------- 导出 CSV（带 BOM，Excel 打开不乱码） ----------------

TYPE_LABELS = {"expense": "支出", "income": "收入", "transfer": "转账"}


@data_ops_bp.route("/api/export")
def export_records():
    """把全部账目导成 CSV。开头的 \\ufeff 是给 Excel 认 UTF-8 用的 BOM。"""
    buffer = io.StringIO()
    buffer.write(chr(0xFEFF))
    headers = ["日期", "类型", "分类", "账户", "转入账户", "金额", "手续费", "公式", "备注"]
    crlf = chr(13) + chr(10)
    buffer.write(",".join(headers) + crlf)

    def cell(value):
        """普通字段：含逗号/引号/换行时才加引号，其余保持可读。"""
        text = "" if value is None else str(value)
        # CSV 公式注入：Excel/WPS 会把 = + - @ 开头的文本当公式执行
        if text[:1] in ("=", "+", "-", "@", chr(9), chr(13)):
            text = "'" + text
        if any(char in text for char in (",", '"', chr(13), chr(10))):
            return '"' + text.replace('"', '""') + '"'
        return text

    for record in database.list_records():
        # 日期列写成 ="2026-10-26 22:07"：Excel 会当成公式算成文本，
        # 不再把「2026-10-26 22:07」误认成超长数字而只显示一串 ####。
        date_cell = '="%s"' % record["date"]
        rest = [
            TYPE_LABELS.get(record["type"], record["type"]),
            record["category"],
            record["account"],
            record.get("to_account", ""),
            "%.2f" % round(record["amount"], 2),
            "%.2f" % round(record.get("fee", 0), 2),
            record.get("formula", ""),
            record.get("note", ""),
        ]
        buffer.write(date_cell + "," + ",".join(cell(value) for value in rest) + crlf)

    filename = "ai-accounting-%s.csv" % datetime.datetime.now().strftime("%Y%m%d-%H%M")
    return Response(
        buffer.getvalue(),
        mimetype="text/csv",
        headers={"Content-Disposition": 'attachment; filename="%s"' % filename},
    )


# ---------------- 拖拽排序：分类 / 账户 ----------------

@data_ops_bp.route("/api/categories/order", methods=["PUT"])
def reorder_categories():
    """body: {"ids": [3, 1, 2], "parent_id": null} —— 只重排同一父级下的兄弟分类。"""
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400

    parent_id = data.get("parent_id")
    if parent_id is not None and (
        isinstance(parent_id, bool) or not isinstance(parent_id, int)
    ):
        return jsonify(error="parent_id 必须是整数或 null"), 400

    error = database.reorder_categories(data.get("ids"), parent_id)
    if error is not None:
        return jsonify(error=error), 400
    return jsonify(ok=True)


@data_ops_bp.route("/api/accounts/order", methods=["PUT"])
def reorder_accounts():
    """body: {"names": ["微信", "支付宝", ...]} —— 账户是全量顺序，可跨大类拖。"""
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400

    error = database.reorder_accounts(data.get("names"))
    if error is not None:
        return jsonify(error=error), 400
    return jsonify(ok=True)


# ==================== BIZ-V0151 业务专项路由：月度结账 / 周期模板 / 报销进阶 ====================
# Agent G 追加，全部走 database 层函数（SQL 自带 user_id），不改图片区 / K 线区任何一行。
# 财务红线：唯一动余额的入口是 /generate，且只经 database.generate_recurring_bill -> add_record。


@data_ops_bp.route("/api/biz/monthly-settlement", methods=["GET"])
@login_required
def biz_monthly_settlement():
    """月度结账单卡：?month=YYYY-MM。口径与 /api/statistics 一致。"""
    month = (request.args.get("month") or "").strip()
    if not month:
        month = datetime.date.today().strftime("%Y-%m")
    result = database.monthly_settlement(month, user_id=database.current_user_id())
    if result is None:
        return jsonify(error="month 必须是有效的 YYYY-MM"), 400
    return jsonify(result)


@data_ops_bp.route("/api/biz/recurring/templates", methods=["GET"])
@login_required
def biz_recurring_list():
    return jsonify(templates=database.list_recurring_templates(user_id=database.current_user_id()))


@data_ops_bp.route("/api/biz/recurring/templates", methods=["POST"])
@login_required
def biz_recurring_create():
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400
    tpl, error = database.create_recurring_template(data, user_id=database.current_user_id())
    if error:
        return jsonify(error=error), 400
    return jsonify(template=tpl), 201


@data_ops_bp.route("/api/biz/recurring/templates/<int:template_id>", methods=["PUT"])
@login_required
def biz_recurring_update(template_id):
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400
    tpl, error = database.update_recurring_template(
        template_id, data, user_id=database.current_user_id()
    )
    if error:
        return jsonify(error=error), 400
    return jsonify(template=tpl)


@data_ops_bp.route("/api/biz/recurring/templates/<int:template_id>", methods=["DELETE"])
@login_required
def biz_recurring_delete(template_id):
    if not database.delete_recurring_template(template_id, user_id=database.current_user_id()):
        return jsonify(error="模板不存在"), 404
    return jsonify(ok=True)


@data_ops_bp.route("/api/biz/recurring/reminders", methods=["GET"])
@login_required
def biz_recurring_reminders():
    """到期提醒（只读）：前端合并进通知中心，不落库、不改余额。"""
    return jsonify(notifications=database.recurring_due_reminders(
        user_id=database.current_user_id()
    ))


@data_ops_bp.route("/api/biz/recurring/templates/<int:template_id>/generate", methods=["POST"])
@login_required
def biz_recurring_generate(template_id):
    """手动生成账单（唯一动余额入口，绝无自动定时器）。body 可带 account/date/amount/note。"""
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400
    record, error = database.generate_recurring_bill(
        template_id, data, user_id=database.current_user_id()
    )
    if error:
        return jsonify(error=error), 400
    return jsonify(record=record)


def _archived_flag():
    """解析 ?archived=：1/true 只看已归档，all 不过滤，默认只看未归档。"""
    raw = (request.args.get("archived") or "").strip().lower()
    if raw in ("all", "any"):
        return None
    return raw in ("1", "true", "yes")


@data_ops_bp.route("/api/biz/reimbursements/<int:record_id>/archive", methods=["POST"])
@login_required
def biz_reimbursement_archive(record_id):
    """归档已报销完的账目：默认列表不再展示，不影响账本与余额。"""
    ok, error = database.set_reimbursement_archived(record_id, True)
    if error is not None:
        return jsonify(error=error), (404 if error == "账目不存在" else 400)
    return jsonify(ok=True, record=database.get_record(record_id), message="已归档")


@data_ops_bp.route("/api/biz/reimbursements/<int:record_id>/unarchive", methods=["POST"])
@login_required
def biz_reimbursement_unarchive(record_id):
    """取消归档，恢复到已报销列表。"""
    ok, error = database.set_reimbursement_archived(record_id, False)
    if error is not None:
        return jsonify(error=error), (404 if error == "账目不存在" else 400)
    return jsonify(ok=True, record=database.get_record(record_id), message="已取消归档")


@data_ops_bp.route("/api/biz/reimbursements", methods=["GET"])
@login_required
def biz_reimbursements():
    """报销列表：?contact_id=&status=all|pending|partial|done&archived=0|1|all。"""
    contact_id = (request.args.get("contact_id") or "").strip()
    status = (request.args.get("status") or "all").strip()
    archived = _archived_flag()
    rows = database.list_reimbursements(
        contact_id=contact_id or None, status=status,
        user_id=database.current_user_id(), archived=archived,
    )
    contacts = database.list_reimbursement_contacts(user_id=database.current_user_id())
    archived_count = len(database.list_reimbursements(
        archived=True, user_id=database.current_user_id()
    ))
    return jsonify(reimbursements=rows, contacts=contacts, archived_count=archived_count)


@data_ops_bp.route("/api/biz/reimbursements/export", methods=["GET"])
@login_required
def biz_reimbursements_export():
    """报销记录导出 CSV（UTF-8 BOM，Excel 不乱码）。筛选条件与列表一致。"""
    contact_id = (request.args.get("contact_id") or "").strip()
    status = (request.args.get("status") or "all").strip()
    rows = database.list_reimbursements(
        contact_id=contact_id or None, status=status,
        user_id=database.current_user_id(), archived=_archived_flag(),
    )
    buffer = io.StringIO()
    buffer.write(chr(0xFEFF))
    crlf = chr(13) + chr(10)
    headers = ["日期", "类型", "分类", "账户", "报销人", "账目金额",
               "应报销", "已报销", "待报销", "报销进度", "状态", "备注"]
    buffer.write(",".join(headers) + crlf)

    def cell(value):
        text = "" if value is None else str(value)
        # CSV 公式注入：Excel/WPS 会把 = + - @ 开头的文本当公式执行
        if text[:1] in ("=", "+", "-", "@", chr(9), chr(13)):
            text = "'" + text
        if any(ch in text for ch in (",", '"', chr(13), chr(10))):
            return '"' + text.replace('"', '""') + '"'
        return text

    state_label = {"pending": "待报销", "partial": "部分报销", "done": "已报销完"}
    for rec in rows:
        values = [
            '="%s"' % (rec.get("date") or ""),
            "支出",
            rec.get("category") or "",
            rec.get("account") or "",
            rec.get("reimbursement_contact_name") or "",
            "%.2f" % round(float(rec.get("amount") or 0), 2),
            "%.2f" % round(float(rec.get("reimburse_total") or 0), 2),
            "%.2f" % round(float(rec.get("reimburse_paid") or 0), 2),
            "%.2f" % round(float(rec.get("reimburse_remaining") or 0), 2),
            "%.1f%%" % float(rec.get("reimburse_pct") or 0),
            state_label.get(rec.get("reimburse_state"), ""),
            rec.get("note") or "",
        ]
        buffer.write(",".join(cell(v) for v in values) + crlf)

    filename = "reimbursements-%s.csv" % datetime.datetime.now().strftime("%Y%m%d-%H%M")
    return Response(
        buffer.getvalue(),
        mimetype="text/csv",
        headers={"Content-Disposition": 'attachment; filename="%s"' % filename},
    )


# ==================== 三端同步 API（契约 v1 · 网页端=云端服务器角色） ====================
# 鉴权复用 _identity_guard：/api/sync/* 不在 AUTH_PUBLIC_PATHS 中，未带合法 JWT
# 会由 before_request 直接 401；g.current_user / database.set_current_user 已就位，
# 所有数据库读写由 database 层按 user_id 强制隔离。


def _sync_uid():
    return int(g.current_user["id"])


@data_ops_bp.route("/api/sync/status", methods=["GET"])
@login_required
def sync_status_endpoint():
    """契约 3.1：同步前看服务器时间 / 最后变更 / 待同步条数。"""
    return jsonify(database.sync_status(_sync_uid()))


@data_ops_bp.route("/api/sync/pull", methods=["POST"])
@login_required
def sync_pull_endpoint():
    """契约 3.2：拉取 updated_at > since 的本用户变更（升序分页）。"""
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400
    entity_types = data.get("entity_types")
    if entity_types is not None and not isinstance(entity_types, list):
        return jsonify(error="entity_types 必须是数组"), 400
    return jsonify(
        database.sync_pull(
            _sync_uid(),
            since=data.get("since", 0),
            entity_types=entity_types,
            limit=data.get("limit", 500),
            cursor=data.get("cursor"),
        )
    )


@data_ops_bp.route("/api/sync/push", methods=["POST"])
@login_required
def sync_push_endpoint():
    """契约 3.3 + 第 4 节：增量合并不覆盖，冲突返回 conflicts。"""
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400
    return jsonify(
        database.sync_push(
            _sync_uid(),
            data.get("changes", []),
            device_id=data.get("device_id", ""),
        )
    )


@data_ops_bp.route("/api/sync/resolve", methods=["POST"])
@login_required
def sync_resolve_endpoint():
    """契约 3.4：用户在冲突弹窗选择后写入最终版本。"""
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400
    return jsonify(database.sync_resolve(_sync_uid(), data.get("resolutions", [])))
