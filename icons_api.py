"""v0.16.44 · 图标素材库蓝图

从 app.py 抽出的第四组独立业务路由，行为与抽出前逐行一致：

    GET    /api/icons                图标列表（系统内置 + 自己上传；?all=1 仅管理员看全站）
    POST   /api/icons                上传图标（body {name, image: dataURL}）
    DELETE /api/icons/<int:icon_id>  删除自己上传的图标（系统图标删不掉）
    GET    /api/user-icons           当前用户的分类/账户图标覆盖
    PUT    /api/user-icons           把分类/账户换成指定图标 {kind, name, icon_id}
    DELETE /api/user-icons           恢复系统默认图标 ?kind=category&name=餐饮

边界约定
--------
1. 鉴权、访问密码与多用户隔离沿用 app.py 的 before_request（读取 g.current_user），
   本蓝图不新增也不放宽任何守卫。
2. 数据读写全部走 database 的高层 API（list_icons / add_icon / delete_icon /
   list_user_icons / set_user_icon / clear_user_icon），不直接写 SQL。
3. 图标图片的解码与落盘走 ai_media（与 AI 截图记账同一套校验口径），另加
   「单图标 ≤2MB 字符串、至少 16×16」两条图标专属校验。
"""

from __future__ import annotations

from flask import Blueprint, g, jsonify, request

import database
from ai_media import _decode_ai_image, _save_ai_image_to_disk

icons_bp = Blueprint("icons_api_v01644", __name__)


@icons_bp.route("/api/icons", methods=["GET"])
def list_icons_api():
    """图标列表：系统内置 + 自己上传；?all=1 仅管理员可看全站上传。"""
    include_others = request.args.get("all") in ("1", "true", "yes")
    if include_others and (g.current_user.get("id") != database.ADMIN_USER_ID):
        return jsonify(error="只有管理员可以查看全部图标"), 403
    items = database.list_icons(include_others=include_others)
    return jsonify(items=items, total=len(items))


@icons_bp.route("/api/icons", methods=["POST"])
def create_icon_api():
    """上传图标：body {name, image: dataURL}；管理员可传系统内置图标（is_system=1）。"""
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400
    image = data.get("image")
    if not isinstance(image, str) or not image.strip():
        return jsonify(error="没有收到图标文件"), 400
    if len(image) > 2 * 1024 * 1024:
        return jsonify(error="图标太大，请压到 1MB 以内"), 413
    raw, mime, error = _decode_ai_image(image, data.get("mime"))
    if error is not None:
        return jsonify(error=error), 400
    if mime not in ("image/png", "image/jpeg", "image/webp", "image/gif", "image/svg+xml"):
        return jsonify(error="图标只支持 png / jpg / webp / gif / svg"), 400
    # 防止 1×1 占位图等无效小图进入图标库（曾导致图标预览始终显示默认文件夹）
    try:
        from PIL import Image as _PILImage
        import io as _io
        with _PILImage.open(_io.BytesIO(raw)) as _probe:
            _w, _h = _probe.size
        if _w < 16 or _h < 16:
            return jsonify(error="图标图片太小（至少 16×16），请上传更清晰的图标"), 400
    except Exception:
        pass
    path, error = _save_ai_image_to_disk(raw, mime)
    if error is not None:
        return jsonify(error=error), 400
    is_system = bool(data.get("is_system")) and g.current_user.get("id") == database.ADMIN_USER_ID
    try:
        icon = database.add_icon(data.get("name") or "", path, is_system=is_system)
    except database.RecordError as exc:
        return jsonify(error=str(exc)), 400
    return jsonify(icon), 201


@icons_bp.route("/api/icons/<int:icon_id>", methods=["DELETE"])
def delete_icon_api(icon_id):
    """删自己上传的图标（系统图标删不掉）。"""
    deleted, error = database.delete_icon(icon_id)
    if error is not None:
        return jsonify(error=error), 400
    return jsonify(ok=True)


@icons_bp.route("/api/user-icons", methods=["GET"])
def list_user_icons_api():
    """当前用户的图标覆盖：{category: {名称: {...}}, account: {...}}。"""
    return jsonify(icons=database.list_user_icons())


@icons_bp.route("/api/user-icons", methods=["PUT"])
def set_user_icon_api():
    """把分类/账户换成指定图标：{kind, name, icon_id}。"""
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400
    kind = data.get("kind")
    name = (data.get("name") or "").strip()
    try:
        icon_id = int(data.get("icon_id"))
    except (TypeError, ValueError):
        return jsonify(error="icon_id 必须是整数"), 400
    if not name:
        return jsonify(error="name 不能为空"), 400
    try:
        ok = database.set_user_icon(kind, name, icon_id)
    except database.RecordError as exc:
        return jsonify(error=str(exc)), 400
    if not ok:
        return jsonify(error="图标不存在"), 404
    return jsonify(ok=True)


@icons_bp.route("/api/user-icons", methods=["DELETE"])
def clear_user_icon_api():
    """恢复系统默认图标：?kind=category&name=餐饮。"""
    kind = (request.args.get("kind") or "").strip()
    name = (request.args.get("name") or "").strip()
    if kind not in ("category", "account") or not name:
        return jsonify(error="kind 与 name 都必填"), 400
    database.clear_user_icon(kind, name)
    return jsonify(ok=True)
