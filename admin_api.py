"""v0.16.52 · 后台管理蓝图（原 app.py 6807–7680 行区块，35 条路由）

从 app.py 抽出的后台管理簇，行为与抽出前逐行一致：

    提示文案库 Tips（5）
    GET    /api/tips                                     前台 toast 文案（仅启用中）
    GET    /api/admin/tips                               后台全量文案列表
    POST   /api/admin/tips                               新增文案
    PUT    /api/admin/tips/<int:tip_id>                  编辑文案
    DELETE /api/admin/tips/<int:tip_id>                  删除文案

    帮助与反馈（4）
    GET    /api/help                                     登录用户读取帮助内容
    GET    /api/admin/help                               后台读取帮助原文
    PUT    /api/admin/help                               后台保存帮助内容
    POST   /api/user-feedback                            用户提交反馈（可带截图）

    RBAC 管理员（4）
    GET    /api/admin/check-identity                     校验当前 JWT 是否管理员
    POST   /api/admin/admins/add                         设为管理员（需操作者登录密码）
    POST   /api/admin/admins/remove                      移除管理员（需操作者登录密码）
    GET    /api/admin/feedback                           后台反馈列表

    工单详情 / 对话流 / 状态联动（5）
    GET    /api/admin/feedback/<int:feedback_id>/detail  工单详情
    POST   /api/admin/feedback/<int:feedback_id>/reply   回复工单（发邮件通知）
    POST   /api/user-feedback/<int:feedback_id>/supplement 用户补充说明
    GET    /api/admin/issue-logs                         问题日志列表
    POST   /api/admin/issue-logs                         新建问题日志

    快捷语录（3）
    GET    /api/admin/quick-replies                      话术库列表
    POST   /api/admin/quick-replies                      新增话术
    DELETE /api/admin/quick-replies/<int:rid>            删除话术

    工单系统（3 条路由）
    PUT    /api/admin/feedback/<int:feedback_id>/reply   管理员回复（走 SQLAlchemy ORM）
    GET    /api/feedback/my                              我提交的工单
    GET    /api/user-feedback                            我提交的工单（兼容别名）

    前端契约兼容别名（11）
    GET    /api/access/check-identity                    前端后台门禁探测（恒 200）
    GET    /api/admin/admins                             管理员列表
    POST   /api/admin/admins                             新增管理员（兼容 uid/邮箱/target）
    DELETE /api/admin/admins/<int:uid>                   移除管理员
    PUT    /api/admin/feedback/<int:feedback_id>/read    标记已读
    PUT    /api/admin/feedback/<int:feedback_id>/status  改处理状态
    GET    /api/admin/problem-logs                       问题日志列表
    POST   /api/admin/problem-logs                       新建问题日志
    PUT    /api/admin/problem-logs/<int:log_id>          切换问题日志状态
    GET    /api/feedback/<int:feedback_id>/messages      工单消息列表
    POST   /api/feedback/<int:feedback_id>/messages      发送工单消息

边界约定
--------
1. 鉴权沿用 app.py 的 before_request（JWT → g.current_user）与路由上的
   @login_required；后台写接口叠加 _require_rbac_admin / _require_admin_access
   守卫（来自 admin_guard.py），口径与抽出前完全一致，不新增也不放宽。
2. 数据读写走 database 高层 API；工单回复走 sqlalchemy_db（未装 SQLAlchemy 时
   自动回落原生 SQL）；反馈截图复用 ai_media 的解码/压缩/落盘/删除函数。
3. 工单回复通知邮件调用 mail_helpers._send_feedback_reply_email（失败不影响主流程）。
4. 本模块不反向 import app.py，避免循环导入。
"""

from __future__ import annotations

from flask import Blueprint, g, jsonify, request

import database
import sqlalchemy_db
from admin_guard import (
    _admin_uid,
    _parse_int_arg,
    _require_admin_access,
    _require_rbac_admin,
)
from ai_media import (
    _decode_ai_image,
    _remove_saved_image,
    _save_ai_image_to_disk,
)
from auth_guard import login_required
from mail_helpers import _send_feedback_reply_email
from security import verify_password as check_password_hash

admin_bp = Blueprint("admin_api_v01652", __name__)


# ---------------- v0.14.0：提示文案库（Tips） ----------------
# 前端的 toast() 用 /api/tips 取「启用中的颜文字文案」，接口不可用时前端自动回退内置池；
# 后台「提示文案管理」用 /api/admin/tips 增删改查，守卫口径跟 /api/admin/users 一致。


