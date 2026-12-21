"""v0.16.53 · 通知中心与临时滚动通知蓝图（原 app.py 6205–6626 行区块，12 条路由）

从 app.py 抽出的通知公告 + 滚动跑马灯路由，行为与抽出前逐行一致：

    通知中心（6）
    GET    /api/notifications                         已发布公告列表（?include=drafts 含草稿，需后台权限）
    POST   /api/notifications                         新增公告
    PUT    /api/notifications/<int:notify_id>         编辑公告
    DELETE /api/notifications/<int:notify_id>         删除公告
    POST   /api/notifications/draft                   AI 生成公告草稿
    PUT    /api/notifications/<int:notify_id>/publish 发布公告

    临时滚动通知（5）+ 通知配图上传（1）
    GET    /api/notices/active_temp                   当前生效的滚动通知（登录页也可看）
    GET    /api/admin/temp-notices                    后台滚动通知列表（含播放状态）
    POST   /api/admin/temp-notices                    新增滚动通知
    PUT    /api/admin/temp-notices/<int:notice_id>    编辑滚动通知
    DELETE /api/admin/temp-notices/<int:notice_id>    删除滚动通知
    POST   /api/upload                                后台通知封面图上传（multipart file）

边界约定
--------
1. 鉴权沿用 app.py 的 before_request（JWT → g.current_user）；访问密码规则
   （/api/notifications 写操作与 include=drafts 需访问令牌）仍由 app.py 的
   _access_guard 统一处理；后台接口叠加 _require_rbac_admin（来自 admin_guard.py），
   口径与抽出前完全一致，不新增也不放宽。
2. 数据读写走 database 高层 API；公告草稿生成走 ai_service.generate_notification；
   通知正文经 _sanitize_notice_content 收敛为纯文本（剥掉全部 HTML 标签）。
3. 通知配图 / 头像上传辅助函数统一在 ai_media.py（_save_upload_image /
   _save_avatar_image / _delete_avatar_file），app.py 与各蓝图共用同一份实现。
4. 本模块不反向 import app.py，避免循环导入。
"""

from __future__ import annotations

import datetime
import re

from flask import Blueprint, jsonify, request

import ai_service
import database
from admin_guard import _require_rbac_admin, detect_version
from ai_media import _save_upload_image

notify_bp = Blueprint("notify_api_v01653", __name__)


# ---------------- 通知中心（v0.06.2） ----------------

# v0.14.0-TST 安全加固（S4）：通知正文统一收敛为纯文本。
# 后端只保留换行语义、剥掉全部 HTML 标签；前端一律 textContent 渲染，
# 从根上阻断「任意登录用户写通知 → 游客打开首页执行脚本」的存储型 XSS。
_NOTICE_BR_RE = re.compile(r"<\s*br\s*/?\s*>", re.I)
_NOTICE_BLOCK_END_RE = re.compile(r"</\s*(?:div|p|li|tr|h[1-6])\s*>", re.I)
_NOTICE_BLOCK_START_RE = re.compile(r"<\s*(?:div|p|li|tr|h[1-6])\b[^>]*>", re.I)
_NOTICE_ANY_TAG_RE = re.compile(r"<[^>]*>")
_NOTICE_MULTI_NL_RE = re.compile(r"\n{3,}")
# 危险元素连同内部文本一起丢弃，避免「标签被剥掉、载荷文字还在」
_NOTICE_DANGEROUS_BLOCK_RE = re.compile(
    r"<\s*(script|style|iframe|object|embed|template|svg|math)\b[^>]*>.*?<\s*/\s*\1\s*>",
    re.I | re.S,
)
_NOTICE_DANGEROUS_OPEN_RE = re.compile(
    r"<\s*(script|style|iframe|object|embed|template|svg|math)\b[^>]*>", re.I
)


