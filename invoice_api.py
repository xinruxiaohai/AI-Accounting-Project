"""v0.16.40 · 发票（Invoice）蓝图

从 app.py 抽出的第一组独立业务路由，行为与抽出前逐行一致：

    GET    /api/invoices                     列表（?status=active|archived 可选筛选）
    POST   /api/invoices                     新增
    PUT    /api/invoices/<int:invoice_id>    编辑
    DELETE /api/invoices/<int:invoice_id>    删除

边界约定
--------
1. 鉴权、访问密码与多用户隔离沿用 app.py 的 before_request（读取 g.current_user），
   本蓝图不新增也不放宽任何守卫。
2. 数据读写全部走 database 的高层 API（list_invoices / create_invoice /
   update_invoice / delete_invoice），不直接写 SQL。
3. 金额校验用 math.isfinite() 拦 inf/nan（`"1e400"` → inf、`"nan"` → nan），
   避免 Infinity / NaN 写进 invoices.amount 后让前端 JSON.parse 抛错白屏。
"""

from __future__ import annotations

import math

from flask import Blueprint, jsonify, request

import database

invoice_bp = Blueprint("invoice_api_v01640", __name__)


def _validate_invoice_payload(data, creating):
    """发票新增/编辑的公共校验。creating=True 时金额/开票日期必填。

    与定存同一口径必须用 math.isfinite() 拦 inf/nan：`"1e400"` → inf、`"nan"` → nan，
    inf > 0 为真能绕过下面的 >0 判断，一路写进 invoices.amount，最后 jsonify 输出
    Infinity / NaN —— 前端 JSON.parse 直接抛错，整个发票台账白屏。
    """
    try:
        if data.get("amount") is not None:
            amount = float(data.get("amount"))
            if not math.isfinite(amount):
                return "发票金额必须为有限数值"
            if amount <= 0:
                return "发票金额必须大于 0"
    except (TypeError, ValueError):
        return "发票金额格式不正确"
    if creating:
        if data.get("amount") is None:
            return "请填写发票金额"
        if not str(data.get("invoice_date") or "").strip():
            return "请填写开票日期"
    elif data.get("invoice_date") is not None:
        if not str(data.get("invoice_date") or "").strip():
            return "请填写开票日期"
    return None


@invoice_bp.route("/api/invoices", methods=["GET"])
def list_invoices_api():
    """发票列表；?status=active|archived 可选筛选。"""
    status = (request.args.get("status") or "").strip()
    if status and status not in database.INVOICE_STATUSES:
        return jsonify(error="status 只能是 active / archived"), 400
    invoices = database.list_invoices(status=status or None)
    return jsonify(count=len(invoices), invoices=invoices)


@invoice_bp.route("/api/invoices", methods=["POST"])
def create_invoice_api():
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400
    error = _validate_invoice_payload(data, creating=True)
    if error:
        return jsonify(error=error), 400
    invoice = database.create_invoice(data)
    return jsonify(invoice), 201


@invoice_bp.route("/api/invoices/<int:invoice_id>", methods=["PUT"])
def update_invoice_api(invoice_id):
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400
    error = _validate_invoice_payload(data, creating=False)
    if error:
        return jsonify(error=error), 400
    invoice = database.update_invoice(invoice_id, data)
    if invoice is None:
        return jsonify(error="发票记录不存在"), 404
    return jsonify(invoice)


@invoice_bp.route("/api/invoices/<int:invoice_id>", methods=["DELETE"])
def delete_invoice_api(invoice_id):
    if not database.delete_invoice(invoice_id):
        return jsonify(error="发票记录不存在"), 404
    return jsonify(ok=True)