# v0.16.52 _require_admin_access 已迁至 admin_guard.py，见顶部 import。


@admin_bp.route("/api/tips", methods=["GET"])
def api_tips():
    """前端 toast() 专用：只回 is_active=1 的文案，按类型分组。

    返回结构 {"tips": {"success": [...], "error": [...], "info": [...], "warn": [...]}}，
    某类型空列表时前端回退内置保底池，所以这里不需要 404 / 兜底文案。
    """
    return jsonify(tips=database.active_tips_by_type())


@admin_bp.route("/api/admin/tips", methods=["GET"])
def admin_list_tips():
    """后台提示文案管理：全量列表（含停用的），按 type + id 排序。"""
    denied = _require_rbac_admin()
    if denied is not None:
        return denied
    denied = _require_admin_access()
    if denied is not None:
        return denied
    return jsonify(tips=database.list_system_tips())


@admin_bp.route("/api/admin/tips", methods=["POST"])
def admin_create_tip():
    """新增一条提示文案。字段：type（默认 success）、content（必填，≤80 字）、
    location（场景位置，可选，≤20 字）、is_active。"""
    denied = _require_rbac_admin()
    if denied is not None:
        return denied
    denied = _require_admin_access()
    if denied is not None:
        return denied
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400
    try:
        tip = database.create_system_tip(
            data.get("type", "success"),
            data.get("content"),
            data.get("is_active", 1),
            data.get("location", ""),
        )
    except database.RecordError as exc:
        return jsonify(error=str(exc)), 400
    return jsonify(tip=tip), 201


@admin_bp.route("/api/admin/tips/<int:tip_id>", methods=["PUT"])
def admin_update_tip(tip_id):
    """修改提示文案：只改 body 里出现的字段，没传的保持原样。"""
    denied = _require_rbac_admin()
    if denied is not None:
        return denied
    denied = _require_admin_access()
    if denied is not None:
        return denied
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400
    try:
        tip = database.update_system_tip(
            tip_id,
            tip_type=data.get("type") if "type" in data else None,
            content=data.get("content") if "content" in data else None,
            is_active=data.get("is_active") if "is_active" in data else None,
            # location 传了才改；没传（None）表示保持原场景位置不动
            location=data.get("location") if "location" in data else None,
        )
    except database.RecordError as exc:
        return jsonify(error=str(exc)), 400
    if tip is None:
        return jsonify(error="提示文案不存在"), 404
    return jsonify(tip=tip)


@admin_bp.route("/api/admin/tips/<int:tip_id>", methods=["DELETE"])
def admin_delete_tip(tip_id):
    """删除提示文案。"""
    denied = _require_rbac_admin()
    if denied is not None:
        return denied
    denied = _require_admin_access()
    if denied is not None:
        return denied
    if not database.delete_system_tip(tip_id):
        return jsonify(error="提示文案不存在"), 404
    return jsonify(ok=True, id=tip_id)


# ---------------- v0.14.0：帮助与反馈 ----------------
# 用户在设置弹窗「帮助与反馈」里读 FAQ / 快捷键 / 联系方式，并提交问题反馈；
# 后台在「提示文案管理」里编辑帮助内容、在「用户反馈」Tab 里看全部反馈。
# 帮助内容存在 app_settings（见 database.get_help_raw / update_help_content）。

# 反馈截图上限：前端已经压到 2MB 以内，服务端再兜一层，超了直接 413
FEEDBACK_MAX_IMAGE_BYTES = 2 * 1024 * 1024


@admin_bp.route("/api/help", methods=["GET"])
def api_help():
    """设置弹窗「帮助与反馈」：登录用户读取结构化帮助内容（无后台访问密码要求）。"""
    return jsonify(help=database.get_help_content())


@admin_bp.route("/api/admin/help", methods=["GET"])
def admin_get_help():
    """后台读取帮助内容原文（FAQ / 快捷键 / 联系方式 / 反馈占位文案）。"""
    denied = _require_rbac_admin()
    if denied is not None:
        return denied
    denied = _require_admin_access()
    if denied is not None:
        return denied
    return jsonify(help=database.get_help_raw())