def _sanitize_notice_content(raw):
    """把通知正文净化为纯文本：块级标签 / <br> 转换行，其余标签全部剥离。"""
    if not isinstance(raw, str):
        return ""
    text = raw.replace("\r\n", "\n").replace("\r", "\n")
    text = _NOTICE_DANGEROUS_BLOCK_RE.sub("", text)
    text = _NOTICE_DANGEROUS_OPEN_RE.sub("", text)
    text = _NOTICE_BR_RE.sub("\n", text)
    text = _NOTICE_BLOCK_END_RE.sub("\n", text)
    text = _NOTICE_BLOCK_START_RE.sub("", text)
    text = _NOTICE_ANY_TAG_RE.sub("", text)
    # 只还原最常见排版实体，绝不做完整 unescape：否则 &lt;script&gt; 会重新
    # 变回 <script> 字样。前端一律 textContent 渲染，本就不需要反转义。
    text = text.replace("&nbsp;", " ").replace("&amp;", "&")
    text = _NOTICE_MULTI_NL_RE.sub("\n\n", text)
    return text.strip()


@notify_bp.route("/api/notifications", methods=["GET"])
def list_notifications():
    """通知列表。

    默认只回 status=published，前台信封面板按时间倒序展示；
    后台传 ?include=drafts 才拿到全部（含待审核草稿）。
    """
    include = (request.args.get("include") or "").strip()
    if include in ("drafts", "all"):
        denied = _require_rbac_admin()
        if denied is not None:
            return denied
        return jsonify(notifications=database.list_notifications())
    # v0.11.7：前台严格按生效时间过滤，visible_at 没到今天的通知绝对不可见
    return jsonify(
        notifications=database.list_notifications(status="published", visible_only=True),
    )


@notify_bp.route("/api/notifications", methods=["POST"])
def create_notification():
    """后台手动写一条通知（v0.11.3：一律进「待审核草稿」，必须人工点发布才对外）。"""
    denied = _require_rbac_admin()
    if denied is not None:
        return denied
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400

    title = data.get("title")
    if not isinstance(title, str) or not title.strip():
        return jsonify(error="title 必须是非空字符串"), 400
    if len(title.strip()) > 80:
        return jsonify(error="title 最多 80 个字符"), 400

    content = data.get("content", "")
    if content is None:
        content = ""
    if not isinstance(content, str):
        return jsonify(error="content 必须是字符串"), 400
    if len(content) > 20000:
        return jsonify(error="content 太长了，最多 20000 个字符"), 400
    content = _sanitize_notice_content(content)

    image_url = data.get("image_url", "")
    if image_url is None:
        image_url = ""
    if not isinstance(image_url, str):
        return jsonify(error="image_url 必须是字符串"), 400
    # 只收站内相对路径或 http(s) 链接，防止塞进 javascript: 之类的伪协议
    if image_url and not (
        image_url.startswith("/static/")
        or image_url.startswith("http://")
        or image_url.startswith("https://")
    ):
        return jsonify(error="image_url 只能是 /static/ 下的路径或 http(s) 链接"), 400

    publish_date = data.get("publish_date")
    if publish_date is not None and not isinstance(publish_date, str):
        return jsonify(error="publish_date 必须是字符串"), 400
    visible_at = data.get("visible_at")
    if visible_at is not None and not isinstance(visible_at, str):
        return jsonify(error="visible_at 必须是字符串"), 400
    # v0.11.7：发布时间留空时用定时发布时间兜底；生效时间永远单独存 visible_at
    publish_date = (publish_date or "").strip() or None
    visible_at = (visible_at or "").strip() or None
    if publish_date is None and visible_at is not None:
        publish_date = visible_at

    try:
        notification = database.create_notification(
            title, content, image_url, publish_date, status="draft", visible_at=visible_at
        )
    except database.RecordError as exc:
        return jsonify(error=str(exc)), 400
    return jsonify(notification), 201


