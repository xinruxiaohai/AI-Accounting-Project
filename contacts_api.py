"""v0.16.45 · 通讯录（Contact）蓝图

从 app.py 抽出的第五组独立业务路由，行为与抽出前逐行一致：

    GET    /api/contacts                      全部联系人（带各自借贷条数）
    POST   /api/contacts                      新增（重名 409）
    PUT    /api/contacts/<int:contact_id>     编辑（只改传进来的字段）
    DELETE /api/contacts/<int:contact_id>     删除（有关联借贷/报销时 409）

边界约定
--------
1. 鉴权、访问密码与多用户隔离沿用 app.py 的 before_request（读取 g.current_user），
   本蓝图不新增也不放宽任何守卫。
2. 数据读写全部走 database 的高层 API（list_contacts / create_contact /
   update_contact / delete_contact），不直接写 SQL。
"""

from __future__ import annotations

from flask import Blueprint, jsonify, request

import database

contacts_bp = Blueprint("contacts_api_v01645", __name__)


@contacts_bp.route("/api/contacts", methods=["GET"])
def list_contacts_api():
    """全部联系人，带各自的借贷条数。"""
    contacts = database.list_contacts()
    return jsonify(count=len(contacts), contacts=contacts)


@contacts_bp.route("/api/contacts", methods=["POST"])
def create_contact_api():
    """body: {"name": "张三", "identity": "室友", "phone": "138...", "wechat": "zs"}"""
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400
    # 与 PUT 同一口径：四个字段传了就必须是字符串，否则 database 里 .strip() 会抛 500
    for key in ("name", "identity", "phone", "wechat"):
        if key in data and not isinstance(data[key], str):
            return jsonify(error="%s 必须是字符串" % key), 400

    contact, error = database.create_contact(
        data.get("name"),
        data.get("identity", ""),
        data.get("phone", ""),
        data.get("wechat", ""),
    )
    if error is not None:
        status = 409 if "已存在" in error else 400
        return jsonify(error=error), status
    return jsonify(contact), 201


@contacts_bp.route("/api/contacts/<int:contact_id>", methods=["PUT"])
def update_contact_api(contact_id):
    """只改传进来的字段；一个都没传算 400。"""
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400

    for key in ("name", "identity", "phone", "wechat"):
        if key in data and not isinstance(data[key], str):
            return jsonify(error="%s 必须是字符串" % key), 400

    contact, error = database.update_contact(
        contact_id,
        name=data.get("name"),
        identity=data.get("identity"),
        phone=data.get("phone"),
        wechat=data.get("wechat"),
    )
    if error is not None:
        status = 404 if error == "联系人不存在" else (409 if "已存在" in error else 400)
        return jsonify(error=error), status
    return jsonify(contact)


@contacts_bp.route("/api/contacts/<int:contact_id>", methods=["DELETE"])
def delete_contact_api(contact_id):
    """删联系人；有关联借贷或报销时返回 409，让用户先处理。"""
    deleted, error = database.delete_contact(contact_id)
    if error is not None:
        status = 404 if error == "联系人不存在" else 409
        return jsonify(error=error), status
    return jsonify(ok=True)