@admin_bp.route("/api/admin/help", methods=["PUT"])
def admin_update_help():
    """后台保存帮助内容：只改 body 里出现的字段，返回保存后的原文。"""
    denied = _require_rbac_admin()
    if denied is not None:
        return denied
    denied = _require_admin_access()
    if denied is not None:
        return denied
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400
    try:
        help_content = database.update_help_content(
            faq=data.get("faq") if "faq" in data else None,
            shortcuts=data.get("shortcuts") if "shortcuts" in data else None,
            contact=data.get("contact") if "contact" in data else None,
            feedback_placeholder=(
                data.get("feedback_placeholder") if "feedback_placeholder" in data else None
            ),
        )
    except database.RecordError as exc:
        return jsonify(error=str(exc)), 400
    return jsonify(help=help_content)


@admin_bp.route("/api/user-feedback", methods=["POST"])
def submit_user_feedback():
    """用户提交问题反馈（设置弹窗「帮助与反馈」）。

    注意：路径用 /api/user-feedback，不占用 v0.10 的 AI 反馈 /api/feedback。
    body JSON：issue_description（必填）、occur_date（YYYY-MM-DD 或 ""）、
    image_path（dataURL / Base64，或已经落盘的 /static/uploads/... 路径；可空）、
    contact_type（""|qq|wechat|phone）、contact_info、email、nickname。
    截图非空时按截图记账同一套函数落盘；超过 2MB 返回 413。
    """
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400

    # 前端契约字段叫 image_path，同时兼容老写法的 image；空串 / None 都表示没截图
    image_value = data.get("image_path")
    if not isinstance(image_value, str) or not image_value.strip():
        image_value = data.get("image")
    image_value = image_value.strip() if isinstance(image_value, str) else ""

    image_path = ""
    if image_value.startswith("/static/uploads/"):
        # 已经落过盘（比如前端重试提交）：沿用原路径，不重复写文件
        image_path = image_value
    elif image_value:
        # Base64 相对原图膨胀约 4/3，先按编码长度粗筛，别把超大图读进内存再报错
        if len(image_value) > FEEDBACK_MAX_IMAGE_BYTES * 2:
            return jsonify(error="截图太大，请压到 2MB 以内"), 413
        mime = data.get("mime") if isinstance(data.get("mime"), str) else None
        raw, mime, error_message = _decode_ai_image(image_value, mime)
        if error_message is not None:
            return jsonify(error=error_message), 400
        if len(raw) > FEEDBACK_MAX_IMAGE_BYTES:
            return jsonify(error="截图太大，请压到 2MB 以内"), 413
        image_path, error_message = _save_ai_image_to_disk(raw, mime)
        if error_message is not None:
            return jsonify(error=error_message), 400

    try:
        feedback = database.create_user_feedback(
            data.get("issue_description"),
            occur_date=data.get("occur_date") or "",
            image_path=image_path,
            contact_type=data.get("contact_type") or "",
            contact_info=data.get("contact_info") or "",
            email=data.get("email") or "",
            nickname=data.get("nickname") or "",
            # v0.14.2 抄送开关：0 关闭 / 1 开启，非法值由数据层回落 0
            cc_email=data.get("cc_email", 0),
        )
    except database.RecordError as exc:
        # 校验失败（含 10 秒防刷）时把刚落盘的截图删掉，别留下孤儿文件
        if image_path:
            _remove_saved_image(image_path)
        return jsonify(error=str(exc)), 400
    return jsonify(feedback=feedback), 201


# ---------------- v0.14.2 RBAC：管理员身份与增删 ----------------

# v0.16.52 ADMIN_DENY_MESSAGE / _require_rbac_admin / _admin_uid / _parse_int_arg
# 已迁至 admin_guard.py，见顶部 import。


@admin_bp.route("/api/admin/check-identity", methods=["GET"])
def admin_check_identity():
    """校验当前 JWT 是否管理员。非管理员 / 未登录一律 403 + 指定提示语。

    已加入 AUTH_PUBLIC_PATHS，让 before_request 不先回 401，
    由本路由统一给出约定的 403 文案。
    """
    denied = _require_rbac_admin()
    if denied is not None:
        return denied
    user = g.current_user
    return jsonify(
        is_admin=True,
        uid=int(user["id"]),
        email=user.get("email") or "",
        nickname=user.get("nickname") or "",
    )


def _verify_operator_password(data):
    """增删管理员的二次验证：必须是操作者本人的登录密码（不接收访问密码）。"""
    password = data.get("password")
    if not isinstance(password, str) or not password:
        return jsonify(error="请输入验证密码"), 400
    email = (g.current_user or {}).get("email") or ""
    user = database.get_user_by_email(email)
    if user is None or not check_password_hash(
        user.get("password_hash") or "", password
    ):
        return jsonify(error="验证密码不正确"), 403
    return None