@notify_bp.route("/api/notifications/<int:notify_id>", methods=["PUT"])
def update_notification(notify_id):
    """开发者修改已发布的通知：只改 body 里出现的字段，没传的保持原样。"""
    denied = _require_rbac_admin()
    if denied is not None:
        return denied
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400

    title = data.get("title")
    if title is not None:
        if not isinstance(title, str) or not title.strip():
            return jsonify(error="title 必须是非空字符串"), 400
        if len(title.strip()) > 80:
            return jsonify(error="title 最多 80 个字符"), 400

    content = data.get("content")
    if content is not None:
        if not isinstance(content, str):
            return jsonify(error="content 必须是字符串"), 400
        if len(content) > 20000:
            return jsonify(error="content 太长了，最多 20000 个字符"), 400
        content = _sanitize_notice_content(content)

    image_url = data.get("image_url")
    if image_url is not None:
        if not isinstance(image_url, str):
            return jsonify(error="image_url 必须是字符串"), 400
        if image_url and not (
            image_url.startswith("/static/")
            or image_url.startswith("http://")
            or image_url.startswith("https://")
        ):
            return jsonify(error="image_url 只能是 /static/ 下的路径或 http(s) 链接"), 400

    publish_date = data.get("publish_date")
    if publish_date is not None and not isinstance(publish_date, str):
        return jsonify(error="publish_date 必须是字符串"), 400
    visible_at = data.get("visible_at")
    if visible_at is not None and not isinstance(visible_at, str):
        return jsonify(error="visible_at 必须是字符串"), 400
    publish_date = (publish_date or "").strip() or None if publish_date is not None else None
    visible_at = (visible_at or "").strip() or None if visible_at is not None else None
    # 展示时间留空、但给了定时发布时间：用定时发布时间兜底
    if publish_date is None and visible_at is not None:
        publish_date = visible_at

    try:
        notification = database.update_notification(
            notify_id,
            title=title,
            content=content,
            image_url=image_url,
            publish_date=publish_date,
            visible_at=visible_at,
        )
    except database.RecordError as exc:
        return jsonify(error=str(exc)), 400
    if notification is None:
        return jsonify(error="通知不存在"), 404
    return jsonify(notification)


@notify_bp.route("/api/notifications/<int:notify_id>", methods=["DELETE"])
def delete_notification(notify_id):
    """删通知。找不到就是 404，前端 Toast 直接显示。"""
    denied = _require_rbac_admin()
    if denied is not None:
        return denied
    if not database.delete_notification(notify_id):
        return jsonify(error="通知不存在"), 404
    return jsonify(deleted=notify_id)


@notify_bp.route("/api/notifications/draft", methods=["POST"])
def draft_notification():
    """AI 全自动起草当前版本更新公告（v0.11.3）。

    前端不再传主题：后端自己读当前版本号 + docs/dev-log.md 里该版本的真实日志，
    生成标题以「版本号 版本更新：」开头的草稿，状态 draft 等人工审核。
    """
    denied = _require_rbac_admin()
    if denied is not None:
        return denied
    data = request.get_json(silent=True)
    if data is None:
        data = {}
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400

    version = detect_version()
    hint = data.get("topic")
    if hint is not None and not isinstance(hint, str):
        return jsonify(error="topic 必须是字符串"), 400

    try:
        draft = ai_service.generate_notification(
            version=version, hint=(hint or "").strip()
        )
    except ai_service.AIServiceError as exc:
        return jsonify(error=str(exc)), 502

    try:
        notification = database.create_notification(
            draft["title"], _sanitize_notice_content(draft.get("content", "")), "", None, status="draft"
        )
    except database.RecordError as exc:
        return jsonify(error=str(exc)), 400
    return jsonify(draft=notification, version=version), 201


@notify_bp.route("/api/notifications/<int:notify_id>/publish", methods=["PUT"])
def publish_notification(notify_id):
    """一键发布草稿：status 改 published，发布时间刷新为现在。"""
    denied = _require_rbac_admin()
    if denied is not None:
        return denied
    # 安全兜底：历史草稿可能含旧版写入的 HTML，发布前再净化一次
    for existing in database.list_notifications():
        if int(existing.get("id") or 0) == notify_id:
            cleaned = _sanitize_notice_content(existing.get("content") or "")
            if cleaned != (existing.get("content") or ""):
                database.update_notification(notify_id, content=cleaned)
            break
    notification = database.publish_notification(notify_id)
    if notification is None:
        return jsonify(error="通知不存在"), 404
    return jsonify(notification)


