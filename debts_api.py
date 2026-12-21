"""v0.16.42 · 借贷（Debt）蓝图

从 app.py 抽出的第二组独立业务路由，行为与抽出前逐行一致：

    GET    /api/debts                              全部借贷（?contact_id / ?status 可选筛选）
    POST   /api/debts                              新增（可带凭证截图 Base64）
    PUT    /api/debts/<int:debt_id>                编辑
    DELETE /api/debts/<int:debt_id>                删除
    POST   /api/debts/<int:debt_id>/settle         结清（有利息时自动补利息账单）
    POST   /api/debts/<int:debt_id>/repay          还款闭环（扣/加余额 + 流水 + 到期自动结清）
    POST   /api/records/<int:record_id>/reimburse  报销闭环（生成报销入账流水）

边界约定
--------
1. 鉴权、访问密码与多用户隔离沿用 app.py 的 before_request（读取 g.current_user），
   本蓝图不新增也不放宽任何守卫。
2. 数据读写全部走 database 的高层 API（list_debts / create_debt / ...），不直接写 SQL。
3. 凭证截图的解码与落盘走 ai_media（与 AI 截图记账同一套校验与压缩口径）。
"""

from __future__ import annotations

from flask import Blueprint, jsonify, request

import database
from ai_media import _decode_ai_image, _save_ai_image_to_disk

debts_bp = Blueprint("debts_api_v01642", __name__)


@debts_bp.route("/api/debts", methods=["GET"])
def list_debts_api():
    """全部借贷；?contact_id=1 筛人，?status=unpaid 筛未结清。"""
    contact_id = request.args.get("contact_id", type=int)
    status = (request.args.get("status") or "").strip()
    if status and status not in database.DEBT_STATUSES:
        return jsonify(error="status 只能是 unpaid / paid"), 400

    archived_raw = (request.args.get("archived") or "").strip().lower()
    if archived_raw in ("all", "any"):
        archived = None
    elif archived_raw in ("1", "true", "yes"):
        archived = True
    else:
        archived = False
    debts = database.list_debts(
        contact_id=contact_id, status=status or None, archived=archived
    )
    archived_count = len(database.list_debts(archived=True))
    return jsonify(count=len(debts), debts=debts, archived_count=archived_count)


@debts_bp.route("/api/debts", methods=["POST"])
def create_debt_api():
    """body: {"contact_id":1,"amount":100,"type":"lend","account":"现金","date":"...","status":"unpaid"}"""
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400

    image_path = ""
    if isinstance(data.get("image"), str) and data["image"].strip():
        raw, mime, image_error = _decode_ai_image(data["image"], data.get("mime"))
        if image_error is not None:
            return jsonify(error=image_error), 400
        image_path, image_error = _save_ai_image_to_disk(raw, mime)
        if image_error is not None:
            return jsonify(error=image_error), 400

    account = data.get("account", database.DEFAULT_ACCOUNT)
    if not isinstance(account, str):
        return jsonify(error="account 必须是字符串"), 400
    interest = data.get("interest") or 0
    try:
        interest = float(interest)
    except (TypeError, ValueError):
        return jsonify(error="interest 必须是数字"), 400

    debt, error = database.create_debt(
        data.get("contact_id"),
        data.get("amount"),
        debt_type=data.get("type", "lend"),
        account=account,
        date=data.get("date"),
        status=data.get("status", "unpaid"),
        due_date=data.get("due_date") or "",
        interest=interest,
        image_path=image_path,
    )
    if error is not None:
        status = 404 if error == "联系人不存在" else 400
        return jsonify(error=error), status
    return jsonify(debt), 201


@debts_bp.route("/api/debts/<int:debt_id>", methods=["PUT"])
def update_debt_api(debt_id):
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400

    debt, error = database.update_debt(
        debt_id,
        contact_id=data.get("contact_id"),
        amount=data.get("amount"),
        debt_type=data.get("type"),
        account=data.get("account"),
        date=data.get("date"),
        status=data.get("status"),
        due_date=data.get("due_date"),
        interest=data.get("interest"),
        image_path=data.get("image_path"),
    )
    if error is not None:
        status = 404 if error == "借贷记录不存在" else 400
        return jsonify(error=error), status
    return jsonify(debt)


@debts_bp.route("/api/debts/<int:debt_id>", methods=["DELETE"])
def delete_debt_api(debt_id):
    deleted, error = database.delete_debt(debt_id)
    if error is not None:
        return jsonify(error=error), 404
    return jsonify(ok=True)


@debts_bp.route("/api/debts/<int:debt_id>/archive", methods=["POST"])
def archive_debt_api(debt_id):
    """归档已结清借贷：默认列表不再展示，不影响余额；可随时取消归档。"""
    debt, error = database.archive_debt(debt_id, True)
    if error is not None:
        return jsonify(error=error), (404 if error == "借贷记录不存在" else 400)
    return jsonify(debt=debt, message="已归档")


@debts_bp.route("/api/debts/<int:debt_id>/unarchive", methods=["POST"])
def unarchive_debt_api(debt_id):
    """取消归档，恢复到已结清列表。"""
    debt, error = database.archive_debt(debt_id, False)
    if error is not None:
        return jsonify(error=error), (404 if error == "借贷记录不存在" else 400)
    return jsonify(debt=debt, message="已取消归档")


@debts_bp.route("/api/debts/<int:debt_id>/settle", methods=["POST"])
def settle_debt_api(debt_id):
    """结清借贷：状态置 paid；有利息时自动补一笔利息收入/支出账单。"""
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400
    debt, record, error = database.settle_debt(debt_id, data.get("date"))
    if error is not None:
        status = 404 if error == "借贷记录不存在" else 400
        return jsonify(error=error), status
    return jsonify(debt=debt, record=record, message="已结清" + ("，利息账单已入账" if record else ""))


@debts_bp.route("/api/debts/<int:debt_id>/repay", methods=["POST"])
def repay_debt_api(debt_id):
    """v0.13.8 还款闭环：扣/加资金账户余额 + 生成流水 + 累加已还 + 到期自动结清。"""
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400
    amount = data.get("amount")
    if isinstance(amount, bool) or not isinstance(amount, (int, float)):
        return jsonify(error="amount 必须是数字"), 400
    account = data.get("account")
    if account is not None and not isinstance(account, str):
        return jsonify(error="account 必须是字符串"), 400
    debt, record, error = database.repay_debt(
        debt_id, amount, account, data.get("date")
    )
    if error is not None:
        status = 404 if error == "借贷记录不存在" else 400
        return jsonify(error=error), status
    message = "已结清" if debt["status"] == "paid" else "已还 %.2f，剩余 %.2f" % (
        float(amount),
        debt["remaining"],
    )
    return jsonify(debt=debt, record=record, message=message)


@debts_bp.route("/api/records/<int:record_id>/reimburse", methods=["POST"])
def reimburse_record_api(record_id):
    """v0.13.8 报销闭环：生成报销入账流水并累加已报销金额。"""
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400
    amount = data.get("amount")
    if amount is not None and (
        isinstance(amount, bool) or not isinstance(amount, (int, float))
    ):
        return jsonify(error="amount 必须是数字"), 400
    account = data.get("account")
    if account is not None and not isinstance(account, str):
        return jsonify(error="account 必须是字符串"), 400
    record, flow, error = database.reimburse_record(
        record_id, amount, account, data.get("date")
    )
    if error is not None:
        status = 404 if error == "账目不存在" else 400
        return jsonify(error=error), status
    return jsonify(record=record, flow=flow, message="已标记报销并入账")