def _target_uid(data):
    value = data.get("uid", data.get("target_uid"))
    try:
        return int(value)
    except (TypeError, ValueError):
        pass
    # 允许传邮箱：解析成对应 uid（让前端「输入 UID 或邮箱」都能用）
    text = str(value or "").strip().lower()
    if text:
        user = database.get_user_by_email(text)
        if user:
            return int(user["id"])
    return None


@admin_bp.route("/api/admin/admins/add", methods=["POST"])
def admin_add_admin():
    """把目标 uid 设为管理员。body: {"uid": 3, "password": "操作者登录密码"}"""
    denied = _require_rbac_admin()
    if denied is not None:
        return denied
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400
    denied = _verify_operator_password(data)
    if denied is not None:
        return denied
    uid = _target_uid(data)
    if uid is None:
        return jsonify(error="uid 必须是整数"), 400
    if not database.set_admin(uid, 1):
        return jsonify(error="目标用户不存在"), 404
    return jsonify(ok=True, uid=uid, is_admin=1, admins=database.list_admins())


@admin_bp.route("/api/admin/admins/remove", methods=["POST"])
def admin_remove_admin():
    """移除目标 uid 的管理员权限。防呆红线：uid=1 永远不可移除。"""
    denied = _require_rbac_admin()
    if denied is not None:
        return denied
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400
    denied = _verify_operator_password(data)
    if denied is not None:
        return denied
    uid = _target_uid(data)
    if uid is None:
        return jsonify(error="uid 必须是整数"), 400
    if uid == database.ADMIN_USER_ID:
        return jsonify(error="不能移除 1 号超级管理员的权限", code="protected_admin"), 403
    if not database.set_admin(uid, 0):
        return jsonify(error="目标用户不存在"), 404
    return jsonify(ok=True, uid=uid, is_admin=0, admins=database.list_admins())


@admin_bp.route("/api/admin/feedback", methods=["GET"])
def admin_list_user_feedback():
    """后台工单列表：read_status / process_status / keyword 过滤 + 动态 reply_status。"""
    denied = _require_rbac_admin()
    if denied is not None:
        return denied
    read_status, err = _parse_int_arg(
        "read_status", database.FEEDBACK_READ_STATUSES
    )
    if err is not None:
        return err
    process_status, err = _parse_int_arg(
        "process_status", database.FEEDBACK_PROCESS_STATUSES
    )
    if err is not None:
        return err
    keyword = (request.args.get("keyword") or "").strip()
    return jsonify(
        feedback=database.list_user_feedback(
            read_status=read_status,
            process_status=process_status,
            keyword=keyword or None,
        )
    )


# ---------------- v0.14.2 工单详情 / 对话流 / 状态联动 ----------------

def _clean_reply_content(data):
    """统一解析「文本 + 图片 URL」；返回 (content, image_url, 错误响应)。"""
    if not isinstance(data, dict):
        return None, None, (jsonify(error="请求体必须是 JSON 对象"), 400)
    content = data.get("content", data.get("reply"))
    if not isinstance(content, str) or not content.strip():
        return None, None, (jsonify(error="内容不能为空"), 400)
    content = content.strip()
    if len(content) > MAX_FEEDBACK_REPLY_LENGTH:
        return None, None, (
            jsonify(error="内容最多 %d 个字" % MAX_FEEDBACK_REPLY_LENGTH), 400
        )
    image_url = data.get("image_url", data.get("image_path", data.get("image", "")))
    if not isinstance(image_url, str):
        return None, None, (jsonify(error="image_url 必须是字符串"), 400)
    image_url = image_url.strip()
    if len(image_url) > 500:
        return None, None, (jsonify(error="图片地址过长"), 400)
    return content, image_url, None


@admin_bp.route("/api/admin/feedback/<int:feedback_id>/detail", methods=["GET"])
def admin_feedback_detail(feedback_id):
    """工单详情：主反馈 + 全部 feedback_replies；调用即把 read_status 置 1。"""
    denied = _require_rbac_admin()
    if denied is not None:
        return denied
    detail = database.get_feedback_detail(feedback_id)
    if detail is None:
        return jsonify(error="工单不存在"), 404
    # 状态联动：只要管理员看了详情，立刻标记已读
    database.mark_feedback_read(feedback_id)
    detail["read_status"] = 1
    return jsonify(
        feedback=detail,
        replies=database.list_feedback_replies(feedback_id),
    )