# ---------------- v0.15：临时滚动通知（全局跑马灯） ----------------
#
# 与上面 notifications 的分工：
#   notifications = 点开看的公告（草稿/发布/封面/详情），后台第一排；
#   temp_notices  = 页面顶部一直滚的一句话（时间窗 + 开关），后台第二排面板。
#
# 前台每页加载都会请求 active_temp，**登录页也要能看**，所以这个接口在
# AUTH_PUBLIC_PATHS 里；它的前缀是 /api/notices 而不是 /api/notifications，
# 因此不会被站点访问密码挡住（_needs_access 只认 /api/notifications 前缀）。


def _temp_notice_server_time():
    return datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")


@notify_bp.route("/api/notices/active_temp", methods=["GET"])
def api_active_temp_notices():
    """当前生效的滚动通知。没有生效条目时 notices=[]，前端隐藏跑马灯。"""
    notices = database.list_active_temp_notices()
    return jsonify(
        notices=[
            {
                "id": notice["id"],
                "content": notice["content"],
                "start_time": notice["start_time"],
                "end_time": notice["end_time"],
            }
            for notice in notices
        ],
        count=len(notices),
        server_time=_temp_notice_server_time(),
        version=detect_version(),
    )


@notify_bp.route("/api/admin/temp-notices", methods=["GET"])
def admin_list_temp_notices():
    """后台临时通知列表：全量 + 每条的播放状态（playing/upcoming/expired/paused）。"""
    denied = _require_rbac_admin()
    if denied is not None:
        return denied
    notices = database.list_temp_notices()
    return jsonify(
        notices=notices,
        count=len(notices),
        server_time=_temp_notice_server_time(),
        default_content=database.TEMP_NOTICE_DEFAULT_CONTENT,
    )


@notify_bp.route("/api/admin/temp-notices", methods=["POST"])
def admin_create_temp_notice():
    """新增一条滚动通知。content / start_time / end_time 必填，is_active 默认启用。"""
    denied = _require_rbac_admin()
    if denied is not None:
        return denied
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400
    try:
        notice = database.create_temp_notice(
            data.get("content"),
            data.get("start_time"),
            data.get("end_time"),
            data.get("is_active", 1),
        )
    except database.RecordError as exc:
        return jsonify(error=str(exc)), 400
    return jsonify(notice=notice), 201


@notify_bp.route("/api/admin/temp-notices/<int:notice_id>", methods=["PUT"])
def admin_update_temp_notice(notice_id):
    """编辑滚动通知：只改 body 里出现的字段，没传的保持原样。"""
    denied = _require_rbac_admin()
    if denied is not None:
        return denied
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400
    try:
        notice = database.update_temp_notice(
            notice_id,
            content=data.get("content") if "content" in data else None,
            start_time=data.get("start_time") if "start_time" in data else None,
            end_time=data.get("end_time") if "end_time" in data else None,
            is_active=data.get("is_active") if "is_active" in data else None,
        )
    except database.RecordError as exc:
        return jsonify(error=str(exc)), 400
    if notice is None:
        return jsonify(error="滚动通知不存在"), 404
    return jsonify(notice=notice)


@notify_bp.route("/api/admin/temp-notices/<int:notice_id>", methods=["DELETE"])
def admin_delete_temp_notice(notice_id):
    denied = _require_rbac_admin()
    if denied is not None:
        return denied
    if not database.delete_temp_notice(notice_id):
        return jsonify(error="滚动通知不存在"), 404
    return jsonify(ok=True, id=notice_id)


# v0.16.53 _save_upload_image / _save_avatar_image / _delete_avatar_file
# 已迁至 ai_media.py，见顶部 import。


@notify_bp.route("/api/upload", methods=["POST"])
def upload_image():
    """接收 multipart 表单里的 file 字段，存进 static/uploads，返回可直接访问的 URL。"""
    url, error = _save_upload_image(request.files.get("file"))
    if error:
        return jsonify(error=error), 400
    return jsonify(url=url, filename=url.rsplit("/", 1)[-1]), 201