@admin_bp.route("/api/admin/feedback/<int:feedback_id>/reply", methods=["POST"])
def admin_reply_feedback_post(feedback_id):
    """管理员回复（文本 + 图片 URL），写入 feedback_replies 对话流。

    刻意不动 process_status：原值为 0 就仍是「待处理」，回复 != 已解决。
    同时把文本同步到 user_feedback.admin_reply 供已有前端「我的工单」显示，
    但不改 status（保持 pending → 前端显示待处理，与后端语义一致）。
    """
    denied = _require_rbac_admin()
    if denied is not None:
        return denied
    raw = request.get_json(silent=True)
    content, image_url, err = _clean_reply_content(raw)
    if err is not None:
        return err
    if database.get_feedback_detail(feedback_id) is None:
        return jsonify(error="工单不存在"), 404
    reply = database.add_feedback_reply(
        feedback_id, "admin", _admin_uid(), content, image_url
    )
    database.sync_admin_reply_to_legacy(feedback_id, content)
    # v0.14.2：可选邮件通知工单提交用户；失败不抛，避免拖垮回复主流程
    if raw.get("send_email") is True:
        ticket = database.get_feedback_detail(feedback_id) or {}
        to_email = (ticket.get("email") or "").strip()
        if to_email:
            ok, mail_err = _send_feedback_reply_email(
                to_email, feedback_id, content
            )
            if not ok:
                print(
                    "[v0.14.2] 工单 #%s 回复邮件发送失败：%s"
                    % (feedback_id, mail_err),
                    flush=True,
                )
    return jsonify(
        reply=reply, feedback=database.get_feedback_detail(feedback_id)
    ), 201


@admin_bp.route("/api/user-feedback/<int:feedback_id>/supplement", methods=["POST"])
def user_supplement_feedback(feedback_id):
    """用户追加反馈：写 user 对话 + 强制 read_status=0 / process_status=0。

    归属校验在前：只能给自己的工单追加，杜绝越权改别人的单状态。
    """
    user = g.get("current_user")
    if user is None:
        return jsonify(error="请先登录", code="auth_required"), 401
    try:
        uid = int(user["id"])
    except (TypeError, ValueError):
        return jsonify(error="请先登录", code="auth_required"), 401
    owner = database.get_feedback_owner(feedback_id)
    if owner is None:
        return jsonify(error="工单不存在"), 404
    if owner != uid:
        return jsonify(error="只能追加自己的工单", code="forbidden"), 403

    content, image_url, err = _clean_reply_content(request.get_json(silent=True))
    if err is not None:
        return err
    reply = database.add_feedback_reply(
        feedback_id, "user", uid, content, image_url
    )
    # 最高优先级联动：无论当前已读/已解决/已忽略，一律打回「未读 + 待处理」
    database.reset_feedback_on_supplement(feedback_id)
    return jsonify(
        reply=reply, feedback=database.get_feedback_detail(feedback_id)
    ), 201


@admin_bp.route("/api/admin/issue-logs", methods=["GET"])
def admin_list_issue_logs():
    """问题日志查询：?status=0|1 &feedback_id= &keyword= （内容 / UID）。"""
    denied = _require_rbac_admin()
    if denied is not None:
        return denied
    status, err = _parse_int_arg("status", database.ISSUE_LOG_STATUSES)
    if err is not None:
        return err
    feedback_id, err = _parse_int_arg("feedback_id")
    if err is not None:
        return err
    keyword = (request.args.get("keyword") or "").strip()
    return jsonify(
        logs=database.list_issue_logs(
            status=status,
            feedback_id=feedback_id,
            keyword=keyword or None,
        )
    )


@admin_bp.route("/api/admin/issue-logs", methods=["POST"])
def admin_create_issue_log():
    """新增问题日志。body: content(必填), feedback_id(可空), user_uid, status。"""
    denied = _require_rbac_admin()
    if denied is not None:
        return denied
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400
    # 前端传 result（"已解决"/"未解决"）或 status（0/1）；result 优先映射到 status
    raw_status = data.get("status")
    if raw_status is None and data.get("result") is not None:
        raw_status = 1 if str(data.get("result")) in ("已解决", "resolved") else 0
    try:
        log = database.create_issue_log(
            data.get("content"),
            feedback_id=data.get("feedback_id"),
            user_uid=data.get("user_uid", _admin_uid()),
            status=raw_status if raw_status is not None else 0,
        )
    except database.RecordError as exc:
        return jsonify(error=str(exc)), 400
    return jsonify(log=log), 201


# ---------------- v0.14.2 快捷语录（管理员话术库） ----------------

@admin_bp.route("/api/admin/quick-replies", methods=["GET"])
def admin_list_quick_replies():
    """列出全部快捷语录（管理员话术库）。"""
    denied = _require_rbac_admin()
    if denied is not None:
        return denied
    return jsonify(replies=database.list_quick_replies())


@admin_bp.route("/api/admin/quick-replies", methods=["POST"])
def admin_add_quick_reply():
    """新增一条快捷语录。body: {"content": "话术"}"""
    denied = _require_rbac_admin()
    if denied is not None:
        return denied
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400
    try:
        reply = database.add_quick_reply(data.get("content"))
    except database.RecordError as exc:
        return jsonify(error=str(exc)), 400
    return jsonify(ok=True, reply=reply), 201


@admin_bp.route("/api/admin/quick-replies/<int:rid>", methods=["DELETE"])
def admin_delete_quick_reply(rid):
    """删除一条快捷语录。"""
    denied = _require_rbac_admin()
    if denied is not None:
        return denied
    if not database.delete_quick_reply(rid):
        return jsonify(error="语录不存在"), 404
    return jsonify(ok=True, id=rid)


# ---------------- v0.14.1 工单系统（管理员回复 / 用户查自己的单） ----------------

FEEDBACK_REPLY_STATUSES = ("pending", "replied", "closed")
MAX_FEEDBACK_REPLY_LENGTH = 2000


# v0.14.2：旧的「访问密码 + 只看 uid=1」守卫已下线，全部 admin 工单接口
# 统一走 _require_rbac_admin（JWT + users.is_admin=1），权限模型不再有两套。


@admin_bp.route("/api/admin/feedback/<int:feedback_id>/reply", methods=["PUT"])
def admin_reply_feedback(feedback_id):
    """管理员回复工单：写 admin_reply，并把 status 置为 replied（可显式覆盖）。

    body: {"reply": "官方回复内容", "status": "replied"|"pending"|"closed"}

    v0.14.2：守卫已统一为 RBAC；保留路径与方法以兼容既有后台调用。
    """
    denied = _require_rbac_admin()
    if denied is not None:
        return denied

    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400
    reply = data.get("reply")
    if not isinstance(reply, str) or not reply.strip():
        return jsonify(error="回复内容不能为空"), 400
    reply = reply.strip()
    if len(reply) > MAX_FEEDBACK_REPLY_LENGTH:
        return jsonify(error="回复最多 %d 个字" % MAX_FEEDBACK_REPLY_LENGTH), 400
    status = data.get("status") or "replied"
    if not isinstance(status, str) or status.strip().lower() not in FEEDBACK_REPLY_STATUSES:
        return jsonify(error="status 只能是 pending / replied / closed"), 400
    status = status.strip().lower()

    # 走 SQLAlchemy ORM；未安装 SQLAlchemy 时 sqlalchemy_db 自动回落原生 SQL
    updated = sqlalchemy_db.reply_feedback(feedback_id, reply, status=status)
    if updated is None:
        return jsonify(error="工单不存在"), 404
    # v0.14.2：旧 PUT 接口也进对话流，保证后台列表的 reply_status 不漏算
    database.add_feedback_reply(feedback_id, "admin", _admin_uid(), reply, "")
    return jsonify(feedback=updated)


@admin_bp.route("/api/feedback/my", methods=["GET"])
@admin_bp.route("/api/user-feedback", methods=["GET"])
@login_required
def my_feedback():
    """用户查「自己的」反馈与官方回复，按提交时间倒序。

    /api/feedback/my 是 v0.14.1 指令指定的路径；/api/user-feedback 是兼容别名：
    并行开发的前端「我的工单」列表读的是后者、契约 { feedback: [...] }
    （issue_description / created_at / status / admin_reply），本接口正好一致。
    加个别名就能让前端直接读到官方回复，无需改任何前端文件。

    uid 直接取 JWT 解析出的 g.current_user，不读 contextvar，
    避免公开路径把 0 兜底成 1 号管理员导致越权看到别人的工单。
    """
    uid = int(g.current_user["id"])
    limit = request.args.get("limit", "200")
    try:
        limit = max(1, min(200, int(limit)))
    except (TypeError, ValueError):
        limit = 200
    return jsonify(feedback=sqlalchemy_db.list_my_feedback(uid, limit=limit))


# ---------------- v0.14.2 前端契约兼容别名 ----------------
# 并行交付的前端（static/admin-v0142.js / static/user-feedback-v0142.js）
# 用的是另一套路径与字段名。这里在**不改任何前端文件**的前提下补齐别名，
# 两套路径同时可用；指令指定的规范路径行为完全不变。
# 漂移清单已在交付说明中列给项目经理，后续可择一统一。

FRONTEND_STATUS_TO_PROCESS = {"pending": 0, "resolved": 1, "ignored": 2}


def _public_admin_list():
    return [
        {
            "uid": item["id"],
            "id": item["id"],
            "email": item["email"],
            "nickname": item["nickname"] or "",
            "avatar": item["avatar"] or "",
            "builtin": item["id"] == database.ADMIN_USER_ID,
        }
        for item in database.list_admins()
    ]


@admin_bp.route("/api/access/check-identity", methods=["GET"])
def access_check_identity_alias():
    """前端后台守卫入口：恒 200，用 is_admin 字段表达结果（前端直接读该字段）。

    与指令要求的 /api/admin/check-identity（非管理员 403 + 提示语）语义不同，
    两者互不干扰：这里是给 UI 做门禁用，不是权限判定的唯一依据。
    """
    user = g.get("current_user")
    if user is None:
        return jsonify(is_admin=False, user=None)
    ok = database.is_admin(user.get("id"))
    return jsonify(
        is_admin=ok,
        user={
            "id": user.get("id"),
            "email": user.get("email") or "",
            "is_admin": ok,
        },
    )


@admin_bp.route("/api/admin/admins", methods=["GET"])
def admin_admins_list_alias():
    denied = _require_rbac_admin()
    if denied is not None:
        return denied
    return jsonify(admins=_public_admin_list())


def _resolve_admin_target(data):
    """前端可能传 uid，也可能传邮箱或「数字 UID 字符串」。"""
    raw = data.get("uid", data.get("email", data.get("target")))
    if raw is None:
        return None
    text = str(raw).strip()
    if text.isdigit():
        return int(text)
    user = database.get_user_by_email(text.lower())
    return int(user["id"]) if user else None


@admin_bp.route("/api/admin/admins", methods=["POST"])
def admin_admins_add_alias():
    denied = _require_rbac_admin()
    if denied is not None:
        return denied
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400
    denied = _verify_operator_password(data)
    if denied is not None:
        return denied
    uid = _resolve_admin_target(data)
    if uid is None:
        return jsonify(error="目标用户不存在或格式不对"), 404
    if not database.set_admin(uid, 1):
        return jsonify(error="目标用户不存在"), 404
    return jsonify(ok=True, admins=_public_admin_list()), 201


@admin_bp.route("/api/admin/admins/<int:uid>", methods=["DELETE"])
def admin_admins_remove_alias(uid):
    denied = _require_rbac_admin()
    if denied is not None:
        return denied
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400
    denied = _verify_operator_password(data)
    if denied is not None:
        return denied
    if uid == database.ADMIN_USER_ID:
        return jsonify(error="不能移除 1 号超级管理员的权限", code="protected_admin"), 403
    if not database.set_admin(uid, 0):
        return jsonify(error="目标用户不存在"), 404
    return jsonify(ok=True, admins=_public_admin_list())


@admin_bp.route("/api/admin/feedback/<int:feedback_id>/read", methods=["PUT"])
def admin_feedback_read_alias(feedback_id):
    denied = _require_rbac_admin()
    if denied is not None:
        return denied
    if not database.mark_feedback_read(feedback_id):
        return jsonify(error="工单不存在"), 404
    return jsonify(ok=True, read_status=1, is_read=True)


@admin_bp.route("/api/admin/feedback/<int:feedback_id>/status", methods=["PUT"])
def admin_feedback_status_alias(feedback_id):
    """前端状态 pending/resolved/ignored → process_status 0/1/2。"""
    denied = _require_rbac_admin()
    if denied is not None:
        return denied
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400
    raw = str(data.get("status") or "").strip().lower()
    if raw in FRONTEND_STATUS_TO_PROCESS:
        value = FRONTEND_STATUS_TO_PROCESS[raw]
    elif raw.isdigit() and int(raw) in database.FEEDBACK_PROCESS_STATUSES:
        value = int(raw)
    else:
        return jsonify(error="status 只能是 pending / resolved / ignored"), 400
    try:
        hit = database.set_feedback_process_status(feedback_id, value)
    except database.RecordError as exc:
        return jsonify(error=str(exc)), 400
    if not hit:
        return jsonify(error="工单不存在"), 404
    return jsonify(
        ok=True,
        status=raw,
        process_status=value,
        feedback=database.get_feedback_detail(feedback_id),
    )


@admin_bp.route("/api/admin/problem-logs", methods=["GET"])
def admin_problem_logs_list_alias():
    denied = _require_rbac_admin()
    if denied is not None:
        return denied
    status, err = _parse_int_arg("status", database.ISSUE_LOG_STATUSES)
    if err is not None:
        return err
    keyword = (request.args.get("keyword") or "").strip()
    return jsonify(
        logs=database.list_issue_logs(status=status, keyword=keyword or None)
    )


@admin_bp.route("/api/admin/problem-logs", methods=["POST"])
def admin_problem_logs_create_alias():
    """前端 log 对象用 result（"未解决"/"已解决"），映射到 issue_logs.status。"""
    denied = _require_rbac_admin()
    if denied is not None:
        return denied
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400
    result = str(data.get("result") or "").strip()
    status = 1 if result in ("已解决", "resolved", "1") else 0
    try:
        log = database.create_issue_log(
            data.get("content"),
            feedback_id=data.get("feedback_id"),
            user_uid=data.get("user_uid", _admin_uid()),
            status=status,
        )
    except database.RecordError as exc:
        return jsonify(error=str(exc)), 400
    return jsonify(log=log), 201


@admin_bp.route("/api/admin/problem-logs/<int:log_id>", methods=["PUT"])
def admin_problem_logs_update_alias(log_id):
    """v0.15：切换问题日志状态（0 未解决 / 1 已解决）。

    前端传 status: 0|1；也兼容 result: "已解决"/"未解决"/"resolved"/"unresolved"。
    """
    denied = _require_rbac_admin()
    if denied is not None:
        return denied
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400
    raw = data.get("status", data.get("result"))
    if isinstance(raw, str):
        text = raw.strip().lower()
        if text in ("resolved", "已解决", "1"):
            raw = 1
        elif text in ("unresolved", "未解决", "0"):
            raw = 0
    try:
        log = database.update_issue_log_status(log_id, raw)
    except database.RecordError as exc:
        return jsonify(error=str(exc)), 400
    if log is None:
        return jsonify(error="问题日志不存在"), 404
    return jsonify(ok=True, log=log)


@admin_bp.route("/api/feedback/<int:feedback_id>/messages", methods=["GET"])
def feedback_messages_get_alias(feedback_id):
    """用户查看自己工单的对话流（并行前端约定的路径）。"""
    user = g.get("current_user")
    if user is None:
        return jsonify(error="请先登录", code="auth_required"), 401
    owner = database.get_feedback_owner(feedback_id)
    if owner is None:
        return jsonify(error="工单不存在"), 404
    if owner != int(user["id"]):
        return jsonify(error="只能查看自己的工单", code="forbidden"), 403
    return jsonify(messages=database.list_feedback_replies(feedback_id))


@admin_bp.route("/api/feedback/<int:feedback_id>/messages", methods=["POST"])
def feedback_messages_post_alias(feedback_id):
    """用户追加补充（前端字段名 text），复用 supplement 的强制状态联动。"""
    user = g.get("current_user")
    if user is None:
        return jsonify(error="请先登录", code="auth_required"), 401
    owner = database.get_feedback_owner(feedback_id)
    if owner is None:
        return jsonify(error="工单不存在"), 404
    if owner != int(user["id"]):
        return jsonify(error="只能追加自己的工单", code="forbidden"), 403
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400
    text = data.get("text", data.get("content"))
    if not isinstance(text, str) or not text.strip():
        return jsonify(error="内容不能为空"), 400
    reply = database.add_feedback_reply(
        feedback_id, "user", int(user["id"]), text.strip(), ""
    )
    database.reset_feedback_on_supplement(feedback_id)
    return jsonify(
        message=reply,
        messages=database.list_feedback_replies(feedback_id),
    ), 201


