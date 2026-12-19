import base64
import datetime
import difflib
import functools
import hashlib
import hmac
import importlib
import io
import ipaddress
import json
import math
import os
import random
import re
import secrets
import smtplib
import subprocess
import threading
import time
import uuid

import jwt
from flask import (
    Flask,
    Response,
    g,
    jsonify,
    render_template,
    request,
    send_from_directory,
    stream_with_context,
)
from dotenv import load_dotenv
from email.message import EmailMessage
from email.utils import formataddr, formatdate
# v0.14.1：密码哈希统一收口到 security.py（Werkzeug 加盐哈希 + 老哈希兼容升级）。
# check_password_hash 这个名字故意保留，让下面 4 处调用一行都不用动，
# 但实际指向兼容版 verify_password —— 老 SHA256 账号也能正常登录并被静默升级。
import security

generate_password_hash = security.generate_password_hash
check_password_hash = security.verify_password

import ai_service
import cache_ext
import database
# v0.16.31 多币种：外部汇率边界 + 内置 161 种币种元数据（唯一外网入口）
import exchange_service
# v0.16.20 财务洞察聚合 API（B4 新建模块）：本文件对它的改动只有「这一行 import」
# 和下面一次蓝图注册，既有路由 / 鉴权 / 缓存逻辑一行未动。
import insight_api
import invest_eastmoney
import invest_mock
import sqlalchemy_db

app = Flask(__name__)

# 让 jsonify 直接输出中文，而不是 \uXXXX 转义，方便浏览器里肉眼检查
app.json.ensure_ascii = False

# v0.14.1：SimpleCache 进程内缓存，必须在第一个请求之前 init_app
cache_ext.init_cache(app)

# 通知里的配图统一存这里，用 /static/uploads/<uuid>.<ext> 访问
BASE_DIR = os.path.dirname(os.path.abspath(__file__))
UPLOAD_DIR = os.path.join(BASE_DIR, "static", "uploads")
# 用户头像独立子目录：与账单截图 / 通知配图隔离，避免被截图清理逻辑误删
AVATAR_DIR = os.path.join(UPLOAD_DIR, "avatars")
ALLOWED_IMAGE_EXTENSIONS = {".png", ".jpg", ".jpeg", ".gif", ".webp"}
# 原图直传：5MB 只是告警线（识别不受影响），20MB 是防内存滥用的硬上限。
# 落盘前由 _compress_ai_image 用 Pillow 压缩，展示/存储用压缩图。
MAX_UPLOAD_BYTES = 20 * 1024 * 1024
AI_IMAGE_WARN_BYTES = 5 * 1024 * 1024
# v0.16.17 S1：语音转写硬限制。时长按 16kHz/16bit/单声道 ≈32000 B/s 粗估。
ASR_MAX_BYTES = 2 * 1024 * 1024
ASR_MAX_SECONDS = 30
ASR_BYTES_PER_SECOND = 16000 * 2
os.makedirs(UPLOAD_DIR, exist_ok=True)
os.makedirs(AVATAR_DIR, exist_ok=True)

# .env 必须在这里显式加载：MAIL_* 等配置要在读取前就位，
# 不依赖 ai_service 导入时的副作用（否则调整 import 顺序就会静默变回未配置）
load_dotenv(os.path.join(os.path.dirname(os.path.abspath(__file__)), ".env"), override=False)

# 启动就建表 / 升级表结构。表已存在时 CREATE TABLE 会跳过，缺列时自动补列
database.init_db()
# 同步协议 v1：旁路同步表（sync_meta / sync_state），幂等，不改任何业务表
database.init_sync_db()

# v0.16.20：注册 B4 的财务洞察蓝图（/api/insights/*）。
# 蓝图内 5 个端点自带 JWT 守卫（复用本文件 before_request 解析出的 g.current_user）
# 与 cache_ext 的 memoize(600) 缓存，既有路由、鉴权、缓存入口全部不改。
app.register_blueprint(insight_api.insight_bp)

# ---------------- 全站访问密码（v0.11.1） ----------------

# 这些接口在没验证密码时也要能访问：问配置、交密码换 token
ACCESS_PUBLIC_PATHS = {
    "/api/access/config",
    "/api/access/verify",
    # v0.14.2：并行前端的后台门禁探测接口。只回「当前 JWT 是不是管理员」的布尔值，
    # 不含任何后台数据，不需要站点访问密码；否则前端会 401 后退化到本地兜底。
    "/api/access/check-identity",
}

# v0.11.3：密码只管后台。用户端（首页 / 资产 / 账单 / 我的）的读写接口全部免密，
# 只有下面这些后台接口才要求 token：
#   /api/access/*        设置面板（config / verify 除外）
#   /api/upload          后台发通知时传封面图
#   /api/notifications*  写操作与 ?include=drafts 的草稿列表（已发布列表对用户公开）
ACCESS_PROTECTED_PREFIXES = (
    "/api/access/",
    "/api/notifications",
    "/api/upload",
    # v0.11.4：AI 记忆库属于后台管理数据，只有管理端看得到
    "/api/ai-memory",
    # v0.11.5：AI 纠错审计日志同样只在后台「纠错与反馈中心」展示
    "/api/ai-correction-log",
)


def _needs_access(path, method):
    """这个接口是否需要访问密码。只保护后台，用户端一律放行。"""
    if path in ACCESS_PUBLIC_PATHS:
        return False
    if path.startswith("/api/notifications"):
        # 用户端只看已发布列表；草稿与增删改都属于后台
        if method == "GET" and "include" not in request.args:
            return False
        return True
    return any(path.startswith(prefix) for prefix in ACCESS_PROTECTED_PREFIXES)

# 改密码 / 删密码 / 调超时，要求最近 5 分钟内验证过密码
ACCESS_REAUTH_MINUTES = 5


def _request_access_token():
    return (request.headers.get("X-Access-Token") or "").strip()


def _fresh_admin_check(data):
    """敏感设置的安全校验：刚输过密码才放行。

    顺序：没设密码直接放行 → 请求里带了 fresh_password 就现场比对 →
    否则看 X-Access-Token 的年龄是不是在 5 分钟以内。
    返回 None 表示放行，否则返回 (jsonify, status) 错误响应。
    """
    config = database.get_access_config()
    if not config["protected"]:
        return None

    fresh = data.get("fresh_password") if isinstance(data, dict) else None
    if isinstance(fresh, str) and fresh:
        if database.verify_access_password(fresh):
            return None
        return jsonify(error="当前密码不正确", code="access_denied"), 401

    if database.check_access_session(_request_access_token(), ACCESS_REAUTH_MINUTES):
        return None
    return jsonify(error="为了安全，请先重新输入当前密码", code="reauth_required"), 401


@app.before_request
def _access_guard():
    """v0.11.3：设了密码也只拦后台接口；用户端页面完全免密。"""
    if request.method == "OPTIONS":
        return None

    path = request.path
    if not path.startswith("/api/") or not _needs_access(path, request.method):
        return None

    config = database.get_access_config()
    if not config["protected"]:
        return None

    if database.check_access_session(_request_access_token(), config["timeout_minutes"]):
        return None

    return jsonify(error="需要输入访问密码", code="access_required"), 401


# ---------------- 多用户账号与 JWT 鉴权（v0.12） ----------------

def _resolve_jwt_secret():
    """签名密钥：环境变量 > 本地持久化的随机强密钥（v0.14.0-TST 安全加固）。

    不再硬编码默认值。未配置 JWT_SECRET 时首次启动用 secrets.token_hex(32)
    生成并原子写入 .jwt_secret（已被 .gitignore 忽略），保证 Gunicorn 多
    worker 与服务重启后密钥一致，已签发的登录态不会集体失效。
    """
    env_secret = (os.getenv("JWT_SECRET") or "").strip()
    if env_secret:
        return env_secret
    secret_file = os.path.join(BASE_DIR, ".jwt_secret")
    try:
        with open(secret_file, "r", encoding="utf-8") as fh:
            saved = fh.read().strip()
        if saved:
            return saved
    except OSError:
        pass
    generated = secrets.token_hex(32)
    try:
        fd = os.open(secret_file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(generated)
    except FileExistsError:
        try:
            with open(secret_file, "r", encoding="utf-8") as fh:
                return fh.read().strip() or generated
        except OSError:
            return generated
    except OSError:
        return generated
    return generated


JWT_SECRET = _resolve_jwt_secret()
JWT_ALGORITHM = "HS256"
JWT_EXPIRES_SECONDS = 7 * 24 * 3600

# 登录/注册本身和访问密码查询不要求 JWT；已发布通知允许游客看
AUTH_PUBLIC_PATHS = {
    "/api/auth/login",
    "/api/auth/register",
    "/api/auth/sms-login",
    "/api/auth/send-code",
    "/api/auth/verify-code",
    "/api/auth/reset-password",
    "/api/access/config",
    "/api/access/verify",
    "/api/version",
    # v0.15：页面顶部跑马灯。登录页 / 注册页同样要显示，未登录也必须能取。
    "/api/notices/active_temp",
    # v0.14.2：这个接口要自己给「非管理员」返回 403 + 指定提示语，
    # 不能被 before_request 的通用 401 提前拦掉（未登录也应得到 403）。
    "/api/admin/check-identity",
    # 并行前端的等价门禁入口：未登录时返回 is_admin=false 让 UI 显示拦截页。
    "/api/access/check-identity",
}


def _bearer_token():
    """从 Authorization: Bearer <token> 里取 JWT，没有就返回空串。"""
    header = request.headers.get("Authorization") or ""
    if not header.lower().startswith("bearer "):
        return ""
    return header[7:].strip()


def _issue_token(user):
    """签发 JWT：sub 是用户 id，7 天有效；绝不把密码哈希放进 Token。"""
    now = datetime.datetime.utcnow()
    payload = {
        # PyJWT 2.15 要求 sub 必须是字符串，解码后再转回 int
        "sub": str(int(user["id"])),
        "email": user["email"],
        "iat": now,
        "exp": now + datetime.timedelta(seconds=JWT_EXPIRES_SECONDS),
    }
    return jwt.encode(payload, JWT_SECRET, algorithm=JWT_ALGORITHM)


def _user_from_token(token):
    """解 JWT 并回表取用户；过期/伪造/用户已删都返回 None。"""
    if not token:
        return None
    try:
        payload = jwt.decode(token, JWT_SECRET, algorithms=[JWT_ALGORITHM])
    except jwt.ExpiredSignatureError:
        return None
    except jwt.InvalidTokenError:
        return None
    try:
        user_id = int(payload.get("sub"))
    except (TypeError, ValueError):
        return None
    return database.get_user(user_id)


def _public_user(user):
    """对外只暴露 id / email / phone / created_at，绝不带 password_hash。"""
    if not user:
        return None
    return {
        "id": user.get("id"),
        "email": user.get("email"),
        "phone": user.get("phone") or "",
        "nickname": user.get("nickname") or "",
        "avatar": user.get("avatar") or "",
        "created_at": user.get("created_at") or "",
    }


@app.before_request
def _identity_guard():
    """v0.12：所有 /api/* 默认必须带合法 JWT，白名单除外。

    这里同时把 user_id 注入 database 的 contextvar，后面所有 SQL 都自动按用户隔离。
    """
    if request.method == "OPTIONS":
        return None

    path = request.path
    user = _user_from_token(_bearer_token())
    g.current_user = user

    # 游客看已发布通知：按 1 号管理员的通知列表展示（通知只有后台能写）
    if user is None and path == "/api/notifications" and request.method == "GET":
        database.set_current_user(1)
        return None

    if path in AUTH_PUBLIC_PATHS:
        # 登录/注册接口不需要身份；但上下文保持 0，避免误读他人数据
        database.set_current_user(user["id"] if user else 0)
        return None

    if path.startswith("/api/") and user is None:
        database.set_current_user(0)
        return jsonify(error="请先登录", code="auth_required"), 401

    database.set_current_user(user["id"] if user else 1)
    return None


def login_required(view):
    """装饰器版保护：路由内部再确认一次，防止被绕过 before_request。"""

    @functools.wraps(view)
    def wrapped(*args, **kwargs):
        if g.get("current_user") is None:
            return jsonify(error="请先登录", code="auth_required"), 401
        return view(*args, **kwargs)

    return wrapped


def _normalize_email(value):
    """邮箱归一化。

    v0.14.1 紧急修复：原写法 `(value or "").strip()` 在客户端把 email 传成
    数字 / 数组 / 对象时会抛 AttributeError → 接口 500。这里是所有 auth 接口的
    公共入口（登录 / 注册 / 发码 / 找回密码），统一在边界处兜住非法类型：
    非字符串一律回落空串，由各接口既有的邮箱格式校验返回 400。
    字符串输入的行为与修复前逐字节一致。
    """
    if not isinstance(value, str):
        return ""
    return value.strip().lower()


def _password_strength_error(password):
    """v0.12.2 强密码：至少 6 位，且数字 / 字母 / 标点里至少占两种。返回错误文案或 None。"""
    if not isinstance(password, str) or len(password) < 6:
        return "密码至少 6 位"
    kinds = 0
    if re.search(r"[0-9]", password):
        kinds += 1
    if re.search(r"[A-Za-z]", password):
        kinds += 1
    if re.search(r"[^0-9A-Za-z]", password):
        kinds += 1
    if kinds < 2:
        return "密码需包含数字、字母、标点中的至少两种"
    return None


def _register_password_error(password):
    """v0.13.5 注册专用强校验：至少 8 位，且必须同时含字母和数字（纯数字直接拒绝）。

    刻意与 _password_strength_error 分开：改密 / 找回密码沿用旧规则，
    登录侧完全不校验强度，保证历史账号（初始口令见环境变量）能正常登录。
    """
    if not isinstance(password, str) or len(password) < 8:
        return "注册密码至少 8 位"
    if not re.search(r"[A-Za-z]", password) or not re.search(r"[0-9]", password):
        return "注册密码不能是纯数字，需同时包含字母和数字"
    return None


# ---------------- v0.15：手机号规范（个人中心绑定 / 解绑） ----------------

PHONE_PATTERN = re.compile(r"^1[3-9]\d{9}$")


def _normalize_phone(raw):
    """把 +86 / 0086 / 空格 / 短横线统一剥掉。返回 (手机号, 错误文案)。

    空串是合法输入，表示「解除绑定」；只有既非空又不合规才回错误。
    """
    if raw is None:
        return "", None
    value = re.sub(r"[\s\-()]", "", str(raw))
    if value.startswith("+86"):
        value = value[3:]
    elif value.startswith("0086"):
        value = value[4:]
    elif value.startswith("86") and len(value) == 13:
        value = value[2:]
    if not value:
        return "", None
    if not PHONE_PATTERN.match(value):
        return None, "手机号格式不正确，请输入 11 位大陆手机号"
    return value, None


# ---------------- v0.13.4：注册邮箱验证码（真实 SMTP + 数据库哈希） ----------------

EMAIL_CODE_TTL_SECONDS = 300          # 验证码 5 分钟过期
EMAIL_SEND_INTERVAL_SECONDS = 60      # 同一邮箱同一用途 1 分钟只能发一次（防刷）
EMAIL_CODE_MAX_ATTEMPTS = 5           # 尝试上限，超了作废须重新发

MAIL_SERVER = (os.getenv("MAIL_SERVER") or "smtp.qq.com").strip()
try:
    MAIL_PORT = int(os.getenv("MAIL_PORT") or 465)
except ValueError:
    MAIL_PORT = 465
MAIL_USER = (os.getenv("MAIL_USER") or "").strip()
MAIL_PASSWORD = (os.getenv("MAIL_PASSWORD") or "").strip()
# 是否真正配置了发信账号：决定「未配置→控制台兜底」还是「配置了却发不出去→报错」
MAIL_CONFIGURED = bool(MAIL_USER and MAIL_PASSWORD)

# v0.13.6：全局品牌名（邮件发件人显示名与标题前缀；页面文案在模板/前端里）
APP_BRAND_NAME = "智汇账"

# 验证码哈希加盐（pepper）：即使 DB 泄漏，也反推不出 6 位明文码
_EMAIL_HASH_PEPPER = JWT_SECRET


def _hash_email_code(code):
    """验证码只存哈希，永不存明文。"""
    return hashlib.sha256(
        ("%s:%s" % (_EMAIL_HASH_PEPPER, code)).encode("utf-8")
    ).hexdigest()


def _build_verification_email(email, code, purpose="register"):
    """拼装验证码邮件：纯文本 + HTML 双版本（HTML 用于邮件客户端渲染）。

    单独抽出来是为了不发信也能自测邮件结构（真实发信依赖 SMTP 凭据）。
    """
    action = "注册" if purpose == "register" else "找回密码"
    msg = EmailMessage()
    msg["Subject"] = "【%s】%s验证码" % (APP_BRAND_NAME, action)
    # 发件人显示名走 formataddr，否则中文显示名会被邮件客户端显示成乱码或整串丢弃
    msg["From"] = formataddr((APP_BRAND_NAME, MAIL_USER)) if MAIL_USER else APP_BRAND_NAME
    msg["To"] = email
    # v0.15：必须显式写 Date 头。缺这行时邮件客户端会按「无时间」处理，
    # 显示成 1970-01-01 07:59:59（UTC 零点），极易被判成垃圾邮件。
    msg["Date"] = formatdate(localtime=True)
    msg.set_content(
        "%s：您的%s验证码是 %s，%d 分钟内有效，请勿泄露给他人。"
        % (APP_BRAND_NAME, action, code, EMAIL_CODE_TTL_SECONDS // 60)
    )
    msg.add_alternative(
        '<div style="font-family:sans-serif;max-width:480px;margin:0 auto">'
        "<h2>%s · %s验证码</h2>"
        "<p>您的验证码是：</p>"
        '<p style="font-size:28px;font-weight:bold;letter-spacing:6px">%s</p>'
        "<p>%d 分钟内有效，请勿泄露给他人。若非本人操作请忽略本邮件。</p></div>"
        % (APP_BRAND_NAME, action, code, EMAIL_CODE_TTL_SECONDS // 60),
        subtype="html",
    )
    return msg


def _send_verification_email(email, code, purpose):
    """用 QQ 邮箱 SMTP(465, SSL) 发 HTML 验证码邮件。返回 (是否发出, 错误信息)。

    MAIL_USER / MAIL_PASSWORD 未配置时降级为控制台打印（便于开发期自测），前端不回传明文。
    """
    if not MAIL_CONFIGURED:
        print(
            "[v0.13.4][邮箱验证码][未配置SMTP，仅控制台] %s -> %s（%d 秒内有效，用途=%s）"
            % (email, code, EMAIL_CODE_TTL_SECONDS, purpose),
            flush=True,
        )
        return False, "邮箱服务未配置（缺 MAIL_USER/MAIL_PASSWORD）"
    try:
        msg = _build_verification_email(email, code, purpose)
        with smtplib.SMTP_SSL(MAIL_SERVER, MAIL_PORT, timeout=10) as server:
            server.login(MAIL_USER, MAIL_PASSWORD)
            server.send_message(msg)
        return True, None
    except Exception as exc:  # noqa: BLE001 - 由调用方决定如何处置（已配置却失败会作废验证码并回 502）
        return False, str(exc)


def _build_feedback_reply_email(to_email, ticket_id, content):
    """拼装工单回复通知邮件（纯文本 + HTML 双版本）。"""
    preview = content if len(content) <= 200 else content[:200] + "…"
    msg = EmailMessage()
    msg["Subject"] = "【%s】您提交的工单 #%s 有了新回复" % (APP_BRAND_NAME, ticket_id)
    msg["From"] = formataddr((APP_BRAND_NAME, MAIL_USER)) if MAIL_USER else APP_BRAND_NAME
    msg["To"] = to_email
    # v0.15：同验证码邮件，工单回复邮件也必须带 Date 头。
    msg["Date"] = formatdate(localtime=True)
    msg.set_content(
        "%s：您提交的工单 #%s 管理员已回复，内容如下：\n\n%s\n\n登录小程序查看完整对话。"
        % (APP_BRAND_NAME, ticket_id, content)
    )
    msg.add_alternative(
        '<div style="font-family:sans-serif;max-width:480px;margin:0 auto">'
        "<h2>%s · 工单 #%s 新回复</h2>"
        '<p style="white-space:pre-wrap">%s</p>'
        "<p>登录小程序查看完整对话。</p></div>" % (APP_BRAND_NAME, ticket_id, preview),
        subtype="html",
    )
    return msg


def _send_feedback_reply_email(to_email, ticket_id, content):
    """用 QQ 邮箱 SMTP(465, SSL) 发工单回复通知。返回 (是否发出, 错误信息)。

    被 reply 接口的 try-except 包裹，发送失败绝不拖垮主流程（回复已先落库）。
    """
    if not MAIL_CONFIGURED:
        print(
            "[v0.14.2][工单回复邮件][未配置SMTP，仅控制台] -> %s (工单 #%s)"
            % (to_email, ticket_id),
            flush=True,
        )
        return False, "邮箱服务未配置（缺 MAIL_USER/MAIL_PASSWORD）"
    try:
        msg = _build_feedback_reply_email(to_email, ticket_id, content)
        with smtplib.SMTP_SSL(MAIL_SERVER, MAIL_PORT, timeout=10) as server:
            server.login(MAIL_USER, MAIL_PASSWORD)
            server.send_message(msg)
        return True, None
    except Exception as exc:  # noqa: BLE001 - 回复已落库，邮件失败只是通知不到位
        return False, str(exc)


def _verify_email_code(email, code, purpose="register"):
    """校验邮箱验证码并一次性消费，返回 (是否通过, 错误信息)。

    v0.13.4：改为数据库存储（哈希值），校验过期 / 次数超限 / 哈希匹配，成功即失效。
    v0.12.2：验证码带用途（register 注册 / reset 找回密码），拿注册码去改密会被拒绝。
    """
    row = database.get_email_code(email, purpose)
    if row is None:
        return False, "请先获取邮箱验证码"
    if time.time() > row["expires_at"]:
        database.consume_email_code(email, purpose)
        return False, "验证码已过期，请重新获取"
    if not code or not isinstance(code, str):
        return False, "验证码不正确"
    if not hmac.compare_digest(_hash_email_code(code.strip()), row["code_hash"]):
        attempts = database.register_email_code_attempt(email, purpose)
        if attempts >= EMAIL_CODE_MAX_ATTEMPTS:
            return False, "验证码错误次数过多，请重新获取"
        return False, "验证码不正确"
    database.consume_email_code(email, purpose)
    return True, None


@app.route("/api/auth/send-code", methods=["POST"])
def auth_send_code():
    """发送邮箱验证码（真实 SMTP）：6 位随机码，存哈希，5 分钟有效，1 分钟防刷。"""
    # v0.14.1 紧急修复：请求体可能是 JSON 数组 / 字符串 / null，
    # 原来的 `or {}` 只在 falsy 时兜底，数组会带着走到 data.get() 直接 500。
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        data = {}
    email = _normalize_email(data.get("email"))
    if not re.match(r"^[^@\s]+@[^@\s]+\.[^@\s]+$", email):
        return jsonify(error="请输入正确的邮箱"), 400
    # purpose 同样：非字符串（数字 / 数组 / 对象）不能调 .strip()，否则 500。
    raw_purpose = data.get("purpose")
    purpose = (
        "reset"
        if isinstance(raw_purpose, str) and raw_purpose.strip() == "reset"
        else "register"
    )
    exists = database.get_user_by_email(email) is not None
    if purpose == "register" and exists:
        return jsonify(error="该邮箱已注册，请直接登录"), 409
    if purpose == "reset" and not exists:
        return jsonify(error="该邮箱还没有注册"), 404

    # 防刷：同一邮箱同一用途 1 分钟内只能发一次
    if database.email_code_recent(email, purpose, EMAIL_SEND_INTERVAL_SECONDS):
        return jsonify(error="发送太频繁，请 1 分钟后再试"), 429

    code = "%06d" % secrets.randbelow(1000000)
    database.save_email_code(email, _hash_email_code(code), purpose, EMAIL_CODE_TTL_SECONDS)
    delivered, send_error = _send_verification_email(email, code, purpose)
    if not delivered and MAIL_CONFIGURED:
        # 配了 SMTP 却发不出去：别留一条用户永远收不到的码，先作废再如实报错
        database.consume_email_code(email, purpose)
        app.logger.warning("[v0.13.4][邮箱验证码][发送失败] %s: %s", email, send_error)
        return jsonify(error="验证码邮件发送失败，请稍后重试"), 502
    return jsonify(
        ok=True,
        expires_in=EMAIL_CODE_TTL_SECONDS,
        delivered=delivered,
        purpose=purpose,
    )


@app.route("/api/auth/verify-code", methods=["POST"])
def auth_verify_code():
    """校验邮箱验证码：过期 / 次数超限 / 哈希匹配，成功即失效（一次性）。"""
    data = request.get_json(silent=True) or {}
    email = _normalize_email(data.get("email"))
    code = (data.get("code") or "").strip() if isinstance(data.get("code"), str) else ""
    purpose = "reset" if (data.get("purpose") or "").strip() == "reset" else "register"
    if not re.match(r"^[^@\s]+@[^@\s]+\.[^@\s]+$", email):
        return jsonify(error="请输入正确的邮箱"), 400
    if not code:
        return jsonify(error="请输入验证码"), 400
    code_ok, code_error = _verify_email_code(email, code, purpose)
    if not code_ok:
        return jsonify(error=code_error), 400
    return jsonify(ok=True, message="验证码校验通过")


@app.route("/api/auth/register", methods=["POST"])
def auth_register():
    """注册：邮箱唯一、密码至少 6 位；id 由 users 表的自增序列决定（从 10 开始）。"""
    data = request.get_json(silent=True) or {}
    email = _normalize_email(data.get("email"))
    password = data.get("password") if isinstance(data.get("password"), str) else ""
    phone = (data.get("phone") or "").strip() if isinstance(data.get("phone"), str) else ""

    if not re.match(r"^[^@\s]+@[^@\s]+\.[^@\s]+$", email):
        return jsonify(error="请输入正确的邮箱"), 400
    strength_error = _register_password_error(password)
    if strength_error is not None:
        return jsonify(error=strength_error), 400
    if len(phone) > 30:
        return jsonify(error="手机号太长了"), 400
    nickname = (data.get("nickname") or "").strip() if isinstance(data.get("nickname"), str) else ""
    if len(nickname) > 20:
        return jsonify(error="昵称最多 20 个字"), 400

    code = (data.get("code") or "").strip() if isinstance(data.get("code"), str) else ""
    code_ok, code_error = _verify_email_code(email, code)
    if not code_ok:
        return jsonify(error=code_error), 400

    user, error_message = database.create_user(
        email, generate_password_hash(password), phone, nickname
    )
    if error_message is not None:
        return jsonify(error=error_message), 400

    database.seed_default_accounts_for(user["id"])
    # v0.13.1 A5：注册成功后立刻给新用户补齐默认分类模板（显式传 uid，绝不依赖 _uid()）。
    # A6b：注册是主流程，补齐失败只留控制台痕迹，不影响注册结果
    try:
        database.ensure_category_templates(user["id"])
    except Exception as exc:  # noqa: BLE001 - 静默兜底，注册本身必须成功
        print("[v0.13.1] 注册补齐默认分类失败（用户 %s）：%s" % (user["id"], exc), flush=True)
    return (
        jsonify(token=_issue_token(user), user=_public_user(user)),
        201,
    )


@app.route("/api/auth/login", methods=["POST"])
def auth_login():
    """登录：校验邮箱 + 密码，成功返回 JWT 与用户信息（永不返回密码哈希）。"""
    data = request.get_json(silent=True) or {}
    email = _normalize_email(data.get("email"))
    password = data.get("password") if isinstance(data.get("password"), str) else ""

    locked, locked_until, retry_after = database.get_login_lock(email)
    if locked:
        minutes = max(1, int((retry_after + 59) // 60))
        return (
            jsonify(
                error="密码错误次数过多，账号已锁定，请 %d 分钟后再试" % minutes,
                code="account_locked",
                locked_until=locked_until,
                retry_after=retry_after,
            ),
            423,
        )

    user = database.get_user_by_email(email)
    if user is None or not check_password_hash(user.get("password_hash") or "", password):
        fails, lock_until = database.record_login_failure(email)
        if lock_until:
            return (
                jsonify(
                    error="密码连续输错 %d 次，账号已锁定 %d 分钟"
                    % (database.LOGIN_MAX_FAILS, database.LOGIN_LOCK_MINUTES),
                    code="account_locked",
                    locked_until=lock_until,
                    retry_after=database.LOGIN_LOCK_MINUTES * 60,
                ),
                423,
            )
        remain = max(1, database.LOGIN_MAX_FAILS - fails)
        return jsonify(error="邮箱或密码不正确，还可尝试 %d 次" % remain, code="bad_password"), 401

    database.clear_login_failures(email)
    # v0.14.1：兼容策略 —— 老用户若仍是旧的简单 Hash（SHA256 等），
    # 在「登录成功」这一刻静默转成 Werkzeug 加盐哈希并落库。
    # upgrade_if_needed 内部吞掉所有异常，升级失败绝不阻断登录。
    security.upgrade_if_needed(
        user["id"],
        user.get("password_hash") or "",
        password,
        database.update_user_password,
    )
    # v0.15.4：登录成功顺手记一条历史设备。内部已 try/except，
    # 记设备失败（离线库缺失、表写失败等）只打日志，绝不影响登录返回。
    _record_login_device(user["id"])
    return jsonify(token=_issue_token(user), user=_public_user(user))


@app.route("/api/auth/change-password", methods=["POST"])
@login_required
def auth_change_password():
    """登录态改密：校验旧密码 → 强密码校验 → 更新哈希并清空失败计数。"""
    data = request.get_json(silent=True) or {}
    old_password = data.get("old_password") if isinstance(data.get("old_password"), str) else ""
    new_password = data.get("new_password") if isinstance(data.get("new_password"), str) else ""
    confirm = data.get("confirm_password")

    # g.current_user 来自 get_user（故意不带密码哈希），校验旧密码要单独回表取
    user = database.get_user_by_email(g.current_user["email"])
    if user is None:
        return jsonify(error="用户不存在"), 404
    if not check_password_hash(user.get("password_hash") or "", old_password):
        return jsonify(error="旧密码不正确"), 400
    strength_error = _password_strength_error(new_password)
    if strength_error is not None:
        return jsonify(error=strength_error), 400
    if confirm is not None and confirm != new_password:
        return jsonify(error="两次输入的新密码不一致"), 400
    if check_password_hash(user.get("password_hash") or "", new_password):
        return jsonify(error="新密码不能和旧密码相同"), 400

    if not database.update_user_password(user["id"], generate_password_hash(new_password)):
        return jsonify(error="用户不存在"), 404
    database.clear_login_failures(user["email"])
    return jsonify(ok=True, message="密码已更新，请用新密码登录")


@app.route("/api/auth/reset-password", methods=["POST"])
def auth_reset_password():
    """忘记旧密码：邮箱验证码直接改密（验证码用途必须是 reset）。"""
    data = request.get_json(silent=True) or {}
    email = _normalize_email(data.get("email"))
    code = (data.get("code") or "").strip() if isinstance(data.get("code"), str) else ""
    new_password = data.get("new_password") if isinstance(data.get("new_password"), str) else ""
    confirm = data.get("confirm_password")

    if not re.match(r"^[^@\s]+@[^@\s]+\.[^@\s]+$", email):
        return jsonify(error="请输入正确的邮箱"), 400
    user = database.get_user_by_email(email)
    if user is None:
        return jsonify(error="该邮箱还没有注册"), 404
    strength_error = _password_strength_error(new_password)
    if strength_error is not None:
        return jsonify(error=strength_error), 400
    if confirm is not None and confirm != new_password:
        return jsonify(error="两次输入的新密码不一致"), 400
    code_ok, code_error = _verify_email_code(email, code, "reset")
    if not code_ok:
        return jsonify(error=code_error), 400

    if not database.update_user_password(user["id"], generate_password_hash(new_password)):
        return jsonify(error="用户不存在"), 404
    database.clear_login_failures(email)
    return jsonify(ok=True, message="密码已重置，请用新密码登录")


@app.route("/api/auth/profile", methods=["PUT"])
@login_required
def auth_update_profile():
    """改昵称（侧边栏展示用）与手机号（v0.15 个人中心绑定）。

    只有请求体里出现的字段才会被写入：没传 nickname 就不动昵称，
    这样前端只传 phone 时不会被顺带改回邮箱前缀。
    """
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400

    uid = g.current_user["id"]
    touched = False
    user = None

    if "nickname" in data:
        nickname = data.get("nickname") if isinstance(data.get("nickname"), str) else ""
        if len(nickname.strip()) > 20:
            return jsonify(error="昵称最多 20 个字"), 400
        user = database.update_user_nickname(uid, nickname)
        if user is None:
            return jsonify(error="用户不存在"), 404
        touched = True

    if "phone" in data:
        phone, phone_error = _normalize_phone(data.get("phone"))
        if phone_error:
            return jsonify(error=phone_error), 400
        user = database.update_user_phone(uid, phone)
        if user is None:
            return jsonify(error="用户不存在"), 404
        touched = True

    if not touched:
        return jsonify(error="没有需要更新的字段"), 400
    return jsonify(user=_public_user(user))


@app.route("/api/auth/avatar", methods=["PUT"])
@login_required
def auth_update_avatar():
    """个人中心上传头像：先调 /api/upload 拿到 URL，再把 URL 记到当前用户。"""
    data = request.get_json(silent=True) or {}
    url = data.get("avatar") if isinstance(data.get("avatar"), str) else ""
    url = url.strip()
    if url and not url.startswith("/static/uploads/"):
        return jsonify(error="头像地址不合法"), 400
    user = database.update_user_avatar(g.current_user["id"], url)
    if user is None:
        return jsonify(error="用户不存在"), 404
    return jsonify(user=_public_user(user))


@app.route("/api/auth/avatar/upload", methods=["POST"])
@login_required
def auth_upload_avatar():
    """个人中心直接上传头像；不走受后台访问密码保护的 /api/upload。"""
    old_avatar = (g.current_user or {}).get("avatar") or ""
    url, error = _save_avatar_image(request.files.get("file"))
    if error:
        return jsonify(error=error), 400
    user = database.update_user_avatar(g.current_user["id"], url)
    if user is None:
        return jsonify(error="用户不存在"), 404
    # 上传成功后再清理旧头像文件，避免删了旧文件新文件却没落库
    if old_avatar and old_avatar != url:
        _delete_avatar_file(old_avatar)
    return jsonify(url=url, user=_public_user(user)), 201


@app.route("/api/auth/me", methods=["GET"])
@login_required
def auth_me():
    """当前登录用户信息；前端路由守卫用它验 Token 是否还有效。

    v0.14.2：补 is_admin 字段，让并行前端的 check-identity 降级分支
    也能识别「新增的管理员」，不必只在 uid=1 时才放行后台。
    """
    user = _public_user(g.current_user)
    user["is_admin"] = bool(database.is_admin(user.get("id")))
    return jsonify(user=user)


@app.route("/api/auth/sms-login", methods=["POST"])
def auth_sms_login():
    """短信登录占位：接口先占住，等接短信服务商后再实现。"""
    return jsonify(error="短信登录即将上线，先用邮箱密码登录", code="not_implemented"), 501


# ---------------- v0.15.4：主题跨设备同步 + 历史登录设备 ----------------
#
# 主题存 app_settings 的 user_theme:<uid>，设备存 login_device:<uid>:<指纹16位>，
# 零 DDL（见 database.py 同名区块）。设备解析只输出中文短名，响应里绝不带
# IP / 经纬度 / UA 原文 / token —— 隐私口径写死在这里，前端拿不到原始信息。

# 城市靠 ip2region 离线库；xdb 缺失、库没装、查询报错一律降级「未知地区」，
# 绝不抛错、绝不影响登录（任务书里的硬性降级要求）。
IP2REGION_XDB_PATH = os.environ.get("ZHZ_IP2REGION_XDB") or os.path.join(
    BASE_DIR, "data", "ip2region.xdb"
)
_IP2REGION_STATE = {"loaded": False, "searcher": None}
_IP2REGION_LOCK = threading.Lock()


def _strip_ip(raw):
    """归一化 IP：去掉方括号、端口、%zone 与 IPv6 映射前缀 ::ffff:。"""
    text = str(raw or "").strip()
    if not text or text.lower() == "unknown":
        return ""
    if text.startswith("["):
        end = text.find("]")
        if end > 0:
            text = text[1:end]
    elif text.count(":") == 1:
        # nginx 有时写 1.2.3.4:5678，只留主机部分
        host, _, port = text.partition(":")
        if port.isdigit():
            text = host
    text = text.split("%", 1)[0]
    if text.lower().startswith("::ffff:"):
        text = text[7:]
    return text


def _client_ip():
    """真实 IP：X-Forwarded-For 首个 > X-Real-IP > request.remote_addr。"""
    forwarded = request.headers.get("X-Forwarded-For") or ""
    for part in forwarded.split(","):
        candidate = _strip_ip(part)
        if candidate:
            return candidate
    return _strip_ip(request.headers.get("X-Real-IP")) or _strip_ip(
        request.remote_addr
    )


def _is_internal_ip(ip):
    """内网 / 回环 / 链路本地 / 保留地址：这些查离线库没有意义，直接算「本机」。"""
    try:
        addr = ipaddress.ip_address(ip)
    except ValueError:
        return False
    return bool(
        addr.is_private
        or addr.is_loopback
        or addr.is_link_local
        or addr.is_reserved
        or addr.is_unspecified
    )


def _build_ip2region_searcher(xdb_path):
    """兼容两种绑定：py-ip2region 的 Searcher(version, path, ...) 与老版 BtreeSearcher(path)。

    任何一步失败都返回 None，由调用方降级成「未知地区」，这里绝不向登录链路抛错。
    """
    modules = []
    for module_name in ("ip2region.searcher", "ip2region.util", "ip2region"):
        try:
            modules.append(importlib.import_module(module_name))
        except Exception:
            continue
    if not modules:
        return None

    version = None
    try:
        util_mod = importlib.import_module("ip2region.util")
        version = util_mod.version_from_header(util_mod.load_header_from_file(xdb_path))
    except Exception:
        version = None

    for module in modules:
        for attr in ("Searcher", "BtreeSearcher", "MemorySearcher", "ContentSearcher"):
            factory = getattr(module, attr, None)
            if factory is None:
                continue
            if version is not None:
                try:
                    return factory(version, xdb_path, None, None)
                except Exception:
                    pass
            try:
                return factory(xdb_path)
            except Exception:
                continue
    return None


def _load_ip2region_searcher():
    """惰性加载 + 进程内缓存；xdb 不在就直接返回 None（不重试、不阻塞请求）。"""
    if _IP2REGION_STATE["loaded"]:
        return _IP2REGION_STATE["searcher"]
    with _IP2REGION_LOCK:
        if not _IP2REGION_STATE["loaded"]:
            searcher = None
            try:
                if os.path.isfile(IP2REGION_XDB_PATH):
                    searcher = _build_ip2region_searcher(IP2REGION_XDB_PATH)
                else:
                    app.logger.warning(
                        "[v0.15.4][ip2region][降级] 缺少离线库 %s，城市回退「未知地区」",
                        IP2REGION_XDB_PATH,
                    )
            except Exception as exc:
                app.logger.warning("[v0.15.4][ip2region][降级] %s", exc)
                searcher = None
            _IP2REGION_STATE["searcher"] = searcher
            _IP2REGION_STATE["loaded"] = True
    return _IP2REGION_STATE["searcher"]


def _ip2region_city(ip):
    """查城市短名；查不到 / 库异常返回空串，由 _ip_to_city 统一兜底。"""
    searcher = _load_ip2region_searcher()
    if searcher is None:
        return ""
    try:
        region = searcher.search(ip)
    except Exception as exc:
        app.logger.warning("[v0.15.4][ip2region][查询失败] %s: %s", ip, exc)
        return ""
    if isinstance(region, dict):
        region = region.get("region") or ""
    text = str(region or "")
    if "|" not in text:
        return ""
    # ip2region 有两种五段格式，靠第 2 段区分：
    #   v2：中国|0|广东省|东莞市|电信      → 省在第 3 段、市在第 4 段
    #   v3：中国|江苏省|南京市|0|CN        → 省在第 2 段、市在第 3 段（ISP 后置，第 5 段是国家码）
    parts = [part.strip() for part in text.split("|")]
    if len(parts) > 3 and parts[1] not in ("", "0"):
        province = parts[1]
        city = parts[2]
    else:
        province = parts[2] if len(parts) > 2 else ""
        city = parts[3] if len(parts) > 3 else ""
    name = city if city and city != "0" else province
    if not name or name == "0":
        name = parts[0] if parts and parts[0] != "0" else ""
    if name.endswith("市"):
        name = name[:-1]
    return name


def _ip_to_city(raw_ip):
    """IP → 中文城市：内网「本机」，查不到「未知地区」（永不抛错）。"""
    ip = _strip_ip(raw_ip)
    if not ip:
        return "未知地区"
    if _is_internal_ip(ip):
        return "本机"
    return _ip2region_city(ip) or "未知地区"


def _parse_user_agent(ua):
    """UA → (中文设备短名, 中文浏览器短名)。原文不落库、不回传。"""
    lowered = str(ua or "").lower()
    if "iphone" in lowered or "ipod" in lowered:
        device = "iPhone"
    elif "ipad" in lowered:
        device = "iPad"
    elif "android" in lowered:
        device = "Android 手机"
    elif "windows" in lowered:
        device = "Windows 电脑"
    elif "macintosh" in lowered or "mac os x" in lowered:
        device = "Mac 电脑"
    else:
        device = "未知设备"

    # Edge 的 UA 也含 Chrome/ 与 Safari/，必须从最具体往后判
    if "edg/" in lowered or "edga/" in lowered or "edgios/" in lowered:
        browser = "Edge"
    elif "chrome/" in lowered or "crios/" in lowered:
        browser = "Chrome"
    elif "firefox/" in lowered or "fxios/" in lowered:
        browser = "Firefox"
    elif "safari/" in lowered:
        browser = "Safari"
    else:
        browser = "未知浏览器"
    return device, browser


def _record_login_device(uid):
    """登录成功时记一条设备记录；任何异常只打日志，绝不影响登录。"""
    try:
        device, browser = _parse_user_agent(request.headers.get("User-Agent"))
        city = _ip_to_city(_client_ip())
        database.record_login_device(uid, device, browser, city)
    except Exception as exc:
        app.logger.warning("[v0.15.4][登录设备记录][跳过] uid=%s: %s", uid, exc)


@app.route("/api/user/theme", methods=["GET"])
@login_required
def user_get_theme():
    """读当前账号的主题（跨设备同步）；未设置返回 classic + light。"""
    return jsonify(database.get_user_theme(g.current_user["id"]))


@app.route("/api/user/theme", methods=["PUT"])
@login_required
def user_update_theme():
    """写主题：skin / mode 必须在枚举内，否则 400；只传一个时另一个保持不变。"""
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400

    current = database.get_user_theme(g.current_user["id"])
    skin = data.get("skin", current["skin"])
    mode = data.get("mode", current["mode"])
    if not isinstance(skin, str) or skin not in database.THEME_SKINS:
        return jsonify(
            error="skin 只能是 " + " / ".join(database.THEME_SKINS)
        ), 400
    if not isinstance(mode, str) or mode not in database.THEME_MODES:
        return jsonify(
            error="mode 只能是 " + " / ".join(database.THEME_MODES)
        ), 400

    database.set_user_theme(g.current_user["id"], skin, mode)
    return jsonify(ok=True)


@app.route("/api/user/login-devices", methods=["GET"])
@login_required
def user_login_devices():
    """历史登录设备：按 last_at 倒序、最多 10 条；id 是 key 里的 16 位指纹段。"""
    return jsonify(devices=database.list_login_devices(g.current_user["id"]))


@app.route("/api/user/login-devices/<path:device_id>", methods=["DELETE"])
@login_required
def user_delete_login_device(device_id):
    """退出指定设备：只删当前 uid 名下的记录（越权自然落到 404）。

    `<path:...>` 是为了让带斜杠的畸形 id（如 ../../etc）也能进到校验分支拿到 400，
    而不是被路由层丢成 404；校验通过后 key 仍由 uid + id 拼成，SQL 全程用占位符。
    """
    if not database.is_valid_login_device_id(device_id):
        return jsonify(error="设备 ID 不合法"), 400
    deleted = database.delete_login_device(g.current_user["id"], device_id)
    if not deleted:
        return jsonify(error="设备不存在"), 404
    return jsonify(ok=True)


def _parse_datetime(value):
    """把请求里的日期时间统一成「YYYY-MM-DD HH:MM」，返回 (字符串, 错误信息)。"""
    if value is None or (isinstance(value, str) and not value.strip()):
        return datetime.datetime.now().strftime("%Y-%m-%d %H:%M"), None

    if not isinstance(value, str):
        return None, "date 必须是字符串"

    text = value.strip()

    # 只有日期：补 00:00
    if len(text) == 10:
        try:
            parsed = datetime.datetime.strptime(text, "%Y-%m-%d")
        except ValueError:
            return None, "date 不是合法日期，应形如 2026-10-26"
        return parsed.strftime("%Y-%m-%d %H:%M"), None

    # 带时间：四种常见写法都收，统一输出成「空格 + 到分钟」
    for fmt in ("%Y-%m-%d %H:%M", "%Y-%m-%dT%H:%M", "%Y-%m-%d %H:%M:%S", "%Y-%m-%dT%H:%M:%S"):
        try:
            parsed = datetime.datetime.strptime(text, fmt)
        except ValueError:
            continue
        return parsed.strftime("%Y-%m-%d %H:%M"), None

    return None, "date 格式必须是 YYYY-MM-DD HH:MM（或只给 YYYY-MM-DD）"


def _resolve_category(data):
    """把请求里的分类解析成 (分类名, category_id, 错误响应)。

    两种写法都收：
    - 传 category_id：以分类表为准，名字由后端填（推荐，前端选二级分类时用这个）
    - 只传 category 文本：兼容老前端；分类表里没有这个名字就自动建成一级分类
    """
    category_id = data.get("category_id")
    if category_id is not None:
        # bool 是 int 的子类，先排掉 True/False
        if isinstance(category_id, bool) or not isinstance(category_id, int):
            return None, None, (jsonify(error="category_id 必须是整数"), 400)
        category = database.get_category(category_id)
        if category is None:
            # v0.13.1 A4：get_category 带 user_id 过滤，别人的分类在这里等价于「不存在」
            return None, None, (
                jsonify(error="category_id 对应的分类不存在或不属于当前用户"),
                400,
            )
        return category["name"], category["id"], None

    category = data.get("category")
    if not isinstance(category, str) or not category.strip():
        return None, None, (
            jsonify(error="category 必须是非空字符串，或者改传 category_id"),
            400,
        )
    category = database.ensure_category(
        category.strip(), "income" if data.get("type") == "income" else "expense"
    )
    return category["name"], category["id"], None


def _parse_formula(value):
    """公式只做留存（结果由前端用 math.js 算好后一起提交），这里只校验类型和长度。"""
    if value is None or (isinstance(value, str) and not value.strip()):
        return "", None
    if not isinstance(value, str):
        return None, "formula 必须是字符串"
    text = value.strip()
    if len(text) > database.MAX_FORMULA_LENGTH:
        return None, "formula 最多 %d 个字符" % database.MAX_FORMULA_LENGTH
    return text, None


def _parse_record(data):
    """把请求体校验成一份干净的记录字段。POST 和 PUT 共用这一份规则。

    三种类型走不同分支：
    - expense / income：必须有分类（category_id 或 category 文本二选一）
    - transfer：不要分类，必须有 to_account 和 fee，金额从转出账户扣「金额 + 手续费」
    """
    # 客户端必须带 Content-Type: application/json，否则这里拿到的是 None
    if not isinstance(data, dict):
        return None, (jsonify(error="请求体必须是 JSON 对象"), 400)

    amount = data.get("amount")
    # bool 是 int 的子类，先单独排掉 True/False，否则 isinstance 检查会放过它
    if isinstance(amount, bool) or not isinstance(amount, (int, float)) or amount <= 0:
        return None, (jsonify(error="amount 必须是大于 0 的数字"), 400)

    # 类型只认这三种，其他一律拒绝，不猜
    record_type = data.get("type", database.DEFAULT_TYPE)
    if record_type not in database.RECORD_TYPES:
        return None, (
            jsonify(error="type 只能是 expense / income / transfer"),
            400,
        )

    # 账户允许自定义，前端不传时给默认值"现金"；转账时它就是转出账户
    account = (data.get("account") or database.DEFAULT_ACCOUNT).strip()

    formula, formula_error = _parse_formula(data.get("formula"))
    if formula_error is not None:
        return None, (jsonify(error=formula_error), 400)

    fee = 0
    to_account = ""
    if record_type == "transfer":
        to_account = (data.get("to_account") or "").strip()
        if not to_account:
            return None, (jsonify(error="转账必须指定 to_account（转入账户）"), 400)
        if to_account == account:
            return None, (jsonify(error="转出账户和转入账户不能相同"), 400)

        raw_fee = data.get("fee", 0)
        # 手续费可以不传（默认 0），传了就必须是不小于 0 的数字，负数等于反向偷钱
        if isinstance(raw_fee, bool) or not isinstance(raw_fee, (int, float)) or raw_fee < 0:
            return None, (jsonify(error="fee 必须是不小于 0 的数字"), 400)
        fee = round(float(raw_fee), 2)

        # 转账没有分类概念，固定存「转账」且不挂任何分类 id
        category, category_id = database.TRANSFER_CATEGORY, None
    else:
        category, category_id, error = _resolve_category(data)
        if error is not None:
            return None, error

    # 时间精确到分钟：老前端只给日期也能收，统一成 2026-10-26 14:30 这种形态
    date, date_error = _parse_datetime(data.get("date"))
    if date_error is not None:
        return None, (jsonify(error=date_error), 400)

    payload = {
        "amount": amount,
        "category": category,
        "category_id": category_id,
        "note": (data.get("note") or "").strip(),
        "date": date,
        "account": account,
        "type": record_type,
        "formula": formula,
        "to_account": to_account,
        "fee": fee,
    }
    # v0.16.21：两个新字段一律收口成合法值再往下传。
    # 非法 exclude_from_stats 落 0（正常计入）、非法 source 落 manual；
    # 不因为前端传脏数据让「手动账单」误显示 AI 纠错，也不让统计被绕过。
    payload["exclude_from_stats"] = 1 if data.get("exclude_from_stats") in (
        1, True, "1", "true", "True", "on"
    ) else 0
    payload["source"] = (
        data.get("source") if data.get("source") in database.RECORD_SOURCES
        else database.DEFAULT_RECORD_SOURCE
    )
    # v0.16.31：币种显式传了才校验；不传时由 database.add_record 取账户原币自动继承。
    # 非法值一律 400，绝不静默写成 CNY（用户会以为自己记的是美元）。
    if "currency" in data and data.get("currency") not in (None, ""):
        code = exchange_service.normalize_code(data.get("currency"))
        if code is None or not exchange_service.is_supported(code):
            return None, (jsonify(error="currency 必须是支持的三位 ISO 币种代码"), 400)
        payload["currency"] = code
    return payload, None


@app.route("/", methods=["GET"])
def index():
    """首页路由：返回记账页面，顺便把分类和账户选项注入模板，下拉框不用再发一次请求。"""
    return render_template(
        "index.html",
        # 旧模板只吃「名字列表」，这里仍然给一级分类名，保证 v0.04 的页面还能正常打开
        categories=database.get_all_categories(),
        accounts=database.get_all_accounts(),
        today=datetime.date.today().isoformat(),
        # 给前端的 datetime-local 一个默认值，格式正好是它要的「YYYY-MM-DDTHH:MM」
        now=datetime.datetime.now().strftime("%Y-%m-%dT%H:%M"),
    )


@app.route("/health", methods=["GET"])
def health():
    """健康检查路由：给部署平台或监控探针轮询，正常时固定返回 good。"""
    return jsonify(health="good")


@app.route("/api/records", methods=["POST"])
def create_record():
    """接收前端提交的一笔账，写进 SQLite 并联动余额，把入库后的完整记录返回给前端。"""
    raw = request.get_json(silent=True)
    payload, error = _parse_record(raw)
    if error is not None:
        return error

    image_path = ""
    if "image" in raw:
        image = raw["image"]
        if not isinstance(image, str) or not image.startswith("data:image/jpeg;base64,"):
            return jsonify(error="请选择有效的图片附件"), 400
        if len(image) > 2_800_000:
            return jsonify(error="图片附件不能超过 2 MB"), 400
        image_bytes, mime, image_error = _decode_ai_image(image, None)
        if image_error:
            return jsonify(error=image_error), 400
        if not image_bytes.startswith(b"\xff\xd8\xff"):
            return jsonify(error="图片附件格式无效"), 400
        image_path, image_error = _save_ai_image_to_disk(image_bytes, mime)
        if image_error:
            return jsonify(error=image_error), 400

    new_id, error_message = database.add_record(
        payload["amount"],
        payload["category"],
        payload["note"],
        payload["date"],
        payload["account"],
        payload["type"],
        payload["category_id"],
        payload["formula"],
        payload["to_account"],
        payload["fee"],
        exclude_from_stats=payload["exclude_from_stats"],
        source=payload["source"],
        currency=payload.get("currency"),
        image_path=image_path,
    )
    if error_message is not None:
        _remove_saved_image(image_path)
        # 余额不足、账户不存在这类业务校验失败是「参数/状态不对」，400
        return jsonify(error=error_message), 400

    # v0.14.1：新增账单后立刻清缓存（全局 after_request 还会再兜一次）
    cache_ext.invalidate_record_caches()

    # v0.16.31：没显式传币种时，把自动继承到的账户原币回传给前端，响应自描述
    # S1-2：单行 SELECT 取该账户币种（原为扫全量 list_accounts），继承语义不变：
    # 没传 currency → 账户原币（NULL/非法回落 CNY）；传了 → add_record 已按显式值落库，
    # 下面的回传分支根本不会执行。
    if "currency" not in payload:
        payload["currency"] = exchange_service.DEFAULT_CURRENCY
        try:
            payload["currency"] = database.get_account_currency(payload["account"]) or exchange_service.DEFAULT_CURRENCY
        except Exception:  # noqa: BLE001 - 回传字段失败不影响已落库的账目
            pass

    # 201 表示"已创建"
    return jsonify(id=new_id, image_path=image_path, **payload), 201


def _find_or_create_contact(name):
    """借贷按姓名找联系人：已有就直接用，没有就建一个空资料的联系人。

    返回 (联系人, 是否新建, 错误信息)；新建后借贷写库失败要回滚，避免留孤儿。
    """
    name = (name or "").strip()
    if not name:
        return None, False, "借贷对象姓名不能为空"
    for contact in database.list_contacts():
        if contact["name"] == name:
            return contact, False, None
    contact, error = database.create_contact(name)
    if error is not None:
        return None, False, error
    return contact, True, None


# AI 各意图落库成功后的提示语，SSE 的 done 事件与前端 Toast 共用同一套说法
AI_ACTION_MESSAGES = {
    "record": "记账成功",
    "debt": "借贷已记录",
    "add_contact": "联系人已添加",
}

# ---------------- v0.11.4：AI 记忆库 / 补充修改 / 防重 ----------------


def _ai_account_names():
    """库里真实存在的账户名（v0.11.5）：注入 Prompt，并在 AI 返回后做 difflib 纠正。"""
    try:
        return [item["name"] for item in database.list_accounts() if item.get("name")]
    except Exception:  # noqa: BLE001 - 账户读失败不能影响 AI 解析本身
        return []


def _ai_invest_account_names():
    """库里**投资账户**的账户名（v0.13.3）。

    注入 Prompt 让模型在 invest_buy 时正确归属账户，同时回传给前端确认卡做账户下拉；
    没有投资账户时返回空数组（前端据此提示「先去账户管理切换账户类型」）。
    读库失败一律吞掉——AI 解析不该因为账户读不到就整体失败。
    """
    try:
        return [
            item["name"]
            for item in database.list_accounts()
            if item.get("name") and item.get("type") == database.INVESTMENT_ACCOUNT_TYPE
        ]
    except Exception:  # noqa: BLE001 - 账户读失败不能影响 AI 解析本身
        return []


def _ai_contact_names():
    """库里真实存在的联系人姓名，用于借贷/报销对象的模糊匹配。"""
    try:
        return [item["name"] for item in database.list_contacts() if item.get("name")]
    except Exception:  # noqa: BLE001
        return []


def _ensure_ai_account(name):
    """AI 识别出的账户在库里不存在就自动建一个空账户（v0.11.6）。

    返回 (最终账户名, 是否新建)。建户失败不阻断记账，退回默认账户并保持不新建。
    """
    name = (name or "").strip()
    if not name:
        return database.DEFAULT_ACCOUNT, False
    try:
        existing = [item["name"] for item in database.list_accounts() if item.get("name")]
    except Exception:  # noqa: BLE001
        return name, False
    if name in existing:
        return name, False
    try:
        account, error_message = database.create_account(name, database.DEFAULT_GROUP, 0)
    except Exception:  # noqa: BLE001
        return name, False
    if error_message is not None or account is None:
        return name, False
    return name, True


def _memory_hints(text):
    """按用户这次说的话，从 ai_memory 里挑最相关的 3 条当 few-shot（v0.11.5 RAG）。

    读库失败就退化成「没有记忆」，绝不能因为记忆库坏了导致记不了账。
    """
    try:
        return database.search_ai_memories(text, 3)
    except Exception:  # noqa: BLE001
        try:
            return database.list_recent_ai_memories(3)
        except Exception:  # noqa: BLE001
            return []


# ---------------- AI 纠错审计日志（v0.11.5） ----------------

# 审计对比只保留用户看得懂的字段，余额、内部 id 之类的噪音不写进日志
AUDIT_FIELDS = (
    "amount",
    "type",
    "category",
    "account",
    "to_account",
    "fee",
    "date",
    "note",
    "is_reimbursable",
    "reimbursement_contact_name",
)


def _record_snapshot(record):
    """把一条账单裁成审计用的「改前/改后」快照；None 原样返回。"""
    if not record:
        return None
    snapshot = {}
    for key in AUDIT_FIELDS:
        if key in record:
            snapshot[key] = record.get(key)
    return snapshot


def _log_ai_correction(record_id, before, text, source, parsed=None):
    """写一条纠错审计日志；写失败只影响后台展示，不影响已经成功的账单更新。"""
    try:
        fresh = database.get_record(record_id)
    except Exception:  # noqa: BLE001
        fresh = None
    try:
        database.add_ai_correction_log(
            record_id,
            _record_snapshot(before),
            _record_snapshot(fresh),
            original_text=text or "",
            source=source,
            confidence=(parsed or {}).get("confidence"),
            auto_corrected_msg=(parsed or {}).get("auto_corrected_msg") or "",
        )
    except Exception:  # noqa: BLE001
        pass


def _attach_auto_corrected(body, parsed):
    """把模糊纠正结果挂到响应体上，前端据此在气泡里显示灰色小字提示。"""
    if not isinstance(body, dict):
        return body
    body["auto_corrected"] = parsed.get("auto_corrected") or []
    body["auto_corrected_msg"] = parsed.get("auto_corrected_msg") or ""
    return body


def _previous_record(data):
    """取请求里 previous_record_id / record_id 指向的原账单，返回 (账单, 错误信息)。"""
    raw = data.get("previous_record_id", data.get("record_id"))
    if raw in (None, "", 0, "0"):
        return None, None
    try:
        record_id = int(raw)
    except (TypeError, ValueError):
        return None, "previous_record_id 必须是账目 id"
    record = database.get_record(record_id)
    if record is None:
        return None, "原账单不存在（可能已被删除），请刷新后重试"
    return record, None


def _duplicate_candidate(parsed, account="", note="", exclude_id=None):
    """记账前查最近 10 分钟内金额相同、商户相似的账目；命中返回那一条。"""
    if parsed.get("action") != "record":
        return None
    return database.find_recent_duplicate(
        parsed.get("amount"),
        account=account or parsed.get("account") or database.DEFAULT_ACCOUNT,
        note=note if note else (parsed.get("note") or ""),
        exclude_id=exclude_id,
    )


def _duplicate_payload(record, kind, matched_by):
    """构造上传入口的重复确认卡数据（v0.15.2 截图去重）。

    前端 fillDuplicateCompare 直接吃这些字段（amount / merchant / category / account /
    date），并把 summary 贴到弹窗标题上；kind 决定文案与按钮（exact 不给「仍然记账」）。
    """
    amount = record.get("amount")
    try:
        amount_text = "%.2f" % abs(float(amount))
    except (TypeError, ValueError):
        amount_text = "—"
    merchant = (record.get("note") or "").strip() or (record.get("to_account") or "").strip()
    date_text = str(record.get("date") or "")
    month_day = date_text[5:10] if len(date_text) >= 10 else date_text
    who = (" %s" % merchant) if merchant else ""
    if kind == database.DUP_KIND_EXACT:
        summary = "这份截图你 %s 已记过 ¥%s%s（同一个文件）" % (month_day, amount_text, who)
    else:
        summary = "这张你 %s 已记过 ¥%s%s，仍要新建吗？" % (month_day, amount_text, who)
    return {
        "kind": kind,
        "matched_by": matched_by,
        "record_id": record.get("id"),
        "summary": summary,
        "amount": amount,
        "merchant": merchant,
        "note": record.get("note") or "",
        "category": record.get("category") or "",
        "account": record.get("account") or "",
        "date": date_text,
    }


def _apply_ai_correction(previous_record, parsed, text, source="ai"):
    """AI 补充修改原账单（v0.11.5 全量覆盖）：按 AI 返回的完整 JSON 覆盖更新，并回滚/重算余额。

    和 v0.11.4 的区别：
    - AI 这次拿到的是原账单**完整** JSON，要求没提到的字段继承原值、返回完整 JSON；
    - 这里按完整 JSON 做全量 UPDATE（含报销字段），不再只更新分类/金额两三个字段；
    - 余额由 database.update_record 内部「先撤旧账 → 校验新账 → 落新账」保证，
      「微信 → 微信零钱」「30 → 50」时两个账户的余额都会被正确回滚/扣除；
    - 更新前后各拍一张快照写进 ai_correction_log，后台可以看改前/改后对比。
    """
    record_id = previous_record["id"]
    record_type = parsed.get("type") or previous_record.get("type") or database.DEFAULT_TYPE

    amount = parsed.get("amount")
    if amount is None:
        amount = previous_record.get("amount")

    category = parsed.get("category") or previous_record.get("category") or "其他"
    category_id = previous_record.get("category_id")
    if record_type in ("expense", "income"):
        try:
            category_id = database.ensure_category(
                category, "income" if record_type == "income" else "expense"
            )["id"]
        except database.RecordError:
            category_id = None
    else:
        category_id = None

    date = parsed.get("date") or previous_record.get("date")
    note = parsed.get("note")
    if note is None:
        note = previous_record.get("note")
    account, is_new_account = _ensure_ai_account(
        parsed.get("account") or previous_record.get("account") or database.DEFAULT_ACCOUNT
    )
    to_account = parsed.get("to_account")
    if to_account is None:
        to_account = previous_record.get("to_account")
    fee = parsed.get("fee")
    if fee is None:
        fee = previous_record.get("fee") or 0

    # 报销字段：AI 提到就按它的，没提就继承原账单（不允许一句话把报销标记弄丢）
    if "is_reimbursable" in parsed:
        is_reimbursable = bool(parsed.get("is_reimbursable"))
    else:
        is_reimbursable = bool(previous_record.get("is_reimbursable"))
    contact_name = (parsed.get("contact_name") or "").strip()
    if not contact_name:
        contact_name = (previous_record.get("reimbursement_contact_name") or "").strip()
    contact_id = previous_record.get("reimbursement_contact_id")
    warnings = []
    created_contact = None
    if record_type == "expense" and is_reimbursable:
        if contact_name:
            contact, created, error_message = _find_or_create_contact(contact_name)
            if error_message is not None:
                return {"error": error_message}, 400
            if created:
                created_contact = contact
            contact_id = contact["id"]
        elif not contact_id:
            # 想报销但原账单也没报销人：先按普通记账更新，明确告诉用户去补报销人
            is_reimbursable = False
            warnings.append("没有识别到报销人，这笔账先按普通支出处理，可在详情里补设报销人")
    else:
        is_reimbursable = False
        contact_id = None

    updated, error_message = database.update_record(
        record_id,
        amount,
        category,
        note or "",
        date,
        account,
        record_type,
        category_id,
        previous_record.get("formula") or "",
        to_account or "",
        fee or 0,
    )
    if error_message is not None:
        if created_contact is not None:
            database.delete_contact(created_contact["id"])
        return {"error": error_message}, 400
    if not updated:
        if created_contact is not None:
            database.delete_contact(created_contact["id"])
        return {"error": "原账单不存在（可能已被删除）"}, 404

    # 报销是独立的一张表字段，update_record 不碰它，这里单独同步
    try:
        if record_type == "expense" and is_reimbursable and contact_id:
            already = float(previous_record.get("reimbursed_amount") or 0)
            database.set_record_reimbursement(
                record_id,
                True,
                contact_id,
                total_reimbursement=amount,
                reimbursed_amount=min(already, float(amount)),
            )
        else:
            database.set_record_reimbursement(record_id, False)
    except database.RecordError as exc:
        warnings.append("报销信息未更新：%s" % exc)

    # 分类被纠正了就写进记忆库：下次遇到同样说法的商户，AI 会按新分类来
    if (
        record_type in ("expense", "income")
        and (previous_record.get("category") or "") != category
    ):
        try:
            database.add_ai_memory(
                text,
                previous_record.get("category") or "",
                category,
                note="AI 补充修改自动记录",
            )
        except database.RecordError:
            pass

    _log_ai_correction(record_id, previous_record, text, source, parsed)

    fresh = database.get_record(record_id)
    body = {
        "id": record_id,
        "source": "ai",
        "action": "record",
        "updated": True,
        "text": text.strip(),
        "record": fresh,
        "confidence": parsed.get("confidence"),
    }
    body = _attach_auto_corrected(body, parsed)
    if is_new_account:
        body["is_new_account"] = True
        body["new_account_name"] = account
    if warnings:
        body["warnings"] = warnings
    return body, 200


def _ai_record_source(data, default="ai_text"):
    """v0.16.21 AI 记账来源收口。

    文字 / 语音都经 parse_intent 落库，服务端无法凭文本区分，故前端语音入口需在
    请求体显式带 `"source": "ai_voice"`；只认白名单里的 AI 值，manual / 脏值一律
    回落到 default（ai_text），避免把「AI 纠错」按钮误隐藏或伪造截图来源。
    """
    value = (data or {}).get("source")
    return value if value in ("ai_text", "ai_voice", "ai_shot") else default


def _apply_ai_intent(parsed, text, source="ai_text"):
    """把 AI 解析出的意图真正落库，返回 (响应体 dict, HTTP 状态码)。

    /api/records/ai 与 /api/records/ai/stream 共用这一份写库逻辑：
    分类补建、联系人查找/创建、余额联动、失败回滚全部只写一遍，
    保证普通接口与 SSE 流式接口落库行为完全一致。
    unknown 由调用方处理（普通接口返回 400，SSE 推 status=unknown），这里不该收到。

    v0.13.3 保险丝（设计 D10 / §8）：`invest_buy` **绝不在这里写库**。
    投资建仓的唯一入账口是 `POST /api/invest/holdings`（AI 确认卡、手动弹窗、CSV 导入共用）。
    这里拦一道是防止未来有人给 invest_buy 加了分支、或模型吐出意外 action 时，
    钱被按普通账目写进 records —— 那会让「买入 1000」凭空变成一笔支出。
    """
    action = parsed.get("action")

    if action == "invest_buy":
        return {"error": "invest_buy 不在此处写库，请走 POST /api/invest/holdings"}, 400

    if action == "record":
        category = parsed.get("category") or "其他"
        record_type = parsed["type"]

        category_id = None
        if record_type in ("expense", "income"):
            try:
                category_id = database.ensure_category(
                category, "income" if record_type == "income" else "expense"
            )["id"]
            except database.RecordError:
                category_id = None

        # 代买 / 垫付（v0.10）：
        # - 支出 + 有报销人姓名：一并写报销字段（is_reimbursable=1、报销人、应报金额=账目金额）
        # - 支出 + 没提报销人：按普通记录入库（DB is_reimbursable 保持 0），只在响应里带
        #   is_reimbursable=true，让前端提示用户补报销人后再走 PUT /reimbursement 设置
        # - 收入 / 转账不参与报销：set_record_reimbursement 也只允许支出账目
        add_extra = {}
        reimbursement = None
        created_contact = None
        if parsed.get("is_reimbursable") and record_type == "expense":
            contact_name = parsed.get("contact_name") or ""
            if contact_name:
                contact, created, error_message = _find_or_create_contact(contact_name)
                if error_message is not None:
                    return {"error": error_message}, 400
                if created:
                    created_contact = contact
                add_extra = {
                    "is_reimbursable": 1,
                    "reimbursement_contact_id": contact["id"],
                    "reimbursed_amount": 0,
                    "total_reimbursement": parsed["amount"],
                }
                reimbursement = {
                    "is_reimbursable": True,
                    "contact_id": contact["id"],
                    "contact_name": contact["name"],
                    "total_reimbursement": parsed["amount"],
                    "reimbursed_amount": 0,
                }
            else:
                reimbursement = {
                    "is_reimbursable": True,
                    "contact_id": None,
                    "contact_name": "",
                    "total_reimbursement": parsed["amount"],
                    "reimbursed_amount": 0,
                    # pending_contact=true：这笔账已经记下，但还没指定报销人，前端可提示补录
                    "pending_contact": True,
                }

        # v0.11.6：AI 识别出的账户库里没有就自动建户，并在响应里告诉前端
        account_name, is_new_account = _ensure_ai_account(
            parsed.get("account") or database.DEFAULT_ACCOUNT
        )
        new_id, error_message = database.add_record(
            parsed["amount"],
            category,
            parsed.get("note", ""),
            parsed["date"],
            account_name,
            record_type,
            category_id,
            "",
            parsed.get("to_account", ""),
            parsed.get("fee", 0),
            source=_ai_record_source(None, source),
            **add_extra,
        )
        if error_message is not None:
            # 报销人是为了这笔账临时建的，账没写成就不该留下空联系人
            if created_contact is not None:
                database.delete_contact(created_contact["id"])
            return {"error": error_message}, 400

        body = {
            "id": new_id,
            "source": "ai",
            "action": "record",
            "text": text.strip(),
            "record": {key: value for key, value in parsed.items() if key != "action"},
        }
        body = _attach_auto_corrected(body, parsed)
        if is_new_account:
            body["is_new_account"] = True
            body["new_account_name"] = account_name
        if reimbursement is not None:
            body["reimbursement"] = reimbursement
        return body, 201

    if action == "debt":
        contact, created, error_message = _find_or_create_contact(parsed["contact_name"])
        if error_message is not None:
            return {"error": error_message}, 400

        debt, error_message = database.create_debt(
            contact["id"],
            parsed["amount"],
            debt_type=parsed["type"],
            account=parsed.get("account") or database.DEFAULT_ACCOUNT,
            date=parsed["date"],
            status="unpaid",
        )
        if error_message is not None:
            # 联系人是为了这笔借贷临时建的，借贷没写成就不该留下空联系人
            if created:
                database.delete_contact(contact["id"])
            return {"error": error_message}, 400

        return {
            "id": debt["id"],
            "source": "ai",
            "action": "debt",
            "text": text.strip(),
            "contact": contact,
            "debt": debt,
        }, 201

    if action == "add_contact":
        contact, error_message = database.create_contact(
            parsed["name"], parsed["identity"], parsed["phone"], parsed["wechat"]
        )
        if error_message is not None:
            status = 409 if "已存在" in error_message else 400
            return {"error": error_message}, status
        return {
            "id": contact["id"],
            "source": "ai",
            "action": "add_contact",
            "text": text.strip(),
            "contact": contact,
        }, 201

    # 理论上到不了这里；真到了就按听不懂处理，不猜
    return {"error": "AI 无法理解您的指令"}, 400


@app.route("/api/records/ai", methods=["POST"])
def create_record_by_ai():
    """一句话先交给 AI 判断意图（记账 / 借贷 / 加联系人），再按 action 分流写库。

    模型只负责理解与抽字段，金额/类型/日期到本地还会再校验一遍；写库统一走
    _apply_ai_intent，和流式接口 /api/records/ai/stream 用的是同一份逻辑。

    v0.11.4：带 previous_record_id 时是「补充修改原账单」，覆盖更新而不是新建；
    保存前会查 10 分钟内相似账目，命中返回 409，前端确认后带 force=true 重发。
    """
    data = request.get_json(silent=True) or {}
    text = data.get("text")
    if not isinstance(text, str) or not text.strip():
        return jsonify(error="先输入一句话，比如「昨天打车花了 30」"), 400

    previous_record, error_message = _previous_record(data)
    if error_message is not None:
        return jsonify(error=error_message), 400

    try:
        parsed = ai_service.parse_intent(
            text,
            previous_record=previous_record,
            memories=_memory_hints(text),
            accounts=_ai_account_names(),
            contacts=_ai_contact_names(),
            invest_accounts=_ai_invest_account_names(),
        )
    except ai_service.AIServiceError as exc:
        # 密钥失效、网络超时、模型胡说都算上游失败，502 便于前端提示重试
        return jsonify(error=str(exc)), 502

    if parsed["action"] == "unknown":
        return jsonify(error="AI 无法理解您的指令"), 400

    # v0.13.3：投资意图**在路由层就短路**，回 200 + need_confirm，与 SSE 那条字段逐字一致。
    # 前端 SSE 失败时会走 fallbackAiRequest() 打这条非流式接口，而 api() 对非 2xx 直接抛错，
    # 回 400 会让投资指令被吞成「AI 无法理解您的指令」——所以这里必须是 200。
    # 位置：必须在防重之前（_duplicate_candidate 对 invest_buy 会误判），
    # 也必须在 _apply_ai_intent 之前（那里对 invest_buy 是 400 保险丝）。
    if parsed["action"] == "invest_buy":
        parsed["invest_accounts"] = _ai_invest_account_names()
        return (
            jsonify(
                status="need_confirm",
                action="invest_buy",
                msg="请确认建仓信息",
                message="请确认建仓信息",
                parsed=parsed,
                candidates=invest_eastmoney.search_or_fallback(
                    parsed.get("invest_name") or "", 4
                ),
            ),
            200,
        )

    if previous_record is not None:
        body, status = _apply_ai_correction(previous_record, parsed, text)
        return jsonify(body), status

    if not data.get("force"):
        duplicate = _duplicate_candidate(parsed)
        if duplicate is not None:
            return (
                jsonify(
                    duplicate=True,
                    message="10 分钟内有一笔金额相同、商户相似的账目，请先确认是否重复记账",
                    candidate=duplicate,
                    parsed=parsed,
                ),
                409,
            )

    body, status = _apply_ai_intent(parsed, text, _ai_record_source(data))
    if status < 400:
        body["confidence"] = parsed.get("confidence")
        body = _attach_auto_corrected(body, parsed)
    return jsonify(body), status


@app.route("/api/records/ai/stream", methods=["POST"])
def create_record_by_ai_stream():
    """SSE 版的一句话记账：分阶段推流，最后把真实落库结果放进 done 事件。

    和 /api/records/ai 的区别只有「推流提示 + 不再用 HTTP 400 表示听不懂」：
    - unknown 也回 200，推 {"status":"unknown"} 事件
    - 任何异常都推 {"status":"error"} 事件，绝不让流断在半路
    - 写库仍走 _apply_ai_intent，落库字段与普通接口一致
    - v0.11.4：带 previous_record_id 时覆盖更新原账单；命中防重时推 duplicate 事件
    """
    data = request.get_json(silent=True) or {}
    text = data.get("text")
    if not isinstance(text, str) or not text.strip():
        return jsonify(error="先输入一句话，比如「昨天打车花了 30」"), 400

    previous_record, error_message = _previous_record(data)
    if error_message is not None:
        return jsonify(error=error_message), 400
    force = bool(data.get("force"))

    def event(payload):
        # SSE 规定每条事件以空行结束；ensure_ascii=False 让中文在 curl 里可读
        return "data: " + json.dumps(payload, ensure_ascii=False) + "\n\n"

    def generate():
        try:
            yield event({"status": "thinking", "msg": "正在理解您的指令..."})

            try:
                parsed = ai_service.parse_intent(
                    text,
                    previous_record=previous_record,
                    memories=_memory_hints(text),
                    accounts=_ai_account_names(),
                    contacts=_ai_contact_names(),
                    invest_accounts=_ai_invest_account_names(),
                )
            except ai_service.AIServiceError as exc:
                yield event({"status": "error", "action": "unknown", "msg": str(exc), "message": str(exc)})
                return

            action = parsed["action"]
            if action == "unknown":
                # SSE 已经 200 了，听不懂用事件表达，不用 HTTP 400；
                # 同时带 action="unknown" / message，方便前端和 error 事件同一套分支处理
                yield event({
                    "status": "unknown",
                    "action": "unknown",
                    "msg": "AI 无法理解您的指令",
                    "message": "AI 无法理解您的指令",
                })
                return

            # v0.13.3：投资意图**只推确认卡，不落库**（设计 D10）。
            # 必须放在防重分支**之前**：_duplicate_candidate 按「金额 + 商户相似」比对 records，
            # 对 invest_buy 会误判成重复记账，把确认卡整个吞掉。
            # 事件序列与设计 §660 一致：thinking → extracting_amount → resolving_invest → need_confirm
            if action == "invest_buy":
                yield event({"status": "extracting_amount", "msg": "正在识别买入金额..."})
                yield event({"status": "resolving_invest", "msg": "正在匹配标的..."})
                # 账户候选回传给前端确认卡：少了它用户改不了账户，会退化成纯文本展示
                parsed["invest_accounts"] = _ai_invest_account_names()
                yield event({
                    "status": "need_confirm",
                    "action": "invest_buy",
                    "msg": "请确认建仓信息",
                    "message": "请确认建仓信息",
                    "parsed": parsed,
                    "candidates": invest_eastmoney.search_or_fallback(
                        parsed.get("invest_name") or "", 4
                    ),
                })
                return

            # 补充修改原账单：覆盖更新，不再走「新建 + 防重」
            if previous_record is not None:
                yield event({"status": "extracting_amount", "msg": "正在识别修改内容..."})
                yield event({"status": "resolving_category", "msg": "正在匹配分类..."})
                yield event({"status": "saving", "msg": "正在更新原账单..."})
                body, status_code = _apply_ai_correction(previous_record, parsed, text)
                if status_code >= 400:
                    message = body.get("error", "更新失败")
                    yield event({"status": "error", "msg": message, "message": message})
                    return
                yield event(
                    {
                        "status": "done",
                        "action": "record",
                        "updated": True,
                        "message": "已更新原账单",
                        "payload": body,
                        "confidence": parsed.get("confidence"),
                    }
                )
                return

            # 防重复：保存前查最近 10 分钟相似账目，前端弹窗确认后带 force=true 重发
            if not force:
                duplicate = _duplicate_candidate(parsed)
                if duplicate is not None:
                    yield event({
                        "status": "duplicate",
                        "action": action,
                        "message": "10 分钟内有一笔金额相同、商户相似的账目，请先确认",
                        "candidate": duplicate,
                        "parsed": parsed,
                    })
                    return

            # 字段在 parse_intent 里已经本地校验过，这里的分阶段提示对应真实处理顺序：
            # 金额/分类在 _apply_ai_intent 里补建分类时用到，saving 之后才真正写库
            yield event({"status": "extracting_amount", "msg": "正在识别金额..."})
            yield event({"status": "resolving_category", "msg": "正在匹配分类..."})
            yield event({"status": "saving", "msg": "正在保存账目..."})

            body, status_code = _apply_ai_intent(parsed, text, _ai_record_source(data))
            if status_code >= 400:
                message = body.get("error", "保存失败")
                yield event({"status": "error", "msg": message, "message": message})
                return

            body["confidence"] = parsed.get("confidence")
            yield event(
                {
                    "status": "done",
                    "action": action,
                    "message": AI_ACTION_MESSAGES.get(action, "处理完成"),
                    "payload": body,
                    "confidence": parsed.get("confidence"),
                }
            )
        except Exception as exc:  # noqa: BLE001 - 流一旦开始就不能崩，兜底转成 error 事件
            yield event({"status": "error", "msg": str(exc), "message": str(exc)})

    return Response(
        stream_with_context(generate()),
        mimetype="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "X-Accel-Buffering": "no",
            "Connection": "keep-alive",
        },
    )


# ---------------- 截图记账（v0.11）：Base64 图片 -> 视觉模型 -> 落盘 + 入库 ----------------

# 常见图片 MIME 与落盘后缀的对应关系。前端现在上传原图（jpg/png/webp 都可能），
# 识别成功后由 _compress_ai_image 统一压成 JPEG，这里仍保留全量映射做兜底。
AI_IMAGE_MIME_EXTENSIONS = {
    "image/jpeg": ".jpg",
    "image/jpg": ".jpg",
    "image/png": ".png",
    "image/webp": ".webp",
    "image/gif": ".gif",
}


def _decode_ai_image(image_base64, mime):
    """把前端传来的【原图】Base64（可带 dataURL 前缀）解成 (bytes, 真实 MIME, 错误信息)。

    这里只做合法性与 20MB 硬上限校验；5MB 以上只告警不拦截，原图原样交给视觉模型。
    """
    data = image_base64.strip()
    if data.startswith("data:"):
        header, _, data = data.partition(",")
        if ";" in header:
            mime = header[5:].split(";")[0] or mime
    try:
        raw = base64.b64decode(data, validate=False)
    except (ValueError, TypeError):
        return None, mime, "图片数据不是合法的 Base64"
    if not raw:
        return None, mime, "图片内容是空的，请重新选择截图"
    if len(raw) > AI_IMAGE_WARN_BYTES:
        print(
            "[ai_image] 收到原图 %.1fMB（告警线 %.0fMB），继续用原图识别"
            % (len(raw) / 1024.0 / 1024.0, AI_IMAGE_WARN_BYTES / 1024.0 / 1024.0)
        )
    if len(raw) > MAX_UPLOAD_BYTES:
        return None, mime, "图片不能超过 20MB，请裁剪后再试"
    return raw, mime, None


def _compress_ai_image(raw, mime):
    """识别成功后把原图压成 JPEG 展示图，返回 (压缩字节, 用于落盘的 MIME)。

    设计要点：
    - 输入是【原图】（供 AI 识别的那一份），输出是【压缩图】（仅供展示/存储），
      两者字节语义不同，调用方必须先识别成功、再调本函数，压缩失败也绝不回滚账目。
    - 依赖 Pillow（requirements 尚未列入）：模块不可用时返回 (raw, mime) 原样落盘，
      保证功能可用；报告里给出「requirements.txt 增加 Pillow」的依赖建议。
    - 最长边 1600px（比旧前端 800px 更清晰）、JPEG quality 82、RGB 铺白底去透明通道，
      体积通常降到原图的 1/3~1/10，文字在相册放大时仍可读。
    """
    try:
        from PIL import Image
        import io
    except ImportError:
        print("[ai_image] Pillow 未安装，跳过服务端压缩，按原图落盘")
        return raw, mime
    try:
        image = Image.open(io.BytesIO(raw))
        image.load()
        # 透明 PNG/WebP 转 JPEG 前铺白底，避免透明区域变黑块
        if image.mode in ("RGBA", "LA") or (
            image.mode == "P" and "transparency" in image.info
        ):
            background = Image.new("RGB", image.size, (255, 255, 255))
            background.paste(image.convert("RGBA"), mask=image.convert("RGBA").split()[-1])
            image = background
        elif image.mode != "RGB":
            image = image.convert("RGB")
        max_side = 1600
        if max(image.size) > max_side:
            image.thumbnail((max_side, max_side))
        output = io.BytesIO()
        image.save(output, format="JPEG", quality=82, optimize=True)
        compressed = output.getvalue()
        if not compressed or len(compressed) >= len(raw):
            # 压缩没收益（极小图 / 已经是高压缩 JPEG）：原样落盘，避免反而变大
            return raw, mime
        return compressed, "image/jpeg"
    except Exception as error:
        # 压缩失败绝不影响已识别账目，只记录并退回原图
        print("[ai_image] 服务端压缩失败，按原图落盘：%s" % error)
        return raw, mime


def _save_ai_image_to_disk(raw, mime):
    """把【压缩后】的截图字节落盘到 static/uploads/，返回 (访问路径, 错误信息)。

    注意：这里写入的是 _compress_ai_image 的输出（展示图/压缩图），
    不是给视觉模型识别用的原图；原图只存在于请求内存里，不落盘。
    """
    mime = (mime or "").lower()
    if not mime.startswith("image/"):
        return None, "只支持图片文件（jpg / png / webp / gif）"
    extension = AI_IMAGE_MIME_EXTENSIONS.get(mime)
    if extension is None:
        return None, "不支持的图片格式，请用 jpg / png / webp / gif"
    # 时间戳 + 随机串：既能按时间排序，也绝不会撞名互相覆盖
    filename = (
        "shot_"
        + datetime.datetime.now().strftime("%Y%m%d_%H%M%S")
        + "_"
        + uuid.uuid4().hex[:8]
        + extension
    )
    with open(os.path.join(UPLOAD_DIR, filename), "wb") as handle:
        handle.write(raw)
    return "/static/uploads/" + filename, None


def _remove_saved_image(image_path):
    """删除 static/uploads/ 下的截图；只认已知前缀，绝不接受任意路径。

    # TODO(v0.12+): 接入云存档后，这里要同时删除云对象，并改由云端返回永久 URL
    """
    if not image_path or not isinstance(image_path, str):
        return
    prefix = "/static/uploads/"
    if not image_path.startswith(prefix):
        return
    target = os.path.join(UPLOAD_DIR, os.path.basename(image_path))
    if os.path.isfile(target):
        try:
            os.remove(target)
        except OSError:
            # 文件被占用/已被删都不影响数据库状态，下次再清
            pass


@app.route("/api/records/ai/asr", methods=["POST"])
@login_required
def create_record_by_ai_asr():
    """语音转写：multipart 字段 audio -> 只回文字，绝不写库。

    未配置百度 ASR / 调用失败 / 超时 / 入参超限，一律 HTTP 200 返回
    {"ok": false, "fallback": "web_speech", "reason": "..."}，由前端切 Web Speech；
    身份沿用全局 before_request JWT 守卫，uid 只用于元数据日志，不进任何业务数据。
    """
    started = time.perf_counter()
    user = getattr(g, "current_user", None) or {}
    uid = user.get("id") if isinstance(user, dict) else None
    uid = str(uid) if uid is not None else "anon"
    size = 0
    ext = "none"
    ok = False

    def _fallback(reason):
        return jsonify({"ok": False, "fallback": "web_speech", "reason": reason}), 200

    try:
        upload = request.files.get("audio")
        if upload is None:
            return _fallback("未提供音频文件")

        filename = upload.filename or ""
        candidate_ext = os.path.splitext(os.path.basename(filename))[1].lower().lstrip(".")
        if re.fullmatch(r"[a-z0-9]{1,8}", candidate_ext):
            ext = candidate_ext

        raw = upload.read(ASR_MAX_BYTES + 1)
        size = len(raw)
        if not raw:
            return _fallback("音频内容为空")
        if size > ASR_MAX_BYTES:
            return _fallback("音频超过 2MB 限制")
        if size / ASR_BYTES_PER_SECOND > ASR_MAX_SECONDS:
            return _fallback("音频超过 30 秒限制")

        if not ai_service.is_asr_configured():
            return _fallback("ASR 未配置")
        try:
            text = ai_service.transcribe_audio(raw, filename)
        except ai_service.AIServiceError as exc:
            # 异常文案由 ai_service 收口成固定短句，不带堆栈/密钥/上游原文
            return _fallback(str(exc) or "语音识别服务暂时不可用")
        if not text or not text.strip():
            return _fallback("未识别到语音内容")
        ok = True
        return jsonify({"ok": True, "text": text.strip()}), 200
    except Exception:
        # 任何未预期异常都不让这个「增强功能」把主链路打成 500
        return _fallback("语音识别服务暂时不可用")
    finally:
        elapsed_ms = int((time.perf_counter() - started) * 1000)
        # 只记元数据，绝不记音频字节、文件名正文或转写文本（沿用 mascot 纪律）。
        app.logger.info(
            "[asr] uid=%s bytes=%s ext=%s ms=%s ok=%s",
            uid,
            size,
            ext,
            elapsed_ms,
            ok,
        )


@app.route("/api/asr/xunfei", methods=["POST"])
@login_required
def create_record_by_xunfei_asr():
    """讯飞 IAT 语音转写：multipart 字段 audio（16kHz WAV）-> 只回文字，绝不写库。

    身份沿用全局 before_request JWT 守卫 + @login_required 二次确认；
    未配置 / 依赖缺失 / 上游失败 / 超时 / 入参超限，一律 HTTP 200 返回
    {"ok": false, "fallback": "web_speech", "reason": "..."}，由前端无缝切 Web Speech。
    任何异常文案都是固定短句，不带堆栈、签名或密钥；日志只记元数据，不记音频与转写正文。
    """
    started = time.perf_counter()
    user = getattr(g, "current_user", None) or {}
    uid = user.get("id") if isinstance(user, dict) else None
    uid = str(uid) if uid is not None else "anon"
    size = 0
    ext = "none"
    ok = False

    def _fallback(reason):
        return jsonify({"ok": False, "fallback": "web_speech", "reason": reason}), 200

    try:
        upload = request.files.get("audio")
        if upload is None:
            return _fallback("未提供音频文件")

        filename = upload.filename or ""
        candidate_ext = os.path.splitext(os.path.basename(filename))[1].lower().lstrip(".")
        if re.fullmatch(r"[a-z0-9]{1,8}", candidate_ext):
            ext = candidate_ext

        raw = upload.read(ASR_MAX_BYTES + 1)
        size = len(raw)
        if not raw:
            return _fallback("音频内容为空")
        if size > ASR_MAX_BYTES:
            return _fallback("音频超过 2MB 限制")
        if size / ASR_BYTES_PER_SECOND > ASR_MAX_SECONDS:
            return _fallback("音频超过 30 秒限制")

        if not ai_service.is_xunfei_configured():
            return _fallback("讯飞 ASR 未配置或依赖缺失")
        try:
            text = ai_service.transcribe_audio_xunfei(raw)
        except ai_service.AIServiceError as exc:
            # ai_service 已把上游 code/message 脱敏后拼进 reason（凭证串替换为 ***）。
            # 只透出这一个短句，便于用户判断是 key 错、额度用尽还是参数错；
            # 堆栈、签名、URL、音频与转写正文一律不出现。
            return _fallback(str(exc) or "语音识别服务暂时不可用")
        except Exception:
            # 非预期异常：不回显 exc 文案，避免带出 URL / 签名 / 密钥片段
            return _fallback("语音识别服务暂时不可用")
        if not text or not text.strip():
            return _fallback("未识别到语音内容")
        ok = True
        return jsonify({"ok": True, "text": text.strip()}), 200
    except Exception:
        # 增强功能绝不把主链路打成 500
        return _fallback("语音识别服务暂时不可用")
    finally:
        elapsed_ms = int((time.perf_counter() - started) * 1000)
        app.logger.info(
            "[asr-xunfei] uid=%s bytes=%s ext=%s ms=%s ok=%s",
            uid,
            size,
            ext,
            elapsed_ms,
            ok,
        )


@app.route("/api/records/ai/image", methods=["POST"])
def create_record_by_ai_image():
    """截图记账：前端上传的【原图 Base64】-> 视觉模型识别 -> 服务端压缩 -> 压缩图落盘 + 账目入库。

    链路语义：
      1. 前端不再做 Canvas 压缩，直接把原图 File 读成 Base64 上传，保留 dataURL 前缀与原始 MIME；
      2. 本接口把原图原样送 ai_service.parse_image 识别（不提前压缩，保住小字/金额细节）；
      3. 识别成功后再用 _compress_ai_image 生成压缩图，_save_ai_image_to_disk 只落压缩图；
      4. 压缩失败只告警、按原图落盘，绝不回滚已识别的账目。
    成功返回与 /api/records/ai 同构的 201，额外带 image_path，前端据此显示「查看截图」。
    """
    data = request.get_json(silent=True) or {}
    image = data.get("image")
    if not isinstance(image, str) or not image.strip():
        return jsonify(error="没有收到图片，请重新选择截图"), 400

    # Base64 相对原图膨胀约 4/3，先按编码长度粗筛，别把超大图读进内存再报错
    if len(image) > MAX_UPLOAD_BYTES * 2:
        return jsonify(error="图片太大，请重新选择或裁剪后再试"), 413

    mime = data.get("mime") if isinstance(data.get("mime"), str) else None
    raw, mime, error_message = _decode_ai_image(image, mime)
    if error_message is not None:
        return jsonify(error=error_message), 400

    # v0.15.2 去重 L1：原图字节 sha256 命中同 uid 已记过的账目 → 不落盘、不调模型、不建记录。
    # 放在识别之前是刻意的：同一个文件再传一次，没必要再花一次模型调用。
    image_hash = database.image_fingerprint(raw)
    if not data.get("force"):
        hit = database.find_duplicate_record(image_hash=image_hash)
        if hit is not None:
            record, kind, matched_by = hit
            return (
                jsonify(
                    duplicate=_duplicate_payload(record, kind, matched_by),
                    created=False,
                    message="这份截图之前已经记过账了",
                ),
                200,
            )

    try:
        parsed = ai_service.parse_image(
            image,
            mime or ai_service.IMAGE_MIME_FALLBACK,
            memories=_memory_hints(""),
            accounts=_ai_account_names(),
            contacts=_ai_contact_names(),
        )
    except ai_service.AIServiceError as exc:
        # 密钥失效 / 超时 / 模型返回坏 JSON 都算上游失败，502 让前端提示重试
        return jsonify(error=str(exc)), 502

    if parsed["action"] == "unknown":
        return jsonify(error="无法识别该截图，请换一张清晰的账单截图"), 422
    if parsed["action"] != "record":
        # 截图里是借贷/联系人信息：v0.11 只闭环「记账」，明确告知而不是静默丢弃
        return jsonify(
            error="这张截图看起来是借贷或联系人信息，截图记账暂时只支持消费/收入账单"
        ), 422

    # 防重复：跟一句话记账同一套判断，前端确认后带 force=true 重发
    if not data.get("force"):
        # v0.15.2 去重 L2：无单号时用 (金额两位小数, 支付时间到分钟, 商户/对方归一化) 三元组。
        # 命中只报 possible、**默认不写入**，交前端确认后再带 force 重发；绝不静默丢数据。
        hit = database.find_duplicate_record(
            amount=parsed.get("amount"),
            date_text=parsed.get("date") or "",
            counterparty=[
                parsed.get("note"),
                parsed.get("to_account"),
                parsed.get("contact_name"),
            ],
            trade_no=parsed.get("trade_no") or "",
        )
        if hit is not None:
            record, kind, matched_by = hit
            return (
                jsonify(
                    duplicate=_duplicate_payload(record, kind, matched_by),
                    parsed=parsed,
                    created=False,
                    message="这张截图可能已经记过账了，请先确认",
                ),
                200,
            )
        duplicate = _duplicate_candidate(parsed)
        if duplicate is not None:
            return (
                jsonify(
                    duplicate=True,
                    message="10 分钟内有一笔金额相同、商户相似的账目，请先确认是否重复记账",
                    candidate=duplicate,
                    parsed=parsed,
                ),
                409,
            )

    # 识别完成后才压缩：raw 是给视觉模型看的原图，compressed 只用于展示/存储。
    # 放在所有可能 return 4xx 的校验之后，保证「压缩失败不影响账目入库」。
    compressed, mime = _compress_ai_image(raw, mime)

    # 先落盘再入库：图片路径要跟着账目一起写，避免「账记了、图丢了」
    image_path, error_message = _save_ai_image_to_disk(compressed, mime)
    if error_message is not None:
        return jsonify(error=error_message), 400

    text = parsed.get("note") or "截图记账"
    # 截图链路固定 ai_shot：客户端即使传了别的 source 也不采信，防止伪造来源
    body, status = _apply_ai_intent(parsed, text, "ai_shot")
    if status >= 400:
        _remove_saved_image(image_path)
        return jsonify(body), status

    # 账目已写成，再把图片挂上去；挂失败就撤销账目并删图，保持要么都有要么都没有
    if not database.set_record_image(body["id"], image_path):
        database.delete_record(body["id"])
        _remove_saved_image(image_path)
        return jsonify(error="截图保存失败，请重试"), 500

    body["source"] = "ai_image"
    body["image_path"] = image_path
    body["record"]["image_path"] = image_path
    # 相册/详情直接拿这个地址渲染 <img>，前端省一次拼接
    body["record"]["image_url"] = image_path
    body["confidence"] = parsed.get("confidence")
    # v0.15.2 去重指纹：原图 sha256（L1）与交易单号（L2，第二段接入 VISION 后才有值）。
    # 写失败不影响账目（指纹只是加速去重），故只告警。
    if not database.set_record_fingerprint(
        body["id"], image_hash=image_hash, trade_no=str(parsed.get("trade_no") or "")
    ):
        print("[ai_image] 账目 %s 的去重指纹写入未命中，已跳过" % body["id"])
    return jsonify(body), status


@app.route("/api/records/images", methods=["GET"])
def list_record_images():
    """相册列表：所有带截图的账目（金额/分类/时间/图片路径一次给全）。"""
    records = database.list_records_with_images()
    return jsonify(count=len(records), records=records)


@app.route("/api/records/<int:record_id>/image", methods=["DELETE"])
def delete_record_image(record_id):
    """相册里「删除图片」：数据库清空 image_path + 删本地文件，账目本身保留。"""
    record = database.get_record(record_id)
    if record is None:
        return jsonify(error="账目不存在（可能已被删除）"), 404
    image_path = (record.get("image_path") or "").strip()
    if not image_path:
        return jsonify(error="这条账目没有截图"), 404
    if not database.set_record_image(record_id, ""):
        return jsonify(error="图片记录清理失败，请重试"), 500
    _remove_saved_image(image_path)
    return jsonify(removed=True, record_id=record_id)


# ---------------- AI 反馈与记忆库（v0.10） ----------------
# 用户发现 AI 解析错了就记一条反馈，后续可以拿来改 Prompt / 攒样本；
# 页面上的「标记已处理」把 status 从 pending 改成 processed，列表默认看全部。


@app.route("/api/feedback", methods=["POST"])
def create_feedback():
    """记录一条 AI 反馈：raw_text 必填，parsed / corrected 可传对象或 JSON 字符串。

    source 用来区分来源（如 admin / 记账页），不认识的值按普通文本存；
    返回 201 {id}，方便前端拿到新建记录的 id。
    """
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400

    raw_text = data.get("raw_text")
    if not isinstance(raw_text, str) or not raw_text.strip():
        return jsonify(error="raw_text 必须是非空字符串"), 400

    # v0.14.2：兼容前端可能随请求带来的 cc_email（0 关闭 / 1 开启）。
    # 这个接口是 AI 纠错样本，不属于工单，所以只做校验与回显，
    # 真正的抄送开关写入 user_feedback 由 POST /api/user-feedback 完成。
    try:
        cc_email = 1 if int(data.get("cc_email", 0) or 0) == 1 else 0
    except (TypeError, ValueError):
        cc_email = 0

    try:
        feedback = database.add_feedback(
            raw_text,
            parsed_json=data.get("parsed", data.get("parsed_json")),
            corrected_json=data.get("corrected", data.get("corrected_json")),
            source=data.get("source"),
        )
    except database.RecordError as exc:
        return jsonify(error=str(exc)), 400
    return jsonify(id=feedback["id"], cc_email=cc_email), 201


@app.route("/api/feedback", methods=["GET"])
def list_feedback():
    """反馈列表，支持 ?status=pending / processed 筛选；返回 {items, total}。"""
    status = (request.args.get("status") or "").strip()
    if status and status not in database.FEEDBACK_STATUSES:
        return jsonify(error="status 只能是 pending / processed"), 400
    items = database.list_feedback(status or None)
    return jsonify(items=items, total=len(items))


@app.route("/api/feedback/<int:feedback_id>", methods=["PUT"])
def update_feedback(feedback_id):
    """更新反馈状态（body：{"status": "processed"}），成功返回更新后的整条记录。"""
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400

    status = data.get("status")
    if not isinstance(status, str) or not status.strip():
        return jsonify(error="status 必须是非空字符串"), 400

    feedback, error_message = database.update_feedback_status(feedback_id, status)
    if error_message is not None:
        return jsonify(error=error_message), 400
    if feedback is None:
        return jsonify(error="反馈不存在"), 404
    return jsonify(feedback)


@app.route("/api/records/<int:record_id>/correction", methods=["POST"])
def correct_record_category(record_id):
    """详情弹窗【AI 纠错】：把账单分类改成用户选的分类，并记一条 AI 记忆。

    body {"corrected_category": "餐饮", "original_text": "可选原话",
          "raw_category": "可选 AI 原来错的分类", "note": "可选备注"}
    记忆写入 ai_memory，之后解析相似商户时会当 few-shot 带上。
    """
    record = database.get_record(record_id)
    if record is None:
        return jsonify(error="账目不存在（可能已被删除）"), 404
    if (record.get("type") or "") == "transfer":
        return jsonify(error="转账账目没有分类，请直接编辑账单"), 400

    data = request.get_json(silent=True) or {}
    corrected = data.get("corrected_category")
    if not isinstance(corrected, str) or not corrected.strip():
        return jsonify(error="corrected_category 必须是非空字符串"), 400
    corrected = corrected.strip()

    try:
        category = database.ensure_category(
            corrected, "income" if record.get("type") == "income" else "expense"
        )
    except database.RecordError as exc:
        return jsonify(error=str(exc)), 400

    raw_category = data.get("raw_category")
    if not isinstance(raw_category, str) or not raw_category.strip():
        raw_category = record.get("category") or ""
    original_text = data.get("original_text")
    if not isinstance(original_text, str) or not original_text.strip():
        original_text = record.get("note") or ""

    try:
        memory = database.add_ai_memory(
            original_text,
            raw_category,
            category["name"],
            note=(data.get("note") if isinstance(data.get("note"), str) else "") or "详情弹窗 AI 纠错",
        )
    except database.RecordError as exc:
        return jsonify(error=str(exc)), 400

    updated, error_message = database.update_record(
        record_id,
        record["amount"],
        category["name"],
        record.get("note") or "",
        record["date"],
        record.get("account") or database.DEFAULT_ACCOUNT,
        record.get("type") or database.DEFAULT_TYPE,
        category["id"],
        record.get("formula") or "",
        record.get("to_account") or "",
        record.get("fee") or 0,
    )
    if error_message is not None:
        return jsonify(error=error_message), 400
    if not updated:
        return jsonify(error="账目不存在（可能已被删除）"), 404

    _log_ai_correction(
        record_id,
        record,
        original_text,
        "detail",
        {"category": category["name"], "raw_category": raw_category},
    )
    return jsonify(memory=memory, record=database.get_record(record_id))


@app.route("/api/records/<int:record_id>/ai-revise", methods=["POST"])
def revise_record_by_ai(record_id):
    """气泡里继续聊：「改成微信零钱，金额 50」。

    v0.11.5 的多轮纠错彻底方案：
    - 把原账单**完整** JSON 交给 AI，明确要求「未提到的字段继承原值、返回完整 JSON」；
    - 后端按 AI 返回的完整 JSON 全量 UPDATE，账户余额由 update_record 先撤旧账再落新账，
      「微信 -> 微信零钱」时两个账户的余额都会被正确回滚 / 扣除；
    - 和 /correction 的分工：/correction 是详情弹窗里用户直接选标准分类，
      这里是自然语言改任意字段。
    """
    record = database.get_record(record_id)
    if record is None:
        return jsonify(error="账单不存在（可能已被删除）"), 404

    data = request.get_json(silent=True) or {}

    # v0.11.7：详情弹窗的「完整表单」直接走结构化字段，不经自然语言模型；
    # 仍复用 _apply_ai_correction 做全量 UPDATE + 跨账户余额回滚 + 审计日志
    field_keys = ("amount", "category", "account", "note", "date")
    if any(key in data for key in field_keys):
        amount_value = data.get("amount")
        if amount_value in (None, ""):
            amount_value = record.get("amount")
        # 表单金额可能是字符串 / 带逗号的写法，这里统一成数字并拦截非法值，
        # 否则会一路传到余额计算里抛 TypeError（500）
        try:
            amount_value = round(float(str(amount_value).replace(",", "").replace("¥", "").strip()), 2)
        except (TypeError, ValueError):
            return jsonify(error="金额必须是数字"), 400
        if amount_value <= 0:
            return jsonify(error="金额必须大于 0"), 400
        parsed = {
            "action": "record",
            "confidence": None,
            "type": record.get("type") or database.DEFAULT_TYPE,
            "amount": amount_value,
            "category": data.get("category") or record.get("category") or "其他",
            "account": data.get("account") or record.get("account") or database.DEFAULT_ACCOUNT,
            "to_account": data.get("to_account", record.get("to_account") or ""),
            "fee": data.get("fee", record.get("fee") or 0),
            "date": data.get("date") or record.get("date"),
            "note": data.get("note", record.get("note") or ""),
            "is_reimbursable": record.get("is_reimbursable") or False,
            "contact_name": record.get("reimbursement_contact_name") or "",
            "auto_corrected": [],
            "auto_corrected_msg": "",
        }
        account, is_new = _ensure_ai_account(parsed["account"])
        parsed["account"] = account
        text = data.get("text") or (
            "手动修改：%s %s · %s"
            % (parsed["account"], parsed.get("category") or "", parsed.get("note") or "")
        )
        body, status = _apply_ai_correction(record, parsed, text.strip(), source="detail")
        if status >= 400:
            return jsonify(body), status
        body["is_new_account"] = bool(is_new)
        body["new_account_name"] = account if is_new else ""
        return jsonify(body), 200

    text = data.get("text")
    if not isinstance(text, str) or not text.strip():
        return jsonify(error="先说说要改成什么，比如「改成微信零钱，金额 50」"), 400

    try:
        parsed = ai_service.parse_intent(
            text.strip(),
            previous_record=record,
            memories=_memory_hints(text),
            accounts=_ai_account_names(),
            contacts=_ai_contact_names(),
        )
    except ai_service.AIServiceError as exc:
        return jsonify(error=str(exc)), 502

    if parsed["action"] != "record":
        return jsonify(error="没听懂要改成什么，请直接说「改成微信零钱，金额 50」"), 400

    body, status = _apply_ai_correction(record, parsed, text, source="bubble")
    if status >= 400:
        return jsonify(body), status
    return jsonify(body), 200


@app.route("/api/records/duplicate-check", methods=["GET"])
def check_record_duplicate():
    """手工记账保存前的防重预检：?amount=30&account=支付宝&note=滴滴&exclude_id=5

    返回 {duplicate, candidate}；candidate 为最近 10 分钟内金额相同、商户相似的账目。
    前端命中后弹自定义「仍然记账」确认框，确认了再正常 POST /api/records。
    """
    raw_amount = request.args.get("amount", "")
    try:
        amount = round(float(raw_amount), 2)
    except (TypeError, ValueError):
        return jsonify(error="amount 必须是数字"), 400

    raw_exclude = request.args.get("exclude_id", "")
    exclude_id = None
    if raw_exclude not in ("", None):
        try:
            exclude_id = int(raw_exclude)
        except (TypeError, ValueError):
            return jsonify(error="exclude_id 必须是整数"), 400

    candidate = database.find_recent_duplicate(
        amount,
        account=request.args.get("account", ""),
        note=request.args.get("note", ""),
        exclude_id=exclude_id,
    )
    return jsonify(duplicate=candidate is not None, candidate=candidate)


# ---------------- 账单导入（v0.12）：CSV / Excel 解析、去重预览、批量入库 ----------------

IMPORT_MAX_BYTES = 8 * 1024 * 1024
IMPORT_MAX_ROWS = 2000
IMPORT_DUPLICATE_DAYS = 10

# 微信 / 支付宝导出表的表头各自不同，按关键词找列，别写死列序号
IMPORT_TIME_KEYWORDS = ("交易时间", "交易创建时间", "付款时间", "创建时间", "时间")
IMPORT_AMOUNT_KEYWORDS = ("金额(元)", "交易金额", "金额")
IMPORT_MERCHANT_KEYWORDS = ("交易对方", "对方", "商户", "商家", "交易对象")
IMPORT_TYPE_KEYWORDS = ("收/支", "收支", "交易类型", "类型")
IMPORT_NOTE_KEYWORDS = ("商品说明", "商品名称", "商品", "备注")
IMPORT_STATUS_KEYWORDS = ("交易状态", "当前状态", "状态")
IMPORT_PAY_KEYWORDS = ("支付方式", "收/付款方式", "付款方式", "账户")


def _import_pick_column(columns, keywords):
    """按关键词优先级挑列：先找 收/支，再退到 交易类型，避免把「商户消费」当收支。"""
    for keyword in keywords:
        for column in columns:
            if keyword in str(column):
                return column
    return None


def _import_decode_csv(raw):
    """微信导出常见 GBK，支付宝常见 UTF-8；逐个编码试，失败返回 None。"""
    for encoding in ("utf-8-sig", "utf-8", "gb18030", "gbk"):
        try:
            return raw.decode(encoding)
        except UnicodeDecodeError:
            continue
    return None


def _import_dataframe(upload):
    """把上传的 CSV / Excel 读成 DataFrame，返回 (frame, 错误信息)。"""
    import pandas as pd

    filename = upload.filename or ""
    extension = os.path.splitext(filename)[1].lower()
    raw = upload.read()
    if not raw:
        return None, "文件是空的，请重新导出"
    if len(raw) > IMPORT_MAX_BYTES:
        return None, "文件太大了（上限 8MB），请按月导出"

    if extension in (".xlsx", ".xls"):
        try:
            frame = pd.read_excel(io.BytesIO(raw), dtype=str)
        except Exception as exc:  # noqa: BLE001 - 解析失败统一提示
            return None, "Excel 解析失败：%s" % exc
        return frame, None

    text = _import_decode_csv(raw)
    if text is None:
        return None, "无法识别 CSV 编码，请用 UTF-8 或 GBK 重新导出"

    # 微信/支付宝导出的 csv 前面常有几行说明文字，找到真正的表头再交给 pandas
    lines = text.splitlines()
    header_index = 0
    for index, line in enumerate(lines[:40]):
        if "交易时间" in line and ("金额" in line or "收/支" in line):
            header_index = index
            break
    csv_text = "\n".join(lines[header_index:])
    try:
        frame = pd.read_csv(io.StringIO(csv_text), dtype=str, on_bad_lines="skip")
    except Exception as exc:  # noqa: BLE001
        return None, "CSV 解析失败：%s" % exc
    return frame, None


def _import_amount(value):
    """把「¥1,234.50」「1,234.50」这类金额统一成两位小数。"""
    if value is None:
        return None
    # pandas 空单元格是 NaN：float("nan") 不抛错但会写出非法金额，先挡掉
    try:
        if math.isnan(float(value)):
            return None
    except (TypeError, ValueError):
        pass
    text = str(value).replace("¥", "").replace("￥", "").replace(",", "").strip()
    if not text or text in ("-", "/", "--"):
        return None
    try:
        result = round(abs(float(text)), 2)
        return result if math.isfinite(result) else None
    except (TypeError, ValueError):
        return None


def _import_text(value):
    """把 pandas 单元格安全转成字符串：None / NaN / NaT 一律当空串。

    pandas 读 CSV 时缺值单元格是 float('nan')，它是 truthy，
    老写法 `str(value or "")` 会得到字符串 "nan" 写进账目备注——
    生产库曾有 876 条 note='nan' 的脏数据。这里统一挡掉。
    """
    if value is None:
        return ""
    try:
        if math.isnan(float(value)):
            return ""
    except (TypeError, ValueError):
        pass
    text = str(value).strip()
    return "" if text.lower() in ("nan", "nat", "none", "null") else text


def _import_date(value):
    """只保留日期部分（YYYY-MM-DD）；解析不了返回 None。"""
    text = _import_text(value)
    if not text:
        return None
    text = text.replace("/", "-").replace(".", "-").replace("年", "-").replace("月", "-").replace("日", "")
    for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%d %H:%M", "%Y-%m-%d"):
        try:
            return datetime.datetime.strptime(text, fmt).strftime("%Y-%m-%d")
        except ValueError:
            continue
    return None


def _import_type(value):
    """收/支列：收入 → income，支出 → expense，不计收支返回 None。

    预览接口返回的是已归一化的 expense / income，确认时原样再传回来，也要认。
    """
    text = _import_text(value)
    if text in ("expense", "income"):
        return text
    if "收入" in text:
        return "income"
    if "支出" in text:
        return "expense"
    return None


def _import_category(merchant, note):
    """用同义词表给导入流水猜分类，猜不出归「其他」。"""
    text = "%s %s" % (merchant or "", note or "")
    for keyword, category in ai_service.CATEGORY_MAPPING.items():
        if keyword and keyword in text:
            return category
    # 导入最常见的是吃饭：AI 同义词表没覆盖的小店名/菜名，用餐饮关键词兜底
    for keyword in ("面", "饭", "餐", "早餐", "午餐", "晚餐", "夜宵", "烧烤", "火锅", "奶茶", "咖啡"):
        if keyword in text:
            return "餐饮"
    return "其他"


def _import_account(pay_text, accounts):
    """按「支付方式 / 收付款方式」匹配用户自己的账户，匹配不到就用第 1 个账户。"""
    text = _import_text(pay_text)
    for name in sorted(accounts, key=len, reverse=True):
        if name and name in text:
            return name
    for alias, name in (
        ("零钱通", "微信"),
        ("零钱", "微信"),
        ("微信", "微信"),
        ("余额宝", "余额宝"),
        ("余额", "支付宝"),
        ("支付宝", "支付宝"),
        ("银行", "银行卡"),
    ):
        if alias in text and (name in accounts or not accounts):
            return name
    return accounts[0] if accounts else database.DEFAULT_ACCOUNT


def _import_similar(left, right):
    """商户相似度：一方包含另一方，或 difflib 相似度 >= 0.6。"""
    left = re.sub(r"\s+", "", left or "")
    right = re.sub(r"\s+", "", right or "")
    if not left or not right:
        return False
    return left in right or right in left or difflib.SequenceMatcher(None, left, right).ratio() >= 0.6


def _import_recent_records():
    """取当前用户最近 10 天的账目，用于导入去重。"""
    cutoff = (datetime.datetime.now() - datetime.timedelta(days=IMPORT_DUPLICATE_DAYS)).strftime("%Y-%m-%d")
    records = database.list_records()
    return [record for record in records if (record.get("date") or "") >= cutoff]


@app.route("/api/import/parse", methods=["POST"])
@login_required
def import_parse():
    """解析微信/支付宝导出的 CSV / Excel，返回预览数据与重复标记（不写库）。"""
    upload = request.files.get("file")
    if upload is None or not upload.filename:
        return jsonify(error="请选择要导入的 CSV 或 Excel 文件"), 400

    frame, error_message = _import_dataframe(upload)
    if error_message is not None:
        return jsonify(error=error_message), 400
    if frame is None or frame.empty:
        return jsonify(error="文件里没有可解析的流水"), 400

    columns = list(frame.columns)
    time_column = _import_pick_column(columns, IMPORT_TIME_KEYWORDS)
    amount_column = _import_pick_column(columns, IMPORT_AMOUNT_KEYWORDS)
    merchant_column = _import_pick_column(columns, IMPORT_MERCHANT_KEYWORDS)
    type_column = _import_pick_column(columns, IMPORT_TYPE_KEYWORDS)
    note_column = _import_pick_column(columns, IMPORT_NOTE_KEYWORDS)
    status_column = _import_pick_column(columns, IMPORT_STATUS_KEYWORDS)
    pay_column = _import_pick_column(columns, IMPORT_PAY_KEYWORDS)

    if amount_column is None:
        return jsonify(error="没找到金额列，请确认是微信 / 支付宝导出的账单文件"), 400
    if time_column is None:
        return jsonify(error="没找到交易时间列，请确认是微信 / 支付宝导出的账单文件"), 400

    header_text = " ".join(str(item) for item in columns)
    source = "alipay" if ("支付宝" in header_text or "交易号" in header_text) else "wechat"

    accounts = [item["name"] for item in database.list_accounts()]
    recent = _import_recent_records()
    items = []
    skipped = 0

    for _, row in frame.iterrows():
        if len(items) >= IMPORT_MAX_ROWS:
            break
        amount = _import_amount(row.get(amount_column))
        date = _import_date(row.get(time_column))
        record_type = _import_type(row.get(type_column) if type_column else "")
        status = _import_text(row.get(status_column)) if status_column else ""
        merchant = _import_text(row.get(merchant_column)) if merchant_column else ""
        note = _import_text(row.get(note_column)) if note_column else ""

        invalid = (
            amount is None
            or amount <= 0
            or date is None
            or record_type is None
            or "退款" in status
            or "关闭" in status
            or "失败" in status
        )
        if invalid:
            skipped += 1
            continue

        duplicate = None
        for record in recent:
            if abs(float(record.get("amount") or 0) - amount) > 0.005:
                continue
            if (record.get("date") or "")[:10] != date:
                continue
            if _import_similar(merchant or note, record.get("note") or ""):
                duplicate = record
                break

        items.append(
            {
                "date": date,
                "amount": amount,
                "type": record_type,
                "category": _import_category(merchant, note),
                "account": _import_account(row.get(pay_column) if pay_column else "", accounts),
                "note": note or merchant or "导入流水",
                "merchant": merchant,
                "is_duplicate": duplicate is not None,
                "duplicate_id": duplicate.get("id") if duplicate else None,
            }
        )

    duplicate_count = sum(1 for item in items if item["is_duplicate"])
    return jsonify(
        source=source,
        filename=upload.filename,
        total=len(items),
        duplicate_count=duplicate_count,
        skipped=skipped,
        items=items,
    )


@app.route("/api/import/confirm", methods=["POST"])
@login_required
def import_confirm():
    """把预览里勾选的流水批量写进 records，同步账户余额并记录 import_history。"""
    data = request.get_json(silent=True) or {}
    raw_items = data.get("items")
    if not isinstance(raw_items, list) or not raw_items:
        return jsonify(error="没有勾选任何流水"), 400

    source = data.get("source") if data.get("source") in database.IMPORT_SOURCES else "wechat"
    filename = data.get("filename") or ""
    imported = 0
    duplicated = 0
    failed = []

    for index, item in enumerate(raw_items):
        if not isinstance(item, dict):
            failed.append({"index": index, "error": "数据格式不对"})
            continue
        amount = _import_amount(item.get("amount"))
        date = _import_date(item.get("date"))
        record_type = _import_type(item.get("type"))
        if amount is None or amount <= 0 or date is None or record_type is None:
            failed.append({"index": index, "error": "金额 / 日期 / 收支类型不合法"})
            continue
        if item.get("is_duplicate"):
            duplicated += 1
            continue

        category_name = (item.get("category") or "其他").strip()
        try:
            category = database.ensure_category(category_name)
        except database.RecordError:
            category = database.ensure_category("其他")
        account = (item.get("account") or database.DEFAULT_ACCOUNT).strip()
        # 商户 + 商品都写进备注：下次导入同一份账单时，10 天去重能命中商户
        merchant = (item.get("merchant") or "").strip()
        note_text = (item.get("note") or "").strip()
        note = (merchant + " " + note_text).strip() or "导入流水"
        note = note[:200]

        record_id, error_message = database.add_record(
            amount,
            category["name"] if isinstance(category, dict) else category_name,
            note,
            date,
            account,
            record_type,
            category["id"] if isinstance(category, dict) else None,
            "",
            "",
            0,
        )
        if error_message is not None:
            failed.append({"index": index, "error": error_message})
            continue
        imported += 1

    history = database.add_import_history(
        source, len(raw_items), imported, duplicated, filename
    )
    return jsonify(
        imported=imported,
        duplicated=duplicated,
        failed=failed,
        total=len(raw_items),
        history=history,
    )


# ---------------- AI 记忆库管理（v0.11.4，后台 Tab 用） ----------------


@app.route("/api/ai-memory", methods=["GET"])
def list_ai_memory():
    """AI 纠错记忆列表，新的在前；?limit=N 控制条数（1~200）。"""
    raw_limit = request.args.get("limit", "50")
    try:
        limit = int(raw_limit)
    except (TypeError, ValueError):
        return jsonify(error="limit 必须是整数"), 400
    items = database.list_ai_memories(limit)
    return jsonify(items=items, total=len(items))


@app.route("/api/ai-memory", methods=["POST"])
def create_ai_memory():
    """管理端手动补一条纠错记忆（body：corrected_category 必填）。"""
    data = request.get_json(silent=True) or {}
    try:
        memory = database.add_ai_memory(
            data.get("original_text"),
            data.get("raw_category"),
            data.get("corrected_category"),
            note=data.get("note") if isinstance(data.get("note"), str) else "",
        )
    except database.RecordError as exc:
        return jsonify(error=str(exc)), 400
    return jsonify(memory), 201


@app.route("/api/ai-correction-log", methods=["GET"])
def list_ai_correction_log():
    """后台右栏：最近的 AI 纠错审计日志（新的在前），?limit=N 控制条数（1~200）。"""
    raw_limit = request.args.get("limit", "30")
    try:
        limit = int(raw_limit)
    except (TypeError, ValueError):
        return jsonify(error="limit 必须是整数"), 400
    items = database.list_ai_correction_logs(limit)
    return jsonify(items=items, total=len(items))


@app.route("/api/ai-memory/<int:memory_id>", methods=["DELETE"])
def remove_ai_memory(memory_id):
    """删一条纠错记忆；删掉后下次解析就不再带这条 few-shot。"""
    if not database.delete_ai_memory(memory_id):
        return jsonify(error="记忆不存在或已被删除"), 404
    return jsonify(removed=True, id=memory_id)


# ---------------- 品牌吉祥物「账小幽」聊天（v0.16） ----------------

# v0.16.5 安全闸：进程内滑动窗口限流 + 全站并发上限。
# 线上部署是 gunicorn -w 1 --worker-class gthread --threads 4（单进程 4 线程），
# 所以进程内 dict 计数等于全局计数，不需要 Redis；如果哪天改成多 worker，
# 这两处必须换成共享存储（Redis），否则限流会被按 worker 数放大 N 倍。
_MASCOT_RATE = {}  # uid(str) -> [最近 1 小时的请求时间戳]，注意全程持锁访问
_MASCOT_RATE_LOCK = threading.Lock()
_MASCOT_SEM = threading.Semaphore(2)  # 全站最多 2 个聊天并发，护住上游额度与线程池
MASCOT_RATE_PER_MIN = 10
MASCOT_RATE_PER_HOUR = 60
MASCOT_RATE_MAX_KEYS = 2000  # 超过就清理最久没说话的 uid，防止 dict 被刷爆内存


def _mascot_rate_ok(uid):
    """账小幽聊天限流（滑动窗口）：1 分钟 10 次 / 1 小时 60 次，超了返回 False。

    只记时间戳不记内容（无隐私），加锁保证 4 线程下计数不丢。
    """
    key = str(uid)
    now = time.time()
    hour_window = MASCOT_RATE_PER_HOUR
    with _MASCOT_RATE_LOCK:
        stamps = _MASCOT_RATE.get(key) or []
        # 1 小时窗口包含 1 分钟窗口，一次过滤就够，避免数组无限变长
        stamps = [ts for ts in stamps if ts > now - 3600]
        if len(stamps) >= hour_window:
            _MASCOT_RATE[key] = stamps
            return False
        if len([ts for ts in stamps if ts > now - 60]) >= MASCOT_RATE_PER_MIN:
            _MASCOT_RATE[key] = stamps
            return False
        stamps.append(now)
        _MASCOT_RATE[key] = stamps
        if len(_MASCOT_RATE) > MASCOT_RATE_MAX_KEYS:
            # 按最后活跃时间升序，砍掉最旧的那些（正常情况下永远碰不到）
            ordered = sorted(
                _MASCOT_RATE.items(),
                key=lambda pair: pair[1][-1] if pair[1] else 0.0,
            )
            for old_key, _ in ordered[: len(_MASCOT_RATE) - MASCOT_RATE_MAX_KEYS]:
                _MASCOT_RATE.pop(old_key, None)
    return True


# ---------------- Should-3：预算情境白名单拼句（只传聚合结论，不传明细） ----------------
# F7 从 /api/budgets/status 本地算出一句聚合结论后，拆成这 5 个结构化字段传来。
# 后端只认白名单字段，绝不接收自由文本；total.used/remaining/amount、categories[].*金额、
# unbudgeted_used 这些明细分毫不会进 context，更不会进模型。
_MASCOT_BUDGET_KEYS = frozenset(
    {"period", "has_budget", "top_category", "top_pct", "over"}
)
_MASCOT_BUDGET_CATEGORY_RE = re.compile(r"[\u4e00-\u9fa5A-Za-z0-9/]{1,20}")
_MASCOT_BUDGET_USED_RE = re.compile(r"^本月[\u4e00-\u9fa5A-Za-z0-9/]{1,20}预算已用 \d{1,3}%$")
# 超支句带百分比（F8 实测：只给"已超支"不给数字，模型会因为"没有可复述的数字"
# 退回「看不到」模板，所以超支也必须带 pct）
_MASCOT_BUDGET_OVER_RE = re.compile(
    r"^本月[\u4e00-\u9fa5A-Za-z0-9/]{1,20}预算已超支，已用 \d{1,5}%$"
)
_MASCOT_MONEY_CHARS = ("¥", "￥", "元", "万", "千", "块")


def _mascot_budget_context(hint):
    """budget_hint(dict|None) → 单句聚合情境 str；任一校验失败 → None 静默降级。

    三道校验：≤80 字、不含金额符号、匹配白名单模板正则。
    """
    if not isinstance(hint, dict):
        return None
    if hint.get("has_budget") is not True:
        return None

    category = hint.get("top_category")
    pct = hint.get("top_pct")
    over = hint.get("over")

    if not isinstance(category, str):
        return None
    category = category.strip()
    if not (1 <= len(category) <= 20) or not _MASCOT_BUDGET_CATEGORY_RE.fullmatch(category):
        return None
    if isinstance(pct, bool) or not isinstance(pct, (int, float)):
        return None
    if not (0 <= float(pct) <= 10000):  # 同时挡住 NaN/Inf
        return None
    if not isinstance(over, bool):
        return None

    pct_int = int(round(float(pct)))
    # 缺陷2修：前端 total 分支会把 top_category 传成"总预算"/"预算"，直接套
    # "本月%s预算已用" 就拼出"本月总预算预算已用 5%"病句。这里先剥掉分类名尾部
    # 的"预算"，再看剥完是不是"总/空"——是就走总预算话术，否则才补"预算"后缀。
    base = category[:-2] if category.endswith("预算") else category
    head = "本月总预算" if base in ("", "总") else "本月%s预算" % base
    # 缺陷3修：超支只看 pct，不依赖前端/接口的 over 布尔（budgets 接口 pct=500%
    # 时 over 仍可能为 false）。over=True 仍然算超支，作为辅助判据保留。
    is_over = (over is True) or pct_int >= 100
    sentence = head + (
        "已超支，已用 %d%%" % pct_int if is_over else "已用 %d%%" % pct_int
    )

    if len(sentence) > 80:
        return None
    if "预算预算" in sentence:  # 兜底：任何情况下都不允许出现重复"预算"
        return None
    if any(ch in sentence for ch in _MASCOT_MONEY_CHARS):
        return None
    if not (_MASCOT_BUDGET_OVER_RE.fullmatch(sentence) or _MASCOT_BUDGET_USED_RE.fullmatch(sentence)):
        return None
    return sentence


# ---------------- v0.16.9：真实数据事实块（解决 P1「这个没有功能」） ----------------
# 用户问「还有多少预算」，模型只能回「具体预算数字我这边看不到」——因为 prompt 明令
# 不许看账目，且没有任何真实数据喂给它。这里用**现成只读聚合函数**拼一块纯文本事实，
# 作为最后一条 system 注入；prompt 只允许照抄这块里的数字，块外一律不许编。
# 口径红线：不写新 SQL、不改统计口径、不碰 records 写路径；任何异常一律返回 None，
# 整块不发（宁可只聊不答数，也绝不能 500 或把脏数据喂给模型）。
# v0.16.21：事实块加「近 6 个月逐月收支」+「最近 5 笔」后 600 字装不下（实测约 800~950 字），
# 上调到 1200；两条口径必须与 ai_service.MASCOT_FACTS_MAX_CHARS **完全一致**，
# 否则这边拼好的行会被 ai_service 静默截断半句（模型读到半句比读不到更糟）。
_MASCOT_FACTS_MAX_CHARS = 1200  # 与 ai_service.MASCOT_FACTS_MAX_CHARS 同一个口径
# v0.16.21：跨月窗口与明细条数。之前事实块**只有本月**，用户问「前几个月呢」时模型手上
# 一个跨月数字都没有，prompt 又禁止推算 → 只能回「这轮没拿到数据」，看起来像不会用数据。
_MASCOT_MONTHS_WINDOW = 6   # 近 6 个月逐月收支（数据源：insight_api.month_compare_data）
_MASCOT_RECENT_LIMIT = 5    # 最近 N 笔明细（原来是 3 笔）
# v0.16.9 补：前端 localStorage 的月度预算（script.js readBudget()，默认 3000）不可能进
# 数据库（budgets 表线上是空的），但它就印在用户首页那张卡上。不接收它，用户问「还有多少
# 预算」时后端只能诚实说「还没设预算」，而屏幕上是 ¥3,000 / 4% → 第二次判「没有功能」。
_MASCOT_MONTHLY_BUDGET_MAX = 1e9


def _mascot_monthly_budget(raw):
    """校验前端传来的月度预算：0 < x <= 1e9 的有限数字（bool 不算）。非法一律 None，绝不 500。

    "abc" / -5 / true / 1e12 / None / 字符串 "3000" 全部当没传——宁可回落到库里口径，
    也不能因为一个脏参数让整条聊天挂掉，更不能把 1e12 这种数印进事实块。
    """
    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        return None
    try:
        value = float(raw)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(value) or value <= 0 or value > _MASCOT_MONTHLY_BUDGET_MAX:
        return None
    return round(value, 2)


def _mascot_budget_percent(used, limit):
    """已用百分比（整数，四舍五入）；limit<=0 时返回 0，绝不除零。"""
    if not limit or limit <= 0:
        return 0
    return int(round(float(used) / float(limit) * 100))


def _mascot_money(value):
    """金额人话格式：负数带负号、正数 ¥，一律两位小数（与事实块其它行同款）。"""
    try:
        amount = float(value or 0.0)
    except (TypeError, ValueError):
        amount = 0.0
    return ("-¥%.2f" % abs(amount)) if amount < 0 else ("¥%.2f" % amount)


def _mascot_days_left(now=None):
    """本月剩余天数（**含今天**）；最少返回 1，绝不返回 0（下游要做除法，除零必崩）。

    只依赖 datetime（项目没有引入 calendar，不为一行代码加 import）。
    月末最后一天返回 1：用户当天还有一整天可用，说“剩 1 天”比“剩 0 天”准确。
    """
    today = now or datetime.datetime.now()
    next_year = today.year + (1 if today.month == 12 else 0)
    next_month = 1 if today.month == 12 else today.month + 1
    last_day = (
        datetime.date(next_year, next_month, 1) - datetime.timedelta(days=1)
    ).day
    return max(1, last_day - today.day + 1)


def _mascot_months_facts(uid, period, window=_MASCOT_MONTHS_WINDOW):
    """「近 N 个月逐月收支」事实行：**复用 insight_api.month_compare_data**，不写新 SQL。

    为什么必须复用：该函数已经把「只算 income/expense」「排除 transfer」「排除软删」
    「缺月补 0」「按年月升序」全部做对了，自己再写一版 SQL 就等于埋第二种统计口径，
    早晚和「图表」页的数字对不上（用户一比就发现助手在瞎说）。

    返回 (lines, latest)：
      * lines  —— 可直接拼进事实块的行（不含标题）；首行是「有记账记录的月份：区间」，
                  末行是「N 个月合计（完整窗口区间，含 M 个无记录月份）」，
                  两行范围口径**必须同时出现**，避免模型把合计读成只有有数据那几个月。
      * latest —— 最近一个有收支的月份 {"month","income","expense","net"}，本月空账时
                  拿它给一句「最近有记账的月份是 X」，让「本月花了多少」不至于只会回"没记录"。
    数据源异常 / 返回 None / 结构不对 → ([], None)，调用方整段不发（算不出就不发，绝不 500）。
    """
    try:
        user_id = int(uid)
    except (TypeError, ValueError):
        user_id = uid
    try:
        data = insight_api.month_compare_data(user_id, period, window)
    except Exception:
        return [], None
    if not isinstance(data, dict):
        return [], None
    months = data.get("months")
    if not isinstance(months, list) or not months:
        return [], None

    lines = []
    empty = []
    latest = None
    # Y1 P2-2：月份范围必须写死在 facts 里，不能让模型自己从逐月行里猜。
    # 典型歧义：窗口 7~12 月，12 月无记录；逐月行只到 11 月，但合计含 6 个月，
    # 模型就会说「7 月到 11 月总支出 ¥X」——数字对、范围表述却对不上合计口径。
    nonempty_months = []
    window_months = []
    for item in months:
        if not isinstance(item, dict):
            continue
        ym = str(item.get("month") or "")[:7]
        if not ym:
            continue
        window_months.append(ym)
        try:
            income = float(item.get("income") or 0.0)
            expense = float(item.get("expense") or 0.0)
            net = float(item.get("net") or 0.0)
        except (TypeError, ValueError):
            continue
        if income <= 0 and expense <= 0:
            empty.append(ym)
            continue
        nonempty_months.append(ym)
        lines.append(
            "- %s：支出 %s，收入 %s，结余 %s"
            % (ym, _mascot_money(expense), _mascot_money(income), _mascot_money(net))
        )
        latest = {"month": ym, "income": income, "expense": expense, "net": net}

    # 空月份：最多单列 2 行，剩下的折成一句——事实块是 prompt，刷屏反而稀释重点
    for ym in empty[:2]:
        lines.append("- %s：无记录" % ym)
    if len(empty) > 2:
        lines.append("- 另 %d 个月无记录" % (len(empty) - 2))

    if not latest:
        # 整个窗口都没账：只留一句，别把 6 行「无记录」塞进 prompt
        return ["- 近 %d 个月都没有记账记录" % window], None

    def _ym_range(yms):
        """月份列表 → 人话区间；单月只写一个月，空列表写「无」。"""
        if not yms:
            return "无"
        return yms[0] if yms[0] == yms[-1] else "%s ~ %s" % (yms[0], yms[-1])

    # P2-2 核心：有数据的月份范围单独一行，放在逐月明细**前面**，模型第一眼就能看到；
    # 合计那行另外标出它覆盖的完整窗口，避免被读成「7~11 月合计」。
    lines.insert(
        0,
        "- 有记账记录的月份：%s（共 %d 个月）"
        % (_ym_range(nonempty_months), len(nonempty_months)),
    )
    if empty:
        # 让「7~11 月」+「6 个月合计」这组表述在逻辑上自洽：空月金额为 0，
        # 所以按有数据月份说范围、照抄窗口合计数字并不矛盾。
        lines.insert(
            1,
            "- 无记录月份（%s）收支均为 0，不改变下方合计金额"
            % "、".join(empty),
        )
    try:
        total_income = float(data.get("totalIncome") or 0.0)
        total_expense = float(data.get("totalExpense") or 0.0)
    except (TypeError, ValueError):
        total_income = total_expense = 0.0
    lines.append(
        "- %d 个月合计（%s，含 %d 个无记录月份）：支出 %s，收入 %s，结余 %s"
        % (
            int(len(months)),
            _ym_range(window_months),
            len(empty),
            _mascot_money(total_expense),
            _mascot_money(total_income),
            _mascot_money(total_income - total_expense),
        )
    )
    return lines, latest


def _mascot_facts(uid, monthly_budget=None):
    """拼「本轮可用事实」纯文本块；无数据时也返回事实（"- 本月还没有记账记录"）。
    数据源（全部只读）：
      * database.monthly_settlement("YYYY-MM", uid) → income/expense/net/count/categories
      * database.budget_status(uid, "YYYY-MM")     → total.has_budget/pct
      * database.list_records()[:15]               → 最近 5 笔（按 id DESC + 日期兜底排序）
      * insight_api.month_compare_data(uid, 本月, 6) → 近 6 个月逐月收支（v0.16.21 新增）
    monthly_budget：前端 localStorage 里的月度预算（首页卡片上那个数）。有效时它是**第一条**
    预算行（用户心里的"本月预算"就是它）；库里的预算另起一行、标签必须不同，绝不混成一行。
    金额一律 %.2f；异常（表缺失/字段缺失/数据层未就绪）→ 返回 None，绝不 500。
    超长按**行**截断（不切半句），上限见 _MASCOT_FACTS_MAX_CHARS。
    """
    budget_override = _mascot_monthly_budget(monthly_budget)
    try:
        period = datetime.datetime.now().strftime("%Y-%m")
        settlement = database.monthly_settlement(period, uid)
        if not isinstance(settlement, dict):
            return None

        expense = float(settlement.get("expense") or 0.0)
        income = float(settlement.get("income") or 0.0)
        net = float(settlement.get("net") or 0.0)
        count = int(settlement.get("count") or 0)

        # v0.16.21：跨月数据先算好——本月空账时要用 latest 给出「最近有记账的月份」，
        # 否则用户问「本月花了多少」而本月确实没记，模型只能干巴巴回「没有记录」。
        month_lines, latest_month = _mascot_months_facts(uid, period)

        lines = [
            "【本轮可用事实】以下由系统按当前账号实时统计，可直接引用，但不得改写、推算或新增其它数字：",
            "（用户问「本月花了多少/还有多少预算/最近记了什么」时，直接照抄下面相同口径的那条，"
            "不要回答「没拿到数据」）",
        ]
        if count <= 0:
            empty_line = "- 本月(%s)还没有记账记录" % period
            if latest_month and latest_month.get("month") != period:
                empty_line += "（最近有记账的月份是 %s：支出 %s，收入 %s）" % (
                    latest_month["month"],
                    _mascot_money(latest_month["expense"]),
                    _mascot_money(latest_month["income"]),
                )
            lines.append(empty_line)
        else:
            net_text = ("-¥%.2f" % abs(net)) if net < 0 else ("¥%.2f" % net)
            lines.append(
                "- 本月(%s)：支出 ¥%.2f，收入 ¥%.2f，结余 %s，共 %d 笔"
                % (period, expense, income, net_text, count)
            )
            categories = settlement.get("categories") or []
            top = []
            for item in categories:
                if not isinstance(item, dict):
                    continue
                amount = float(item.get("amount") or 0.0)
                if amount <= 0:
                    continue
                top.append(
                    "%s ¥%.2f(%d%%)"
                    % (
                        str(item.get("name") or "未分类")[:12],
                        amount,
                        int(round(float(item.get("pct") or 0.0))),
                    )
                )
                if len(top) >= 3:
                    break
            if top:
                lines.append(
                    "- "
                    + ("本月支出前三：" if len(top) >= 3 else "本月支出分类：")
                    + "、".join(top)
                )

        # ---------------- v0.16.21：近 6 个月逐月收支 ----------------
        # 用户原话「还有这个助手完全不智能」→「前几个月呢」被答成「你去「预算」页看看」。
        # 根因不是 prompt 不听话，而是事实块里**一个跨月数字都没有**，prompt 又禁止推算，
        # 模型只能回「没拿到数据」。这里把跨月数字喂给它，「前几个月/这段时间」就有据可依。
        if month_lines:
            lines.append(
                "【近 %d 个月收支】（跨月对比可直接引用本段：引用上面这些月份的数字**不算推算**，"
                "用户问「前几个月/上个月/这段时间」时不要回「没拿到数据」）" % _MASCOT_MONTHS_WINDOW
            )
            lines.extend(month_lines)

        # 预算：总预算 / 已用 / 剩余三个数都给（都是本服务算出来的真实数），
        # 但不给「够不够/宽不宽裕」这类结论——那是模型该闭嘴的地方（甲令）。
        # v0.16.9 补：首页 localStorage 预算（monthly_budget）优先，且与库里预算分行并列。
        page_budget = None
        try:
            budget = _p2_db.budget_status(uid, period) or {}
            total = budget.get("total") or {}
            if total.get("has_budget"):
                page_budget = {
                    "amount": float(total.get("amount") or 0.0),
                    "used": float(total.get("used") or 0.0),
                    "remaining": float(total.get("remaining") or 0.0),
                    "pct": int(round(float(total.get("pct") or 0.0))),
                }
        except Exception:
            # 预算数据层未就绪 / 表缺失：当没有库预算，绝不 500
            page_budget = None

        if budget_override:
            # 用户心里的"本月预算"= 首页那张卡上的数，必须排第一行
            pct = _mascot_budget_percent(expense, budget_override)
            remaining = round(budget_override - expense, 2)
            if remaining < 0:
                tail = "，已超支，已用 %d%%，超出 ¥%.2f" % (pct, abs(remaining))
            else:
                tail = "，已用 %d%%，还剩 ¥%.2f" % (pct, remaining)
            lines.append(
                "- 本月预算：¥%.2f（用户首页设置），本月已支出 ¥%.2f%s"
                % (budget_override, expense, tail)
            )
            # 库里另有预算且金额不同 → 另起一行，标签必须区分开
            if page_budget and abs(page_budget["amount"] - budget_override) > 0.005:
                lines.append(
                    "- 预算页另设的本月预算：¥%.2f，已用 %d%%，剩余 ¥%.2f"
                    % (page_budget["amount"], page_budget["pct"], page_budget["remaining"])
                )
        elif page_budget:
            tail = (
                "，已超出 ¥%.2f（已超支）" % abs(page_budget["remaining"])
                if (page_budget["remaining"] < 0 or page_budget["pct"] >= 100)
                else "，剩余 ¥%.2f" % page_budget["remaining"]
            )
            lines.append(
                "- 本月总预算：¥%.2f，已用 ¥%.2f（%d%%）%s"
                % (page_budget["amount"], page_budget["used"], page_budget["pct"], tail)
            )
        else:
            # Z2（v0.16.24）：原来是「本月总预算：这个月还没设预算」，和上面「本月预算：¥2000.00」
            # 那种**已设置**的行用了同一个「本月总预算：」前缀，prompt 没法用前缀判断"设没设"，
            # 模型就会把这两条混着说（截图里的自相矛盾）。改成独立标签「预算状态：…」，
            # 前缀只表示状态，不再冒充"已设置的预算金额行"。
            lines.append(
                "- 预算状态：本月没有设置总预算"
                "（用户问预算就直接说“你还没设置本月预算”，别报任何已用百分比、别说“没拿到数据”）"
            )

        # Z2（v0.16.24）：预算节奏 = 剩余 ÷ 本月剩余天数。**必须由后端算进事实块**：
        # 主 prompt 禁止模型自己推算，若不给，模型就只能说“记得合理规划”这种空话，
        # 或者自己除一下算出事实块里没有的数字（验收要求：回复里的每个数字都能对拍）。
        rhythm_remaining = None
        if budget_override:
            rhythm_remaining = round(budget_override - expense, 2)
        elif page_budget:
            rhythm_remaining = float(page_budget["remaining"])
        if rhythm_remaining is not None and rhythm_remaining > 0:
            days_left = _mascot_days_left()
            lines.append(
                "- 预算节奏：本月还剩 %d 天（含今天），剩余 ¥%.2f，平均每天可花 ¥%.2f"
                % (days_left, rhythm_remaining, rhythm_remaining / days_left)
            )

        # 最近 N 笔：list_records 已是本用户 + 未删除 + id DESC，多取几条再按日期排，
        # 保证「最近」= 时间上最近 5 笔（v0.16.21：3 笔 → 5 笔，让「最近记了什么」
        # 「这段时间都花哪了」有据可依）。
        # S1-3：limit 直接下推到 SQL（ORDER BY id DESC LIMIT 60），与原来「全表取再 [:60]」
        # 拿到的是同一批最近记录；后续按日期兜底排序 + 取前 5 笔的逻辑一字不改。
        try:
            recent = list(database.list_records(limit=_MASCOT_RECENT_LIMIT * 12) or [])
            # 列表本来就按 id DESC，这里再按日期兜一层，保证「最近」= 时间上最近
            recent.sort(key=lambda item: str((item or {}).get("date") or ""), reverse=True)

            # Z2（v0.16.24）：「本月记录中的最大一笔」——给「建议类问题」一个具体抓手
            # （“本月最大一笔是 <MM-DD> 的<分类> ¥<金额>”）。数据取自上面**同一批** list_records
            # 结果，不新增 SQL、不改统计口径；只在「本月确实有支出记录」时才加这一行。
            month_max = None
            for record in recent:
                if not isinstance(record, dict):
                    continue
                if str(record.get("type") or "") != "expense":
                    continue
                if not str(record.get("date") or "").startswith(period):
                    continue
                try:
                    amount = float(record.get("amount") or 0.0)
                except (TypeError, ValueError):
                    continue
                if amount > 0 and (month_max is None or amount > month_max["amount"]):
                    month_max = {"amount": amount, "record": record}
            if month_max:
                record = month_max["record"]
                raw_date = str(record.get("date") or "")
                day = raw_date[5:10] if len(raw_date) >= 10 else raw_date
                note = str(record.get("note") or "").strip()[:12]
                lines.append(
                    # Z3 fix2：这一行只收本月的**支出**，把「支出」二字写死，
                    # 免得模型把它当成"最大的一笔（含收入）"。
                    "- 本月记录中的最大一笔支出：%s %s 支出 -¥%.2f%s"
                    % (
                        day or "--",
                        str(record.get("category") or "未分类")[:8],
                        month_max["amount"],
                        (" " + note) if note else "",
                    )
                )

            items = []
            for record in recent[:_MASCOT_RECENT_LIMIT]:
                if not isinstance(record, dict):
                    continue
                raw_date = str(record.get("date") or "")
                day = raw_date[5:10] if len(raw_date) >= 10 else raw_date
                # Z3 fix2（v0.16.31）：原来只给 MM-DD + 一个 +/- 符号，模型据此把
                # 「11-05 工资薪酬 +¥22927.83」（**收入**、**上个月**）说成"本月最大一笔**支出**"
                # （Z4 实测 20 轮中 6 轮，30% 复现率），还基于此给出"制定紧急备用金计划"这类
                # 有害建议。硬校验管不到——数字是真的，只是归属错了。
                # 这里把**年月**和**收支方向文字**直接写进事实块，从源头消除歧义。
                ym = raw_date[:7] if len(raw_date) >= 7 else ""
                rtype = record.get("type")
                direction = "收入" if rtype == "income" else ("转账" if rtype == "transfer" else "支出")
                note = str(record.get("note") or "").strip()[:12]
                items.append(
                    "%s(%s) %s %s ¥%.2f%s"
                    % (
                        ym or "????-??",
                        day or "--",
                        str(record.get("category") or "未分类")[:8],
                        direction,
                        float(record.get("amount") or 0.0),
                        (" " + note) if note else "",
                    )
                )
            if items:
                lines.append(
                    "- 最近 %d 笔（每条格式＝年月(MM-DD) 分类 收支方向 金额 备注；"
                    "**引用时必须连年月和收支方向一起说，不许把收入说成支出、不许把非本月记录说成“本月”**）："
                    % _MASCOT_RECENT_LIMIT
                    + "；".join(items)
                )
        except Exception:
            pass

        block = "\n".join(lines).strip()
        if not block:
            return None
        # Z2（v0.16.24）：「只许引用上面的数字」压成**最后一行**。
        # 为什么放最后：模型对最后一条 system 的服从度最高（v0.16.9 就是按这个规律排的事实块），
        # 而“别自己造目标金额”是最容易失守的一条——实测会写出“每天控制在 ¥40 以内”
        # （40 在事实块里根本没有）。这一行必须留到截断**之后**再拼，保证它永远不会被切掉。
        tail_rule = (
            "【硬约束】回复里出现的每个金额/百分比都必须是上面出现过的数："
            "不许自己加减乘除、不许取整换数、不许编目标金额或“能省下多少钱”。"
        )
        budget_chars = _MASCOT_FACTS_MAX_CHARS - len(tail_rule) - 1
        if len(block) > budget_chars:
            # 按行截断，绝不把某一行切成半句（半句金额比没有金额更能误导模型）
            kept = []
            used = 0
            for line in block.split("\n"):
                if used + len(line) + 1 > budget_chars:
                    break
                kept.append(line)
                used += len(line) + 1
            block = "\n".join(kept).strip()
        block = block + "\n" + tail_rule
        return block or None
    except Exception:
        # 事实块是「加分项」不是「必需品」：任何异常都静默降级成「本轮无事实」
        return None


def _mascot_budget_question(text):
    """这句话是否在问预算（本地正则，0 延迟）。只有问预算才发甲令。"""
    return isinstance(text, str) and bool(_MASCOT_BUDGET_QUESTION.search(text))


# ---------------- v0.16.24（Z2）：追问口令（「还有吗/再给点」必须换角度） ----------------
# 只靠主 prompt 写“不许重复上一轮角度”，实测模型仍会重讲同一类（占比最高那条）。
# 这里用**确定性正则**把「上一轮已经用过哪个角度」算出来，作为最后一条 system 发下去：
# 模型不用自己回翻历史，只需从「还没用过的角度」里挑一个，稳定性高得多。
_MASCOT_FOLLOWUP_RE = re.compile(
    r"还有(?:吗|么|没有|别的|其他|啥|什么)|再来(?:点|条|几个|一些)|再给(?:点|条|些|几)|"
    r"更多的?建议|别的建议|其他建议|继续|接着来|换点|就这些"
)
# 建议角度：(名字, 判定正则)。判定只扫历史里的 assistant 回复，命中即算用过。
_MASCOT_ANGLE_RULES = (
    # 判定要宽一点：“餐饮占了本月支出的54%” 这种说法里没有“占比”二字，但确实是分类角度。
    # Z3：但「分类」二字太宽——“记录更详细的支出分类”这种下一步建议的套话会被误判成用过
    # 分类占比，所以要求它附近必须出现金额/百分比数字。
    ("分类占比", re.compile(
        r"占比|占[^。！？]{0,20}\d{1,3}\s*%|占[^。！？]{0,12}支出|前三|花在哪|"
        r"分类[^。！？]{0,15}[¥￥\d]|[¥￥\d][^。！？]{0,15}分类"
    )),
    # Z3：同样去掉裸「趋势」——“查看更详细的支出趋势”是套话，不是环比；只认带方向的。
    ("环比上月", re.compile(
        r"上月|上个月|环比|比上|对比|前几个月|逐月|几个月|"
        r"下降趋势|上升趋势|上涨趋势|走低趋势|"
        r"(?:\d{1,2}|上个|上)月[^。！？]{0,10}(?:降到|降了|涨了|升到|比|少于|多于)"
    )),
    # Z3（v0.16.31）：「每天」必须紧跟着数字才算日均预算角度。原来的 r"每天|日均|平摊|一天"
    # 会把“多记几天账，我就能看出每天的走势”这种**下一步建议的套话**误判成"已用过日均预算"，
    # 导致后面的追问轮把一个还很有用的角度当成用过了。
    ("日均预算", re.compile(
        r"日均|平摊|每天可花|每天能花|每天可以花|每天上限|"
        r"每天[^。！？]{0,8}[¥￥\d]|一天[^。！？]{0,8}[¥￥\d]"
    )),
    ("单笔最大", re.compile(r"最大一笔|单笔|那笔|最大的?支出|最大支出")),
    # Z3 fix2（v0.16.31）：补「最近明细」角度——Z4 指出原来漏了它，导致事实块里明明有
    # 「最近 5 笔」这一行可讲，口令却从不让模型用。
    ("最近明细", re.compile(r"最近\s*\d+\s*笔|最近记了|最近这几笔|明细|哪几笔")),
    # 注意：这里**故意没有「结余率」**。结余率要算（income/expense 相除），而主 prompt
    # 禁止任何算术；把它列成可选角度只会诱导模型编一个比率（实测写出“结余率七成多”，
    # 而事实块里本月收入是 ¥0，纯属瞎算）。四个角度已够答满 4 轮追问。
)

# Z3（v0.16.31）：角度 → **该角度在当轮 facts 里必须真的存在的数据行**。
# （名字, 事实行正则, 最少命中行数, 下发口令时点名的那一行）
# 根因（V1 P0）：原来只按「上一轮用过哪个角度」挑 left[0]，**从不校验 facts 里到底有没有
# 那一行**，于是给模型下发了「用事实块里对应那一行的真实数字」这种**不可能完成的指令**，
# glm-4-flash 只能把主 prompt 里的示例金额抄出来充数 → 编造。现在先过 facts 再谈角度。
_MASCOT_ANGLE_FACTS_RULES = (
    ("分类占比", re.compile(r"^-\s*本月支出(?:前三|分类)：", re.M), 1,
     "「本月支出前三 / 本月支出分类」那一行"),
    # 环比至少要有 2 个有数据的月份才谈得上"涨/降"
    ("环比上月", re.compile(r"^-\s*\d{4}-\d{2}：支出", re.M), 2,
     "【近 6 个月收支】里「YYYY-MM：支出 …」那几行"),
    ("日均预算", re.compile(r"^-\s*预算节奏：", re.M), 1,
     "「预算节奏」那一行"),
    ("单笔最大", re.compile(r"^-\s*本月记录中的最大一笔(?:支出)?：", re.M), 1,
     "「本月记录中的最大一笔支出」那一行"),
    # Z3 fix2（v0.16.31）：补「最近明细」角度（Z4 指出原来漏了）
    ("最近明细", re.compile(r"^-\s*最近\s*\d+\s*笔", re.M), 1,
     "「最近 5 笔」那一行（引用时必须连年月和收支方向一起说）"),
)


def _mascot_angle_available(facts):
    """当轮 facts 里**真的有数据**的建议角度（保序）。facts 为空 → 空列表。"""
    text = facts if isinstance(facts, str) else ""
    if not text.strip():
        return []
    out = []
    for name, pattern, need, _label in _MASCOT_ANGLE_FACTS_RULES:
        if len(pattern.findall(text)) >= need:
            out.append(name)
    return out


def _mascot_followup_hint(message, history, facts=None):
    """用户这句是「还有吗/再给点」→ 返回一条「换角度」system 口令；否则 None。

    判据（两条都满足才算追问）：① 这句话命中追问正则；② 历史里有上一条 assistant
    回复（没有上一轮就谈不上“换角度”，交给主 prompt 按普通建议问题处理）。

    Z3（v0.16.31）两处硬修正：
      * facts 传进来，**只有 facts 真含该角度数据行**的角度才进候选；绝不下发
        「用事实块里对应那一行的真实数字」而那行根本不存在的指令（那是编造的直接来源）。
      * 候选为空 → 走「维度用尽」分支，只让模型明说"角度就这些"并给下一步，
        绝不要求它引用不存在的数字。
    """
    if not isinstance(message, str) or not _MASCOT_FOLLOWUP_RE.search(message.strip()):
        return None
    replies = []
    for item in history or []:
        if isinstance(item, dict) and item.get("role") == "assistant":
            text = str(item.get("content") or "")
            if text.strip():
                replies.append(text)
    if not replies:
        return None
    # Z3：扫**全部**历史 assistant 回复而不是只看最后一条——保证连续追问多轮都不重复角度。
    joined = "\n".join(replies)
    used = [name for name, pattern in _MASCOT_ANGLE_RULES if pattern.search(joined)]
    available = _mascot_angle_available(facts)
    labels = {name: label for name, _p, _n, label in _MASCOT_ANGLE_FACTS_RULES}
    left = [name for name in available if name not in used]

    if used:
        head = "前面的回复里你已经用过这些角度：%s——这一轮**一句都不要再提**。" % "、".join(used)
    else:
        head = "前面的回复里你没有给出带具体数字的建议。"

    if not available:
        # facts 里一条能支撑建议的数据行都没有：只许说没有，不许要数字
        tail = (
            "**当轮事实块里没有任何能支撑建议的数据行**（没有分类、没有跨月、没有预算节奏、"
            "没有单笔明细）。这一轮**不许出现任何金额或百分比**，直接明说"
            "“目前数据里我能看到的角度就这些”，再给一个下一步能做的事"
            "（例如“你多记几天账，我就能看出每天的走势”“分类记得再细一点，我能指出哪类在涨”）。"
        )
    elif not left:
        tail = (
            "事实块里能用的角度（%s）都讲过了：就明说“目前数据里我能看到的角度就这些”，"
            "再给一个下一步能做的事（例如多记几天账就能看出每天的走势），"
            "不要重复前面说过的话，也不要引用事实块之外的数字。" % "、".join(available)
        )
    else:
        # 只点名**一个**角度：glm-4-flash 对“禁止 A/B/C + 必须挑一个”这种多选题服从度差，
        # 实测给了 2 个可选角度它还是回头讲占比。点名一个 + 明确说清该用事实块哪一行，最稳。
        primary = left[0]
        extra = "（如果这轮还有余量，可以再带一句「%s」，用%s）" % (
            left[1], labels.get(left[1], "事实块里对应那一行")
        ) if len(left) > 1 else ""
        tail = (
            "本轮**只讲「%s」这一个角度**%s，只许用事实块里%s的真实数字，"
            "不要重复前面说过的内容。" % (primary, extra, labels.get(primary, "对应那一行"))
        )
    return (
        "【追问口令】用户这句是在要**更多不同角度**的建议，不是让你重复上一轮。"
        + head
        + tail
        + "仍然禁止提“还没设预算/去设一个”（事实块里有预算行时）；"
        "禁止编造事实块之外的数字；不许只说“没有了”就结束。"
    )


# ---------------- v0.16.31（Z3）：模型编造数字硬校验 ----------------
# V1 P0：glm-4-flash 不 obey prompt——主 prompt 写了十几条"不许编数字"仍会编出
# 事实块里没有的金额/百分比。**prompt 约束是软的，只有后端校验是硬的**：
# 回复在返回前端之前先过一遍「回复里的每个 ¥金额 / X% 是否都能在当轮 facts 里找到」，
# 对不上 → 重试一次 → 仍对不上 → 用代码生成一句只引用 facts 原文的兜底回复。
# 绝不把编造的数字发给用户。

# 回复里的金额 token：¥/￥ 前缀，或「数字 + 元/块」后缀（两种写法都覆盖）
_MASCOT_MONEY_TOKEN = re.compile(
    r"[¥￥]\s*(-?\d[\d,]*(?:\.\d+)?)|(-?\d[\d,]*(?:\.\d+)?)\s*(?:元|块)"
)
_MASCOT_PCT_TOKEN = re.compile(r"(-?\d+(?:\.\d+)?)\s*%")
# facts 里所有数字（含日期、笔数、天数——宁可放宽，避免把"还剩 22 天"这种照抄误杀）
_MASCOT_ANY_NUMBER = re.compile(r"-?\d[\d,]*(?:\.\d+)?")
# Z3（v0.16.31）自测踩到的坑：把主 prompt 里的示例金额换成 <金额>/<分类>/<MM-DD> 这类
# 占位符之后，glm-4-flash 会把**占位符本身原样抄进回复**（实测：“<上月>支出 ¥<金额>、
# <本月>降到 ¥<金额>”）。这比编数字更糟——用户看到的是一句明显的假话。
# 所以占位符泄漏和编造数字一样走硬校验：拦下 → 重试 → 兜底。
# Z3 fix2（v0.16.31）：原来这里是**枚举白名单**（只认 13 个固定词），Z4 构造 9 个用例
# 漏拦 7 个——`¥<本月支出总额>`、`¥<剩余金额>`、`<amount>`、`< 金额 >` 全部放行，
# 且真实复现过（空 facts 问金额 → 模型回 `这个月你花了 ¥<本月支出总额>。` 直接发给前端）。
# 改成**通用尖括号检测**：只要回复里出现 <…> 结构一律算泄漏。
#   * 允许尖括号内侧有前导空格（覆盖 `< 金额 >`），但必须至少有一个非空白非尖括号字符
#     （避免把 `<>`、`< >` 这种空结构算进来）；
#   * 长度上限 20，防止一条超长的 `<` … `>` 跨句误配；
#   * 同时覆盖全角 ＜…＞（模型偶尔会用）。
# 误杀风险接近 0：正常中文回复不含尖括号结构；硬校验只查**模型回复**，不查 history/facts。
_MASCOT_PLACEHOLDER_TOKEN = re.compile(
    r"<\s*[^<>\s][^<>]{0,20}>|＜\s*[^＜＞\s][^＜＞]{0,20}＞"
)


# ---------------- v0.16.31（Z3 fix2）：语义归属硬校验 ----------------
# Z4 复现：20 轮中 6 轮（30%）把「2026-11 工资薪酬 收入 ¥22927.83」说成"本月最大一笔**支出**"，
# 还基于此给出"制定紧急备用金计划"这类有害建议。
# 第一版修法（facts 加年月+收支方向文字 + prompt 归属禁令）实测**仍然 6/20** —— prompt 约束
# 对 glm-4-flash 是软的。数字硬校验管不到这里（数字是真的，只是归属错），所以**必须再加一层
# 确定性归属校验**，与编造数字同等对待：违规 → 重试（附纠正口令）→ 仍违规 → 确定性兜底。
_MASCOT_RECENT_ITEM_RE = re.compile(
    r"(\d{4}-\d{2})\((\d{2}-\d{2})\)\s+\S+\s+(收入|支出|转账)\s+[¥￥]?(-?\d[\d,]*(?:\.\d+)?)"
)
_MASCOT_SPEND_WORD = re.compile(r"支出|花了|花销|开销|花费|花掉")
_MASCOT_INCOME_BEFORE = re.compile(r"(?:收入|进账|到账|入账)[^，。；;]{0,6}$")
_MASCOT_THIS_MONTH = re.compile(r"本月|这个月")
_MASCOT_SENT_SPLIT = re.compile(r"[。！？!?；;\n]")
_MASCOT_AMOUNT_IN_TEXT = re.compile(r"[¥￥]?\s*(-?\d[\d,]*(?:\.\d+)?)")
# Z6（P1 跨句漏检）：「本月之最」措辞——用来把"上一句给的是上个月记录，下一句却说
# '这是本月最大的一笔'"这种**跨句归属错误**拦住。原同句判据要求金额与"本月"同句，
# 而真实漏检回复恰好把金额和归属断言拆成两句。只认"最/最多"类强断言，避免把
# "本月预算还剩 ¥X"这类正常说法误杀。
_MASCOT_MONTH_MAX_CLAIM = re.compile(
    r"最大一笔|最大的一笔|最多的一笔|最多一笔|花得最多|花的最多|花费最多|花钱最多"
    r"|支出最多|支出最大|金额最大|金额最高|最高一笔|最高的一笔|单笔最大|最近最大"
)
# facts 里本月空账的可靠信号（由 _mascot_facts 在 count<=0 时逐字生成）：
# "- 本月(YYYY-MM)还没有记账记录（最近有记账的月份是 …）"
_MASCOT_EMPTY_MONTH_LINE = re.compile(r"^-\s*本月\((\d{4}-\d{2})\)\s*还没有记账记录", re.M)
# 误杀防护：模型明确说"本月还没有记账记录"、或把"最大一笔"归给"上个月/上月/非本月"
# 时，这句里的"本月"不是对别月记录的归属断言，不能判违规。
_MASCOT_MONTH_EMPTY_SAY = re.compile(
    r"(?:本月|这个月)[^，。；;]{0,12}(?:还没有|没有|无)\s*(?:记账|记过|任何)?\s*记录"
)
_MASCOT_PAST_LABEL_NEAR = re.compile(r"上个月|上月|前一个月|非本月|不是本月|上上月|之前那个")


def _mascot_recent_records(facts):
    """facts 里「最近 N 笔」那一行 → [{ym, direction, amount}]。解析不出来就空列表。"""
    out = []
    if not isinstance(facts, str) or not facts:
        return out
    for line in facts.split("\n"):
        if not line.startswith("- 最近"):
            continue
        for m in _MASCOT_RECENT_ITEM_RE.finditer(line):
            ym, _day, direction, amt = m.groups()
            try:
                out.append({
                    "ym": ym,
                    "direction": direction,
                    "amount": round(abs(float(amt.replace(",", ""))), 2),
                })
            except (TypeError, ValueError):
                continue
    return out


def _mascot_attribution_violations(reply, facts, period=None):
    """回复里的**归属错误** → [(类型, 句子片段)]。空列表 = 合格。

    三条判据（都只在「该金额只出现在最近 N 笔里」时才判，避免与预算/合计等数字混淆）：
      * 收入说成支出：facts 标该金额为「收入」，而同句里出现"支出/花了/花销/开销"，
        且该金额**不是**紧跟在"收入/进账/到账"后面（"本月收入 ¥X，支出 ¥Y" 不算违规）；
      * 非本月说成本月：facts 标该金额属于非本月的年月，而同句里出现"本月/这个月"；
      * 非本月说成本月（跨句，Z6 补）：facts 明确本月空账 + 回复引用了「最近 N 笔」里
        非本月的金额（且该金额不在 facts 其它行里）+ 回复某句同时出现"本月/这个月"
        与"最大一笔/花得最多"之类的**本月之最断言**。金额可以在上一句、断言在下一句。
    """
    if not isinstance(reply, str) or not reply:
        return []
    recents = _mascot_recent_records(facts)
    if not recents:
        return []
    if not period:
        period = datetime.datetime.now().strftime("%Y-%m")

    recent_line = ""
    for line in (facts or "").split("\n"):
        if line.startswith("- 最近"):
            recent_line = line
            break
    # 该金额若在 facts 的**其它行**里也出现过（预算/节奏/逐月/合计），归属无法唯一确定 → 不判
    other_numbers = _mascot_number_set((facts or "").replace(recent_line, ""))

    by_amount = {}
    for rec in recents:
        by_amount.setdefault(rec["amount"], rec)

    bad = []
    for sentence in _MASCOT_SENT_SPLIT.split(reply):
        if not sentence.strip():
            continue
        for m in _MASCOT_AMOUNT_IN_TEXT.finditer(sentence):
            try:
                value = round(abs(float(m.group(1).replace(",", ""))), 2)
            except (TypeError, ValueError):
                continue
            rec = by_amount.get(value)
            if not rec or value in other_numbers:
                continue
            before = sentence[: m.start()]
            if (
                rec["direction"] == "收入"
                and _MASCOT_SPEND_WORD.search(sentence)
                and not _MASCOT_INCOME_BEFORE.search(before)
            ):
                bad.append(("收入说成支出", sentence.strip()[:70]))
            if rec["ym"] != period and _MASCOT_THIS_MONTH.search(sentence):
                bad.append(("非本月说成本月", sentence.strip()[:70]))

    # ---- Z6：跨句「本月之最」归属漏检 ----
    # 触发条件全部满足才判（缺一不可，防误杀）：
    #   ① facts 明确写了「本月(YYYY-MM)还没有记账记录」——本月根本没有记录，
    #      因此任何"本月最大一笔"的金额断言都必然是在拿别月的账冒充；
    #   ② 回复里确实引用了「最近 N 笔」中某个非本月的金额，且该金额没有同时出现在
    #      facts 其它行（预算/合计/逐月）——复用上面的 by_amount / other_numbers，
    #      不重新解析 facts；
    #   ③ 回复某一句同时出现「本月/这个月」和「最大一笔/花得最多」等强断言。
    # 用户的问句不参与检查（只看 model reply），所以问"本月最大一笔是什么"天然安全。
    empty = _MASCOT_EMPTY_MONTH_LINE.search(facts or "")
    if empty:
        facts_period = empty.group(1) or period
        past_amount_seen = False
        for m in _MASCOT_AMOUNT_IN_TEXT.finditer(reply):
            try:
                value = round(abs(float(m.group(1).replace(",", ""))), 2)
            except (TypeError, ValueError):
                continue
            rec = by_amount.get(value)
            if rec and rec["ym"] != facts_period and value not in other_numbers:
                past_amount_seen = True
                break
        if past_amount_seen:
            for sentence in _MASCOT_SENT_SPLIT.split(reply):
                if not sentence.strip():
                    continue
                claim = _MASCOT_MONTH_MAX_CLAIM.search(sentence)
                if not (_MASCOT_THIS_MONTH.search(sentence) and claim):
                    continue
                if _MASCOT_MONTH_EMPTY_SAY.search(sentence):
                    continue
                ctx = sentence[max(0, claim.start() - 14):claim.end() + 14]
                if _MASCOT_PAST_LABEL_NEAR.search(ctx):
                    continue
                item = ("非本月说成本月", sentence.strip()[:70])
                if item not in bad:
                    bad.append(item)
    return bad


def _mascot_attribution_fix_hint(violations, period=None):
    """重试时追加的纠正口令：把具体错在哪一条明说给模型，比空喊"别搞错"有效得多。"""
    if not violations:
        return ""
    if not period:
        period = datetime.datetime.now().strftime("%Y-%m")
    kinds = sorted({kind for kind, _ in violations})
    parts = []
    if "收入说成支出" in kinds:
        parts.append("你上一条把**收入**说成了支出/花销。事实块「最近 5 笔」里每条都写着"
                     "「收入 / 支出 / 转账」三个字之一，**必须照抄那个词**，不许改口。")
    if "非本月说成本月" in kinds:
        parts.append("你上一条把**不是 %s 的记录**说成了“本月/这个月”。事实块「最近 5 笔」里"
                     "每条开头就是它的年月，**该条是哪个年月就只能说哪个年月**，不许说本月；"
                     "尤其不许把最近几笔里的某一笔说成“本月最大一笔/本月花得最多”。"
                     % period)
    return "【纠正口令】" + "".join(parts) + "重新回答这一轮，只改这两处，其余照旧。"


def _mascot_number_set(text):
    """把一段文本里出现的所有数字规范化成 {round(abs(x), 2)}。

    规范化口径（防误杀的关键）：
      * 去千分位逗号：¥1,880.00 与 ¥1880.00 与 ¥1880 视为同一个数；
      * 统一保留 2 位小数再比：¥85.45 与 ¥85.450 一致；
      * 取绝对值：事实块里写「-¥<金额>」，模型写「¥<金额>」不算编造。
    """
    out = set()
    if not isinstance(text, str) or not text:
        return out
    for raw in _MASCOT_ANY_NUMBER.findall(text):
        try:
            value = float(str(raw).replace(",", ""))
        except (TypeError, ValueError):
            continue
        out.add(round(abs(value), 2))
    return out


def _mascot_fabricated_numbers(reply, facts):
    """回复里出现、但在当轮 facts 里找不到的金额/百分比 → [(原文片段, 数值)]。

    facts 为 None/空 → 允许集为空 → 回复里**任何**金额/百分比都算编造
    （对应主 prompt「本轮没有【本轮可用事实】时，回复里不能出现任何具体金额或百分比」）。
    模型自己加减乘除得出的派生数（"一年能多攒 ¥XXXX"）、取整（¥85.45 → ¥85）、
    估的目标值（"每天控制在 ¥70 以内"）在这里全部会被判成编造——这是**故意**的。
    """
    allowed = _mascot_number_set(facts)
    bad = []
    if not isinstance(reply, str) or not reply:
        return bad
    for match in _MASCOT_MONEY_TOKEN.finditer(reply):
        raw = match.group(1) or match.group(2)
        if not raw:
            continue
        try:
            value = float(str(raw).replace(",", ""))
        except (TypeError, ValueError):
            continue
        if round(abs(value), 2) not in allowed:
            bad.append((match.group(0), value))
    for match in _MASCOT_PCT_TOKEN.finditer(reply):
        try:
            value = float(match.group(1))
        except (TypeError, ValueError):
            continue
        if round(abs(value), 2) not in allowed:
            bad.append((match.group(0), value))
    return bad


# 预算「设没设」口径：只认 facts，绝不认模型说了什么。
_MASCOT_BUDGET_LINE_RE = re.compile(
    r"^-\s*(本月预算|本月总预算|预算页另设的本月预算)：\s*[¥￥]", re.M
)
_MASCOT_BUDGET_LINE_FULL = re.compile(
    r"^-\s*(?:本月预算|本月总预算|预算页另设的本月预算)：.*$", re.M
)
_MASCOT_SAYS_NO_BUDGET_RE = re.compile(
    r"还没设(?:置|定|过)?预算|没(?:有)?设置(?:过)?预算|未设置预算|预算都没设|"
    r"先(?:去)?设(?:个|一个|置)?预算|去「?预算」?页设|建议你?去设"
)
_MASCOT_SAYS_PCT_RE = re.compile(r"已用\s*\d+(?:\.\d+)?\s*%|已超支|还剩\s*[¥￥]")
_MASCOT_NO_BUDGET_REPLY = (
    "你还没设置本月预算，去「预算」页设一个，设好我就能帮你算每天能花多少了。"
)


def _mascot_reply_violations(reply, facts):
    """回复的**全部**硬校验问题 → [(类型, 原文片段)]。空列表 = 合格。

    两类：编造数字（facts 外金额/百分比）、占位符泄漏（把 prompt 里的 <金额> 抄出来）。
    """
    bad = [("fabricated", token) for token, _value in _mascot_fabricated_numbers(reply, facts)]
    if isinstance(reply, str):
        bad.extend(("placeholder", m.group(0)) for m in _MASCOT_PLACEHOLDER_TOKEN.finditer(reply))
    return bad


def _mascot_fallback_reply(facts, message):
    """确定性兜底：只用 facts 里的**原文行**拼一句，绝不产生任何新数字。

    两种入口：硬校验判定模型编造数字（重试后仍编），或预算口径自相矛盾。
    因为只引用 facts 原文，它必然能再次通过 _mascot_fabricated_numbers。
    """
    text = facts if isinstance(facts, str) else ""
    if not text.strip():
        return "这轮我没拿到你的账目数据，先记几笔我就能给具体建议了。"
    if not _MASCOT_BUDGET_LINE_RE.search(text) and _mascot_budget_question(message):
        return _MASCOT_NO_BUDGET_REPLY
    match = re.search(r"^-\s*本月\([^)]*\)：.*$", text, re.M)
    if match:
        line = match.group(0).lstrip("- ").strip()
        return "我先只说账本里确定的数：%s。你多记几天账，我就能看出每天的走势了。" % line
    match = re.search(r"^-\s*本月\([^)]*\)还没有记账记录.*$", text, re.M)
    if match:
        return "这个月还没有记账记录，你先记几笔，我就能给具体建议了。"
    return "这轮我没拿到你的账目数据，先记几笔我就能给具体建议了。"


def _mascot_enforce_budget_state(reply, facts, message):
    """确定性纠正「有没有设预算」口径（V1 P1 + 原 bug 自相矛盾）。

    只认 facts：facts 里有预算金额行 = 已经设过；没有 = 还没设。
      * 有预算行 + 模型说"还没设预算" → 当场替换（原 bug 的自相矛盾，不给它出口）；
      * 没预算行 + 用户在问预算 → 统一回同一句确定性文案（monthly_budget=0 与 None
        两条路径因此**完全一致**，不再靠模型自由发挥）；
      * 没预算行 + 用户没问预算，但模型同时说了"没设预算"和"已用 X%" → 替换。
    """
    text = facts if isinstance(facts, str) else ""
    if not isinstance(reply, str) or not reply:
        return reply
    if _MASCOT_BUDGET_LINE_RE.search(text):
        if _MASCOT_SAYS_NO_BUDGET_RE.search(reply):
            match = _MASCOT_BUDGET_LINE_FULL.search(text)
            if match:
                line = match.group(0).lstrip("- ").strip()
                return "你本月是有预算的：%s。" % line
            return _mascot_fallback_reply(text, message)
        return reply
    if _mascot_budget_question(message):
        return _MASCOT_NO_BUDGET_REPLY
    if _MASCOT_SAYS_NO_BUDGET_RE.search(reply) and _MASCOT_SAYS_PCT_RE.search(reply):
        return _mascot_fallback_reply(text, message)
    return reply


def _mascot_finalize_reply(reply, message, history, context, facts, extra):
    """模型回复 → 硬校验 →（必要时）重试一次 →（仍不合格）确定性兜底 → 预算口径纠正。

    硬校验三类（v0.16.31 起）：
      1. 编造数字（facts 外的金额/百分比）
      2. 占位符泄漏（把 prompt 里的 <…> 抄出来）
      3. **语义归属错误**（把收入说成支出 / 把非本月记录说成本月）
    命中任一类 → 重试一次；**归属类违规会在重试时追加一条「纠正口令」**，把具体错在
    哪一条明说给模型（实测比空喊"别搞错"有效）；仍不合格 → 确定性兜底。
    日志只记**被拦下的 token / 错误类型**，不记正文（正文属用户隐私）。
    """
    if not isinstance(reply, str) or not reply:
        return reply

    def _check(text):
        """→ (数字/占位符违规, 归属违规)"""
        return _mascot_reply_violations(text, facts), _mascot_attribution_violations(text, facts)

    bad, attr = _check(reply)
    if bad or attr:
        app.logger.warning(
            "[mascot][guard] attempt=1 violations=%s",
            ",".join(
                ["%s:%s" % (kind, token) for kind, token in bad]
                + ["%s" % kind for kind, _ in attr]
            )[:200],
        )
        # 归属违规时把「错在哪一条」明说给模型；纯数字/占位符违规照旧重试即可。
        retry_extra = extra
        if attr:
            fix = _mascot_attribution_fix_hint(attr)
            retry_extra = ((extra or "").strip() + "\n" + fix).strip() if extra else fix
        retry = ""
        try:
            retry = ai_service.mascot_chat(message, history, context, facts, retry_extra)
        except ai_service.AIServiceError:
            retry = ""
        if retry:
            bad2, attr2 = _check(retry)
            if not bad2 and not attr2:
                reply = retry
                retry = None
        if retry is not None:
            if retry:
                b2, a2 = _check(retry)
                app.logger.warning(
                    "[mascot][guard] attempt=2 violations=%s",
                    ",".join(
                        ["%s:%s" % (kind, token) for kind, token in b2]
                        + ["%s" % kind for kind, _ in a2]
                    )[:200],
                )
            app.logger.warning("[mascot][guard] fallback=deterministic")
            reply = _mascot_fallback_reply(facts, message)
    return _mascot_enforce_budget_state(reply, facts, message)


# Z3（v0.16.31）：**建议轮**同样要按 facts 挑角度。
# 验收实测：第 3 次复跑的「给我点预算建议」被答成“本月支出前三的分类是餐饮，占了你本月支出的 0%”
# —— 而当轮 facts 里**根本没有「本月支出前三」那一行**（本月 0 笔）。数字 0% 恰好在 facts 里，
# 硬校验拦不住，但"本月支出前三是餐饮"是凭空捏的事实。追问轮已经按 facts 挑角度了，
# 建议轮必须同样处理，否则第一轮就带偏。
_MASCOT_SUGGEST_RE = re.compile(
    r"给(?:我|点|些|个)?[^。！？]{0,6}建议|建议|怎么省|省钱|怎么规划|怎么花|"
    r"怎么控制|如何规划"
)


def _mascot_suggestion_hint(message, facts):
    """用户这句是在**要建议**（且不是追问）→ 返回一条「只许用 facts 真有的角度」口令。"""
    if not isinstance(message, str) or not _MASCOT_SUGGEST_RE.search(message.strip()):
        return None
    if _MASCOT_FOLLOWUP_RE.search(message.strip()):
        return None  # 追问轮由 _mascot_followup_hint 负责
    labels = {name: label for name, _p, _n, label in _MASCOT_ANGLE_FACTS_RULES}
    all_names = [name for name, _p, _n, _l in _MASCOT_ANGLE_FACTS_RULES]
    available = _mascot_angle_available(facts)
    if not available:
        return (
            "【建议口令】用户这句是在要具体建议，但**当轮事实块里没有任何能支撑建议的数据行**"
            "（没有分类占比、没有跨月、没有预算节奏、没有单笔明细）。"
            "这一轮**不许出现任何金额、百分比，也不许说「本月支出前三是 X」「本月最大一笔是 X」这类话**，"
            "直接说“我这轮没拿到你的账目数据，先记几笔我就能给具体建议了”。"
        )
    missing = [n for n in all_names if n not in available]
    head = "本轮**只允许**从下面这些角度里挑 2~3 个（它们在事实块里都真的有数据）：" + "、".join(
        "%s（用%s）" % (n, labels[n]) for n in available
    )
    ban = ""
    if missing:
        ban = (
            "下面这些角度**当轮事实块里没有对应数据行，本轮一个字都不许提**"
            "（不许说「本月支出前三是 X」「本月最大一笔是 X」这类话）：%s。" % "、".join(missing)
        )
    return (
        "【建议口令】用户这句是在要具体建议。" + head + "。" + ban
        + "每条建议都要引用上面点名那一行里的真实数字；不许编事实块之外的数字，"
        "不许自己加减乘除，不许把没有数据行的角度说得像有一样。"
    )


def _mascot_budget_hint_from_db(uid, monthly_budget=None):
    """造一份「预算结论」hint，给 _mascot_budget_context 复核用（甲令的输入）。

    为什么需要它：P1 实测「还有多少预算」→ 老链路只有前端传 budget_hint 才有甲令，
    前端没传就直接落到乙令「这个月还没设预算」——而事实块里明明写着「已用 22%」，
    两条口径自相矛盾，模型只能挑一条照抄（实测抄了乙令，答成没设预算）。
    这里用只读聚合补上 hint，让甲令与事实块口径一致。**优先级**（v0.16.9 补）：
      1. 前端 localStorage 的 monthly_budget 有效 → 优先用它（用户屏幕上的就是它）；
         top_category 传「总预算」，pct = 本月支出 / monthly_budget，over = pct >= 100；
      2. monthly_budget 缺失/非法 → 回落到 budgets 表的 total；
      3. 都没有 / 数据层未就绪 → None（此时才允许乙令说「还没设预算」）。
    仍然走 _mascot_budget_context 的三重白名单校验，不直接拼自由文本。
    """
    override = _mascot_monthly_budget(monthly_budget)
    try:
        period = datetime.datetime.now().strftime("%Y-%m")
        if override:
            settlement = database.monthly_settlement(period, uid) or {}
            expense = float(settlement.get("expense") or 0.0)
            pct = _mascot_budget_percent(expense, override)
            return {
                "has_budget": True,
                "top_category": "总预算",
                "top_pct": pct,
                "over": pct >= 100,
            }
        total = ((_p2_db.budget_status(uid, period) or {}).get("total")) or {}
        if not total.get("has_budget"):
            return None
        pct = float(total.get("pct") or 0.0)
        return {
            "has_budget": True,
            "top_category": "总",
            "top_pct": pct,
            "over": pct >= 100 or float(total.get("remaining") or 0.0) < 0,
        }
    except Exception:
        return None


# ---------------- v0.16.9：SSE 流式聊天（解决 P3「回复很慢」） ----------------
# 记账候选的本地正则：必须**同时**出现「金额」与「记账动词/消费词」才算候选，
# 避免「我这个月花了多少」这类查询句被误判成记账（虽然 parse 也会判 chitchat，
# 但多打一次模型就是白白多等 1~2 秒，这正是 P3 的根因）。
_MASCOT_AMOUNT_HINT = re.compile(
    r"(?:\d|[零一二两三四五六七八九十百千半]{1,6}(?:元|块))"
)
_MASCOT_RECORD_VERB = re.compile(
    r"花|买|购|吃|喝|付|收|工资|打车|房租|地铁|公交|充值|充|记账|记一笔|消费|订|交|报销|转账|红包"
)
# 只在这句话确实问预算时，才把「甲令（必须复述预算结论）」发下去。
# 不加这道闸，用户问「我这个月花了多少」也会被甲令拽去答预算（实测答成
# “本月总预算已用 22%，也就是 ¥120.00”——数字对，但答非所问）。
_MASCOT_BUDGET_QUESTION = re.compile(r"预算|超支|超额|还剩|剩多少|够不够|够花|用超")
# 记账草稿的固定话术分片长度（8~12 字之间取 9，保证 ≥5 片、体感逐字）
_MASCOT_DRAFT_CHUNK = 9


def _mascot_record_candidate(text):
    """本地判「像记账」：金额 + 动词同时命中。纯正则，0 延迟，不发模型。"""
    if not isinstance(text, str):
        return False
    body = text.strip()
    if not body:
        return False
    return bool(_MASCOT_AMOUNT_HINT.search(body) and _MASCOT_RECORD_VERB.search(body))


def _mascot_sse(event, payload):
    """拼一帧 SSE：event 行 + 单行 data JSON + 空行。手写，不引依赖。"""
    return "event: %s\ndata: %s\n\n" % (
        event,
        json.dumps(payload, ensure_ascii=False, separators=(",", ":")),
    )


# ---------------- v0.16.31-E1：AI 记账草稿币种识别 ----------------
# ai_service.mascot_parse_record 的输出契约是固定 7 字段（intent/amount/category/
# note/date/type/confidence），prompt 明确禁止输出 currency，且 ai_service.py 不在
# 本轮改动边界内。因此在这里用**确定性规则**从用户原话补一层币种识别：
# 命中中文名 / 常见缩写 / 符号 → 三位 ISO 代码；认不出返回 None，
# 由前端草稿卡按账户原币或主货币回落。绝不让模型猜币种，也绝不改金额数字。

# ISO 代码必须先于中文词匹配（"USD 5" 这类写法），边界用字母判定避免误伤 "europe"。
_MASCOT_ISO_CODES = (
    "USD", "EUR", "JPY", "HKD", "GBP", "CNY", "KRW", "TWD", "SGD",
    "AUD", "CAD", "CHF", "THB", "RUB", "NZD", "MYR", "INR", "VND",
)
# 中文词按「长词 → 短词」分组，长词优先，避免「美元」被「元」抢先命中。
_MASCOT_CURRENCY_WORDS = (
    ("USD", ("美元", "美金", "美刀", "美圆")),
    ("HKD", ("港币", "港元", "港圆")),
    ("JPY", ("日元", "日圆", "日币")),
    ("EUR", ("欧元", "欧罗", "欧罗巴")),
    ("GBP", ("英镑", "英磅")),
    ("KRW", ("韩元", "韩币")),
    ("TWD", ("新台币", "新台币", "台币")),
    ("SGD", ("新加坡元", "新币", "狮城币")),
    ("AUD", ("澳大利亚元", "澳元", "澳币")),
    ("CAD", ("加拿大元", "加元", "加币")),
    ("CHF", ("瑞士法郎", "瑞郎")),
    ("THB", ("泰铢",)),
    ("RUB", ("卢布",)),
    ("NZD", ("新西兰元", "纽币")),
    ("MYR", ("马来西亚林吉特", "林吉特", "马币")),
    ("INR", ("印度卢比", "卢比")),
    ("VND", ("越南盾",)),
    ("CNY", ("人民币", "块钱", "块", "元", "￥", "¥")),
)


def _mascot_detect_currency(message):
    """从用户原话确定性识别币种；只认明确表述，认不出返回 None。

    ai_service 的解析器固定 7 字段、不吐 currency（且 ai_service.py 不在本轮改动边界），
    所以这一层放在 app.py：用规则从 message 原文补币种，稳且 0 延迟、0 幻觉。
    """
    if not isinstance(message, str) or not message.strip():
        return None
    text = message.strip()
    low = text.lower()
    for code in _MASCOT_ISO_CODES:
        if re.search(r"(?<![A-Za-z])" + code.lower() + r"(?![A-Za-z])", low):
            return code
    for code, words in _MASCOT_CURRENCY_WORDS:
        for word in words:
            if word in text:
                return code
    # 口语缩写："50欧" / "5刀"——只在紧贴数字时认，避免「欧洲」误判
    if re.search(r"\d\s*欧(?!洲)", text):
        return "EUR"
    if re.search(r"\d\s*刀", text):
        return "USD"
    # 符号兜底：中文词没命中时才看符号（¥ 与人民币同形，默认回落主货币）
    if "€" in text:
        return "EUR"
    if "£" in text:
        return "GBP"
    if "₩" in text:
        return "KRW"
    if "₹" in text:
        return "INR"
    if "$" in text or "＄" in text:
        return "USD"
    return None


def _mascot_attach_currency(result, message):
    """把识别到的币种挂到解析结果上（只补字段，绝不改 amount/type/note）。"""
    if not isinstance(result, dict):
        return result
    if result.get("intent") != "record":
        result["currency"] = None
        return result
    result["currency"] = _mascot_detect_currency(message)
    return result


def _mascot_draft_text(result):
    """记账草稿的固定话术（不交给模型，0 延迟、0 幻觉）。"""
    amount = float(result.get("amount") or 0.0)
    currency = _mascot_detect_currency_from_result(result)
    meta = exchange_service.get_currency(currency) or {}
    symbol = meta.get("symbol") or currency
    digits = int(meta.get("digits", 2))
    amount_text = ("%%.%df" % digits) % amount
    # JPY 的 ¥ 与人民币同形，会被多币种 DOM 扫描误换算；直接用 ISO 代码展示
    if currency == "JPY" and symbol == "¥":
        amount_display = "JPY " + amount_text
        code_hint = ""
    else:
        amount_display = symbol + amount_text
        code_hint = "" if currency == exchange_service.DEFAULT_CURRENCY else "（%s）" % currency
    category = str(result.get("category") or "").strip() or "未分类"
    note = str(result.get("note") or "").strip()
    kind = "收入" if result.get("type") == "income" else "支出"
    when = str(result.get("date") or "")[:16]
    text = "我整理好草稿啦：%s %s%s，分类「%s」" % (
        kind, amount_display, code_hint, category
    )
    if note:
        text += "，备注「%s」" % note[:12]
    if when:
        text += "，时间 %s" % when
    return text + "。点下面的确认才会写进账本哦。"


def _mascot_detect_currency_from_result(result):
    """草稿话术用的币种：解析结果有就用，没识别出来回落主货币（不编造）。"""
    code = exchange_service.normalize_code((result or {}).get("currency"))
    if code and exchange_service.is_supported(code):
        return code
    return exchange_service.DEFAULT_CURRENCY


def _mascot_draft_chunks(text):
    """把固定话术按 9 字一片切开（8~12 字区间内），末尾不足也算一片。"""
    body = text or ""
    step = _MASCOT_DRAFT_CHUNK
    return [body[i:i + step] for i in range(0, len(body), step) if body[i:i + step]]


@app.route("/api/mascot/stream", methods=["POST"])
def mascot_stream_api():
    """账小幽流式聊天（v0.16.9）。body: {"message","history","budget_hint"}

    与 /api/mascot/chat 的区别只有一个：模型输出**边生成边下发**（SSE），
    首字从「整段生成完」提前到「首个 token」，用户不用等全文。

    事件：meta / delta / draft / done / err（见 temp/20261206_v0169_契约 第二节 A3）。
    红线：
      * 限流与并发拒绝仍走普通 JSON 429（前端好处理），不进 SSE；
      * 并发闸的 release 在**生成器 finally**，不在路由 finally——否则流还没读完就放槽，
        并发上限形同虚设；
      * 上游异常绝不回显原始文本；日志只记 uid/字符数/耗时/intent/成败，正文一律不记。
    """
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400

    message = data.get("message")
    if not isinstance(message, str) or not message.strip():
        return jsonify(error="说点什么再发给我吧"), 400
    # 超长属于「用户写错」，当场 400（否则会一路走到生成器里被当成上游异常，语义错位）
    if len(message.strip()) > ai_service.MASCOT_MESSAGE_MAX_CHARS:
        return jsonify(error="这句话有点长，挑重点说给我听吧"), 400

    user = getattr(g, "current_user", None) or {}
    uid = user.get("id") if isinstance(user, dict) else None
    uid = str(uid) if uid is not None else "anon"

    if not _mascot_rate_ok(uid):
        response = jsonify(error="说得有点快，歇一小会儿再聊？", code="rate_limited")
        response.status_code = 429
        response.headers["Retry-After"] = "30"
        return response

    if not _MASCOT_SEM.acquire(blocking=False):
        response = jsonify(error="我这边有点忙，稍等一下下", code="busy")
        response.status_code = 429
        response.headers["Retry-After"] = "5"
        return response

    history = data.get("history")
    if not isinstance(history, list):
        history = None
    # 前端 localStorage 的月度预算（首页卡片那个数）；非法值一律当没传，绝不 500
    monthly_budget = data.get("monthly_budget")
    # Should-3 白名单拼句：前端传来的金额明细在这里就被丢弃
    # v0.16.9：①只有真的在问预算才发甲令（否则问「花了多少」会被拽去答预算）；
    #          ②前端没传/传了不合规的 hint 时，用只读聚合自己补一份，与事实块口径一致；
    #          ③monthly_budget 有效时优先用它造 hint（屏幕上写 ¥3000，就不能答"还没设预算"）。
    context = None
    if _mascot_budget_question(message):
        context = _mascot_budget_context(data.get("budget_hint")) or _mascot_budget_context(
            _mascot_budget_hint_from_db(uid, monthly_budget)
        )
    candidate = _mascot_record_candidate(message)
    # 事实块必须在**请求上下文里**算好再交给生成器：流式阶段请求上下文已被弹出，
    # database.set_current_user() 的 ContextVar 不再可见，此时调 list_records() 会
    # 回落到默认 uid=1 → 把 1 号管理员的账喂给别的用户（严重隐私事故）。
    facts = _mascot_facts(uid, monthly_budget)
    # Z2（v0.16.24）：追问（“还有吗/再给点”）时，用确定性代码算出上一轮用过的建议角度，
    # 明确要求换一个角度；非追问轮返回 None，整条不发，老行为不变。
    # Z3（v0.16.31）：facts 传进去——只有 facts 真有该角度数据行的角度才允许下发，
    # 绝不下发「用事实块里对应那一行的真实数字」而那行不存在的指令（那是编造的源头）。
    followup = _mascot_followup_hint(message, history, facts)
    # Z3（v0.16.31）：建议轮（非追问）也要按 facts 挑角度——不许把"本月支出前三是 X"
    # 这种事实块里根本没有的角度说出来。追问轮已由 followup 覆盖，这里只补建议轮。
    suggest = _mascot_suggestion_hint(message, facts)
    if followup is None:
        followup = suggest
    started = time.perf_counter()
    released = False

    def _release():
        """幂等释放并发槽：正常结束/上游异常/客户端 abort 都会走到这里。"""
        nonlocal released
        if not released:
            released = True
            _MASCOT_SEM.release()

    def _generate():
        intent = "record" if candidate else "chat"
        ok = False
        full = ""
        try:
            # 第一帧先冲缓冲：nginx/反代不 flush 的话，用户要等流结束才看到东西（线上等于白做）
            yield _mascot_sse("meta", {"intent": intent})

            if not ai_service.is_configured():
                yield _mascot_sse(
                    "err",
                    {
                        "message": "聊天功能还没配置好（缺少 ZHIPU_API_KEY）",
                        "code": "not_configured",
                    },
                )
                return

            drafted = False
            if candidate:
                # 记账候选：只打 1 次解析模型；有金额 → 出草稿 + 固定话术分片；判 chitchat → 回落聊天
                result = ai_service.mascot_parse_record(message, history)
                # E1：解析器不吐 currency，这里按用户原话确定性补币种（认不出为 None）
                _mascot_attach_currency(result, message)
                intent = result.get("intent") or "chitchat"
                if intent == "record" and result.get("amount"):
                    yield _mascot_sse(
                        "draft",
                        {
                            "intent": "record",
                            "amount": result.get("amount"),
                            "category": result.get("category"),
                            "note": result.get("note"),
                            "date": result.get("date"),
                            "type": result.get("type"),
                            "confidence": result.get("confidence"),
                            "currency": result.get("currency"),
                        },
                    )
                    full = _mascot_draft_text(result)
                    for piece in _mascot_draft_chunks(full):
                        yield _mascot_sse("delta", {"text": piece})
                    drafted = True

            if not drafted:
                # 聊天：Z3（v0.16.31）起先**整段收齐再下发**。
                # 为什么不再边生成边推：delta 一旦发出去就撤不回来，而编造数字必须 100% 拦住，
                # 所以硬校验只能发生在「发出去之前」。meta 帧已经先冲出去了，前端"在思考"
                # 的状态照旧；收齐后按 9 字一片切开发，SSE 事件序列与老行为完全一致。
                intent = "chat"
                full = ""
                for piece in ai_service.mascot_chat_stream(message, history, context, facts, followup):
                    full += piece
                full = _mascot_finalize_reply(
                    full, message, history, context, facts, followup
                )
                for piece in _mascot_draft_chunks(full):
                    yield _mascot_sse("delta", {"text": piece})

            ok = True
            yield _mascot_sse(
                "done", {"full": full, "ms": int((time.perf_counter() - started) * 1000)}
            )
        except ai_service.AIServiceError:
            # 上游走神 / 参数异常：只给固定话术，绝不回显原始异常文本（可能含密钥片段/内网地址）
            yield _mascot_sse(
                "err", {"message": "我现在有点走神，稍后再试试？", "code": "upstream"}
            )
        except GeneratorExit:
            # 客户端断开：清理在 finally 里做，这里只把关闭信号继续抛出去
            raise
        finally:
            # 关键：槽位必须在这里放。放路由 finally 会导致「响应已返回但流没读完」就放槽，
            # 并发上限形同虚设，上游额度照样被打爆。
            elapsed_ms = int((time.perf_counter() - started) * 1000)
            _release()
            (app.logger.info if ok else app.logger.warning)(
                "[mascot-stream] uid=%s chars=%s ms=%s intent=%s ok=%s",
                uid,
                len(message),
                elapsed_ms,
                intent,
                ok,
            )

    try:
        response = Response(_generate(), mimetype="text/event-stream")
        # 必须显式覆盖：Flask 默认不带 charset；X-Accel-Buffering 不加 nginx 会缓存整条流
        response.headers["Content-Type"] = "text/event-stream; charset=utf-8"
        response.headers["Cache-Control"] = "no-cache, no-transform"
        response.headers["X-Accel-Buffering"] = "no"
        response.headers["Connection"] = "keep-alive"
    except Exception:
        # 响应都没建起来（极端情况）：槽位在这里放掉，绝不让并发闸慢性泄漏
        _release()
        raise
    return response


@app.route("/api/mascot/chat", methods=["POST"])
def mascot_chat_api():
    """账小幽聊天。body: {"message": "...", "history": [{"role","content"}]}

    - 复用 ai_service 里记账那套 MODEL / _client()，不新建客户端；
    - 不落库：聊天记录只在内存/前端留，避免隐私外泄和表膨胀；
    - 身份沿用全局 before_request JWT 守卫（未带 token 会被统一拦成 401）；
    - v0.16.5：限流(429) → 并发闸(429) → 上游失败回 502，日志只记元数据不记正文。
    """
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400

    message = data.get("message")
    if not isinstance(message, str) or not message.strip():
        return jsonify(error="说点什么再发给我吧"), 400

    # 没配密钥属于「功能不可用」而不是「用户请求错」，返回 503 让前端能区分提示
    if not ai_service.is_configured():
        return (
            jsonify(error="聊天功能还没配置好（缺少 ZHIPU_API_KEY）"),
            503,
        )

    # 参数都合法了才计次：无效请求不消耗用户额度
    user = getattr(g, "current_user", None) or {}
    uid = user.get("id") if isinstance(user, dict) else None
    uid = str(uid) if uid is not None else "anon"

    if not _mascot_rate_ok(uid):
        response = jsonify(error="说得有点快，歇一小会儿再聊？", code="rate_limited")
        response.status_code = 429
        response.headers["Retry-After"] = "30"
        return response

    # 并发闸：拿不到槽位就立刻回，绝不让请求在队列里干等到 nginx 300s 超时
    if not _MASCOT_SEM.acquire(blocking=False):
        response = jsonify(error="我这边有点忙，稍等一下下", code="busy")
        response.status_code = 429
        response.headers["Retry-After"] = "5"
        return response

    history = data.get("history")
    if not isinstance(history, list):
        # 历史格式不对就当没有，不影响这次对话，更不能报 500
        history = None

    # Should-3：预算情境由白名单拼句。前端传来的金额明细字段（used/amount 等）
    # 在这里就被丢弃，拼出的 context 只有一句不含金额的聚合结论。
    monthly_budget = data.get("monthly_budget")
    context = None
    if _mascot_budget_question(message):
        context = _mascot_budget_context(data.get("budget_hint")) or _mascot_budget_context(
            _mascot_budget_hint_from_db(uid, monthly_budget)
        )
    # v0.16.9：真实事实块（只读聚合）。算不出来就是 None，整块不发，老行为不变。
    facts = _mascot_facts(uid, monthly_budget)
    # Z2（v0.16.24）：追问（“还有吗/再给点”）时，用确定性代码算出上一轮用过的建议角度，
    # 明确要求换一个角度；非追问轮返回 None，整条不发，老行为不变。
    # Z3（v0.16.31）：facts 传进去——只有 facts 真有该角度数据行的角度才允许下发，
    # 绝不下发「用事实块里对应那一行的真实数字」而那行不存在的指令（那是编造的源头）。
    followup = _mascot_followup_hint(message, history, facts)
    # Z3（v0.16.31）：建议轮（非追问）也要按 facts 挑角度——不许把"本月支出前三是 X"
    # 这种事实块里根本没有的角度说出来。追问轮已由 followup 覆盖，这里只补建议轮。
    suggest = _mascot_suggestion_hint(message, facts)
    if followup is None:
        followup = suggest

    started = time.perf_counter()
    ok = False
    try:
        reply = ai_service.mascot_chat(message, history, context, facts, followup)
        # Z3（v0.16.31）：返回前端之前过一遍硬校验——回复里每个 ¥金额 / X% 都必须能在
        # 当轮 facts 里找到，对不上就重试一次，仍对不上就换成确定性兜底回复。
        # prompt 约束是软的，这一步是唯一能真正兜住 glm-4-flash 编造数字的硬手段。
        reply = _mascot_finalize_reply(reply, message, history, context, facts, followup)
        ok = True
        return jsonify(reply=reply)
    except ai_service.AIServiceUpstreamError as exc:
        # 上游走神（网络/超时/鉴权/结构异常）→ 502：让前端提示「稍后再试」，
        # 不能回 400 假装是用户写错了，也不要回 500 装成我们的 bug
        return jsonify(error=str(exc)), 502
    except ai_service.AIServiceError as exc:
        # 用户参数问题（空 / 超长）→ 400，文案原样给前端
        return jsonify(error=str(exc)), 400
    finally:
        _MASCOT_SEM.release()
        elapsed_ms = int((time.perf_counter() - started) * 1000)
        # 只记元数据：uid / 入参字符数 / 耗时 / 成败。
        # 绝不记 message、history、reply 正文——聊天内容属于用户隐私，不进日志。
        # 与 [mascot-parse] 同款（team-lead 批准补）：成功 info、失败 warning，
        # 否则每次正常聊天都打一条 WARNING，真告警被淹没。
        (app.logger.info if ok else app.logger.warning)(
            "[mascot][upstream] uid=%s chars=%s ms=%s ok=%s",
            uid,
            len(message),
            elapsed_ms,
            ok,
        )


@app.route("/api/mascot/parse-record", methods=["POST"])
def mascot_parse_record_api():
    """对话式记一笔「解析→预览」：body {"message": str, "history": [...]}

    红线：本接口**绝不写库**，只返回结构化解析结果；用户点确认后由前端
    自行调用现有 POST /api/records 落库。身份沿用全局 before_request JWT 守卫，
    限流(_mascot_rate_ok) 与并发闸(_MASCOT_SEM) 与 /api/mascot/chat 共用同一套额度，
    避免新接口成为绕过限流的新入口。日志只记元数据，绝不记正文。
    """
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400

    message = data.get("message")
    if not isinstance(message, str) or not message.strip():
        return jsonify(error="说点什么再发给我吧"), 400

    # 没配密钥 = 功能不可用（503），不是用户写错（400）
    if not ai_service.is_configured():
        return (
            jsonify(error="聊天功能还没配置好（缺少 ZHIPU_API_KEY）"),
            503,
        )

    # 参数合法后才计次：无效请求不消耗用户额度
    user = getattr(g, "current_user", None) or {}
    uid = user.get("id") if isinstance(user, dict) else None
    uid = str(uid) if uid is not None else "anon"

    if not _mascot_rate_ok(uid):
        response = jsonify(error="说得有点快，歇一小会儿再聊？", code="rate_limited")
        response.status_code = 429
        response.headers["Retry-After"] = "30"
        return response

    if not _MASCOT_SEM.acquire(blocking=False):
        response = jsonify(error="我这边有点忙，稍等一下下", code="busy")
        response.status_code = 429
        response.headers["Retry-After"] = "5"
        return response

    history = data.get("history")
    if not isinstance(history, list):
        history = None

    started = time.perf_counter()
    ok = False
    intent = "-"
    try:
        result = ai_service.mascot_parse_record(message, history)
        # E1：旧接口回退路径同样补币种，保证 SSE / JSON 两条链路一致
        _mascot_attach_currency(result, message)
        intent = result.get("intent", "-")
        ok = True
        return jsonify(result)
    except ai_service.AIServiceUpstreamError as exc:
        return jsonify(error=str(exc)), 502
    except ai_service.AIServiceError as exc:
        return jsonify(error=str(exc)), 400
    finally:
        _MASCOT_SEM.release()
        elapsed_ms = int((time.perf_counter() - started) * 1000)
        # 只记元数据：uid / 入参字符数 / 耗时 / 意图 / 成败。
        # 绝不记 message、history 正文——记账内容属于用户隐私，不进日志。
        # S-4 修（V7b 验收 P3）：成功是常态，用 info；只有失败（参数错/上游走神）才 warning，
        # 否则每次正常解析都打一条 WARNING，把真正的告警淹掉。
        (app.logger.info if ok else app.logger.warning)(
            "[mascot-parse] uid=%s chars=%s ms=%s intent=%s ok=%s",
            uid,
            len(message),
            elapsed_ms,
            intent,
            ok,
        )


@app.route("/api/records", methods=["GET"])
def list_records():
    """读出账目，支持三个筛选条件（可叠加）：

    - ?account=微信        只看这个账户的流水
    - ?category_id=7       只看这个具体分类（一级或二级都行）
    - ?parent_id=1         只看这个一级分类，连同它下面的所有二级分类
    """
    account = (request.args.get("account") or "").strip() or None

    category_id = request.args.get("category_id")
    if category_id is not None and not str(category_id).strip():
        category_id = None
    elif category_id is not None:
        try:
            category_id = int(category_id)
        except (TypeError, ValueError):
            return jsonify(error="category_id 必须是整数"), 400

    parent_id = request.args.get("parent_id")
    if parent_id is not None and not str(parent_id).strip():
        parent_id = None
    elif parent_id is not None:
        try:
            parent_id = int(parent_id)
        except (TypeError, ValueError):
            return jsonify(error="parent_id 必须是整数"), 400

    rows = database.list_records(account, category_id, parent_id)
    return jsonify(
        count=len(rows),
        account=account,
        category_id=category_id,
        parent_id=parent_id,
        records=rows,
    )


@app.route("/api/search", methods=["GET"])
def search_records_api():
    """全局搜索（v0.11.8）：?q=关键词&limit=200，备注/分类/账户/金额随便搜。

    只读接口，和账单列表一样公开；前端拿到后每 10 条一批渲染成搜索浮窗。
    """
    keyword = (request.args.get("q") or "").strip()
    if not keyword:
        return jsonify(items=[], total=0)
    if len(keyword) > 50:
        return jsonify(error="关键词太长了，控制在 50 字以内"), 400
    raw_limit = request.args.get("limit", "200")
    try:
        limit = int(raw_limit)
    except (TypeError, ValueError):
        return jsonify(error="limit 必须是整数"), 400
    items = database.search_records(keyword, limit)
    return jsonify(items=items, total=len(items))


@app.route("/api/records/<int:record_id>", methods=["PUT"])
def update_record(record_id):
    """整条覆盖式更新一条账目，并修正余额。前端编辑时会把表单里的全部字段一起发上来。"""
    raw = request.get_json(silent=True)
    payload, error = _parse_record(raw)
    if error is not None:
        return error

    # v0.16.21：整条覆盖更新只覆盖「本次明确传了」的两个新字段；
    # 省略时传 None 让 DB 保留原值，避免编辑金额时把 AI 来源洗成 manual、
    # 或把用户设过的「不计入」开关悄悄打开。前端切换开关时显式传 0/1 即可。
    updated, error_message = database.update_record(
        record_id,
        payload["amount"],
        payload["category"],
        payload["note"],
        payload["date"],
        payload["account"],
        payload["type"],
        payload["category_id"],
        payload["formula"],
        payload["to_account"],
        payload["fee"],
        exclude_from_stats=payload["exclude_from_stats"]
        if "exclude_from_stats" in (raw or {}) else None,
        source=payload["source"] if "source" in (raw or {}) else None,
    )
    if error_message is not None:
        return jsonify(error=error_message), 400
    if not updated:
        return jsonify(error="记录不存在"), 404

    cache_ext.invalidate_record_caches()
    return jsonify(id=record_id, **payload)


@app.route("/api/records/<int:record_id>/reimbursement", methods=["PUT"])
def update_record_reimbursement(record_id):
    """只改一条账目的报销设置（开关 / 报销人 / 报销金额 / 已报销），不动金额与余额。"""
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400

    is_reimbursable = data.get("is_reimbursable", False)
    if not isinstance(is_reimbursable, bool):
        return jsonify(error="is_reimbursable 必须是布尔值"), 400

    contact_id = data.get("contact_id")
    if contact_id is not None and (
        isinstance(contact_id, bool) or not isinstance(contact_id, int)
    ):
        return jsonify(error="contact_id 必须是整数"), 400

    try:
        total_reimbursement = round(float(data.get("total_reimbursement") or 0), 2)
        reimbursed_amount = round(float(data.get("reimbursed_amount") or 0), 2)
    except (TypeError, ValueError):
        return jsonify(error="金额必须是数字"), 400

    updated, error_message = database.set_record_reimbursement(
        record_id,
        is_reimbursable,
        contact_id,
        total_reimbursement,
        reimbursed_amount,
    )
    if error_message is not None:
        return jsonify(error=error_message), 400
    if not updated:
        return jsonify(error="记录不存在"), 404

    return jsonify(record=database.get_record(record_id))


@app.route("/api/records/<int:record_id>", methods=["DELETE"])
def remove_record(record_id):
    """删除一条账目：移进回收站并回滚余额，id 不存在时返回 404。"""
    deleted = database.soft_delete_record(record_id)
    if not deleted:
        return jsonify(error="记录不存在"), 404
    cache_ext.invalidate_record_caches()
    return jsonify(deleted=record_id, trashed=True)


# ---------------- 回收站（旧版沿用） ----------------

@app.route("/api/records/trash", methods=["GET"])
def list_trash():
    """回收站：deleted_at 不为空的账目。"""
    records = database.list_deleted_records()
    return jsonify(count=len(records), records=records)


@app.route("/api/records/<int:record_id>/restore", methods=["PUT"])
def restore_record(record_id):
    """从回收站恢复一条账目，余额影响重新套上。"""
    restored = database.restore_record(record_id)
    if not restored:
        return jsonify(error="回收站里没有这条记录"), 404
    record = database.get_record(record_id)
    return jsonify(record=record)


@app.route("/api/records/<int:record_id>/purge", methods=["DELETE"])
def purge_record(record_id):
    """彻底删除：只允许删回收站里的账目。"""
    purged = database.purge_record(record_id)
    if not purged:
        return jsonify(error="回收站里没有这条记录"), 404
    return jsonify(purged=record_id)


# ---------------- 分类接口 ----------------

@app.route("/api/categories", methods=["GET"])
def list_categories():
    """两级分类树。一级分类带 children，前端拿它做级联下拉框。

    v0.13.1 停用语义：默认只返回启用中的分类；`?include_disabled=1` 返回全量，
    **仅允许分类管理弹窗的「已停用」管理区使用**（D18：编辑态走前端零请求合成，不用这个开关）。
    """
    include_disabled = request.args.get("include_disabled") in ("1", "true", "True")
    tree = database.list_categories_tree(include_disabled=include_disabled)
    total = sum(1 + len(node["children"]) for node in tree)
    return jsonify(count=len(tree), total=total, categories=tree)


@app.route("/api/categories", methods=["POST"])
def create_category():
    """新建分类。body: {"name": "咖啡", "parent_id": 1}（parent_id 省略 = 一级分类）"""
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400

    name = data.get("name")
    if not isinstance(name, str) or not name.strip():
        return jsonify(error="name 必须是非空字符串"), 400

    parent_id = data.get("parent_id")
    if parent_id is not None and (
        isinstance(parent_id, bool) or not isinstance(parent_id, int)
    ):
        return jsonify(error="parent_id 必须是整数或 null"), 400

    category_type = data.get("type")
    if category_type is not None and category_type not in ("expense", "income"):
        return jsonify(error="type 只能是 expense 或 income"), 400
    category, error = database.create_category(
        name.strip(),
        parent_id,
        category_type if category_type in ("expense", "income") else "expense",
    )
    if error is not None:
        # 同名冲突是「资源冲突」409，父级不存在之类是「参数不对」400
        status = 409 if "已存在" in error else 400
        return jsonify(error=error), status
    return jsonify(category), 201


@app.route("/api/categories/<int:category_id>", methods=["PUT"])
def rename_category(category_id):
    """给分类改名。body: {"name": "咖啡奶茶"}（只能改名，不能改父级）"""
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400

    name = data.get("name")
    if not isinstance(name, str) or not name.strip():
        return jsonify(error="name 必须是非空字符串"), 400

    category, error = database.rename_category(category_id, name.strip())
    if error is not None:
        if "不存在" in error:
            return jsonify(error=error), 404
        status = 409 if "已存在" in error else 400
        return jsonify(error=error), status
    return jsonify(category)


@app.route("/api/categories/<int:category_id>", methods=["DELETE"])
def remove_category(category_id):
    """删分类。还有子分类或还有账目在用它就拒绝（409），避免出现悬空引用。"""
    deleted, error = database.delete_category(category_id)
    if not deleted:
        if "不存在" in error:
            return jsonify(error=error), 404
        return jsonify(error=error), 409
    return jsonify(deleted=category_id)


@app.route("/api/categories/ensure-templates", methods=["POST"])
@login_required
def ensure_category_templates():
    """v0.13.1 A6：给当前登录用户补齐一整套默认分类模板（幂等），返回本次新增条数。

    - 登录后的静默兜底：失败由前端静默（仅 console 留痕），不打断登录流程；
    - 用户在设置 / 分类管理里手动点「同步默认分类」：失败要弹 Toast，故这里返回明确错误。
    「补缺不覆盖」：已经齐了返回 added=0，用户自己删过的分类不会被复活。
    """
    user_id = g.current_user.get("id")
    try:
        added = database.ensure_category_templates(user_id)
    except Exception as exc:  # noqa: BLE001 - 手动点击场景必须能看到错误，转 500 + 中文文案
        print("[v0.13.1] 补齐默认分类失败（用户 %s）：%s" % (user_id, exc), flush=True)
        return jsonify(error="补齐默认分类失败，请稍后重试"), 500
    return jsonify(added=added, categories=database.list_categories_tree())


@app.route("/api/categories/<int:category_id>/disabled", methods=["PATCH", "PUT"])
@login_required
def set_category_disabled(category_id):
    """停用 / 恢复分类（v0.13.1 T05）。body: {"disabled": true|false}

    PATCH 与 PUT 都接（设计文档 §5 写的是 PUT，前端契约写的是 PATCH，两种都能用）。
    「停用」≠「消失」（D16）：行保留、被历史账单引用的值仍可回读（D19），只是不再出现在新增场景的选项里。
    恢复二级分类时若上级仍是停用状态，返回 400「请先恢复上级分类」——
    否则会出现「提示恢复成功、但分类在默认树里看不见」的假成功。
    """
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400

    disabled = data.get("disabled")
    # 只认布尔（兼容 0/1 数字写法），避免 "false" 字符串被当成真值
    if isinstance(disabled, int) and not isinstance(disabled, bool) and disabled in (0, 1):
        disabled = bool(disabled)
    if not isinstance(disabled, bool):
        return jsonify(error="disabled 必须是 true 或 false"), 400

    category, error = database.set_category_disabled(category_id, disabled)
    if error is not None:
        status = 404 if "不存在" in error else 400
        return jsonify(error=error), status
    return jsonify(category=category, disabled=disabled)


@app.route("/api/categories/<int:category_id>/merge", methods=["POST", "PUT"])
@login_required
def merge_categories(category_id):
    """把当前分类合并到另一个分类（v0.13.1 T05）。body: {"target_id": <int>}

    合并语义（D12）：源分类下的账目全部改指向目标分类，源分类置为停用（不物理删除）。
    红线：只改分类字段，不动任何金额字段、不动 accounts.balance。
    """
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400

    target_id = data.get("target_id")
    if isinstance(target_id, bool) or not isinstance(target_id, int):
        return jsonify(error="target_id 必须是整数"), 400

    result, error = database.merge_categories(category_id, target_id)
    if error is not None:
        # 「分类不存在」→ 404（含跨用户：不泄露他人分类是否存在）；其余业务校验失败 → 400
        status = 404 if "不存在" in error else 400
        return jsonify(error=error), status

    return jsonify(
        ok=True,
        moved=result["moved"],
        migrated_records=result["migrated_records"],
        source_id=result["source_id"],
        target_id=result["target_id"],
        disabled_source_ids=result["disabled_source_ids"],
        source=result["source"],
        target=result["target"],
        # Q3：合并后前端直接用这份最新树整体覆盖 state.categories，避免四处增量拼接残留脏状态
        categories=database.list_categories_tree(),
    )


# ---------------- 账户接口 ----------------

@app.route("/api/accounts", methods=["GET"])
def list_accounts():
    """所有账户及当前余额、大类；groups 是按大类分好组的版本，前端下接用。"""
    # S1-1：请求内只查一次账户；分组复用同一份结果，不再内部重复 list_accounts
    rows = database.list_accounts_cached()
    return jsonify(
        count=len(rows),
        accounts=rows,
        groups=database.list_accounts_grouped(rows),
        group_names=list(database.ACCOUNT_GROUPS),
    )


@app.route("/api/accounts", methods=["POST"])
def create_account():
    """新建账户。body: {"name": "招行卡", "group_name": "储蓄账户", "balance": 0}"""
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400

    name = data.get("name")
    if not isinstance(name, str) or not name.strip():
        return jsonify(error="name 必须是非空字符串"), 400

    group_name = data.get("group_name", database.DEFAULT_GROUP)
    if not isinstance(group_name, str) or group_name not in database.ACCOUNT_GROUPS:
        return jsonify(
            error="group_name 只能是 " + " / ".join(database.ACCOUNT_GROUPS)
        ), 400

    balance = data.get("balance", 0)
    if isinstance(balance, bool) or not isinstance(balance, (int, float)):
        return jsonify(error="balance 必须是数字"), 400

    # v0.13.3：可选功能类型（normal / investment）；建成投资账户时幂等补「默认」子平台
    account_type = data.get("type", database.DEFAULT_ACCOUNT_TYPE)
    if not isinstance(account_type, str) or account_type not in database.ACCOUNT_TYPES:
        return jsonify(error="type 只能是 normal / investment"), 400

    # v0.16.31：币种缺省 CNY，显式传了必须是 161 种法定货币之一
    currency = exchange_service.DEFAULT_CURRENCY
    if "currency" in data and data.get("currency") not in (None, ""):
        code = exchange_service.normalize_code(data.get("currency"))
        if code is None or not exchange_service.is_supported(code):
            return jsonify(error="currency 必须是支持的三位 ISO 币种代码"), 400
        currency = code

    # v0.16.24 账户三类型：account_kind 优先，account_type 兼容；老 type 语义不变
    kind = _v024_account_kind(data, database.DEFAULT_ACCOUNT_KIND)
    if kind == "__invalid__":
        return jsonify(error="account_kind 只能是 " + " / ".join(database.ACCOUNT_KINDS)), 400
    try:
        extras, extra_error = _v024_account_extras(data, creating=True)
    except Exception as exc:  # noqa: BLE001
        return jsonify(error=str(exc)), 400
    if extra_error:
        return jsonify(error=extra_error), 400
    if kind == "credit" and extras.get("credit_limit", 0) <= 0:
        return jsonify(error="信贷账户必须填写大于 0 的信用额度"), 400
    if kind == "family" and extras.get("monthly_limit", 0) <= 0:
        extras["monthly_limit"] = database.FAMILY_DEFAULT_MONTHLY_LIMIT  # 默认 3000

    account, error = database.create_account(
        name.strip(), group_name, balance, account_type, kind=kind,
        currency=currency, **extras
    )
    if error is not None:
        status = 409 if "已存在" in error else 400
        return jsonify(error=error), status
    return jsonify(account), 201


@app.route("/api/accounts/<name>", methods=["PUT"])
def update_account(name):
    """改账户：余额和/或大类，至少给一个。

    body: {"balance": 1234.5} 或 {"group_name": "储蓄账户"} 或两个都给
    允许负数：信用卡、花呗这类账户余额本来就可能是负的。
    """
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400

    kind_fields = ("account_kind", "account_type", "credit_limit", "monthly_limit",
                   "used_this_month", "bill_day", "repay_day", "giver")
    if (
        "balance" not in data
        and "group_name" not in data
        and "new_name" not in data
        and "type" not in data
        and "currency" not in data
        and not any(key in data for key in kind_fields)
    ):
        return jsonify(error="至少要传 new_name / balance / group_name / type / account_kind / currency 之一"), 400

    # v0.11.6：账户改名（改名后后续余额/大类修改都作用在新名字上）
    final_name = name
    if "new_name" in data:
        new_name = data.get("new_name")
        if not isinstance(new_name, str) or not new_name.strip():
            return jsonify(error="new_name 必须是非空字符串"), 400
        renamed, rename_error = database.rename_account(name, new_name.strip())
        if rename_error is not None:
            status = 409 if "已存在" in rename_error else 400
            return jsonify(error=rename_error), status
        final_name = renamed["name"]

    balance = None
    if "balance" in data:
        balance = data["balance"]
        if isinstance(balance, bool) or not isinstance(balance, (int, float)):
            return jsonify(error="balance 必须是数字"), 400
        # 金额只保留到分，避免 12.345000000001 这种浮点尾巴进库
        balance = round(balance, 2)

    group_name = None
    if "group_name" in data:
        group_name = data["group_name"]
        if not isinstance(group_name, str) or group_name not in database.ACCOUNT_GROUPS:
            return jsonify(
                error="group_name 只能是 " + " / ".join(database.ACCOUNT_GROUPS)
            ), 400

    account_type = None
    if "type" in data:
        account_type = data["type"]
        if not isinstance(account_type, str) or account_type not in database.ACCOUNT_TYPES:
            return jsonify(error="type 只能是 normal / investment"), 400
        # 切到 investment 时数据库层会幂等补「默认」子平台；切回 normal 不删任何数据

    kind = _v024_account_kind(data, None)
    if kind == "__invalid__":
        return jsonify(error="account_kind 只能是 " + " / ".join(database.ACCOUNT_KINDS)), 400
    extras, extra_error = _v024_account_extras(data, creating=False)
    if extra_error:
        return jsonify(error=extra_error), 400
    # v0.16.31：不传 currency 时保留原值；显式传了必须是支持的 3 位 ISO 币种
    currency = None
    if "currency" in data and data.get("currency") not in (None, ""):
        code = exchange_service.normalize_code(data.get("currency"))
        if code is None or not exchange_service.is_supported(code):
            return jsonify(error="currency 必须是支持的三位 ISO 币种代码"), 400
        currency = code
    account, error = database.update_account(
        final_name, balance, group_name, account_type, kind=kind,
        currency=currency, **extras
    )
    if error is not None:
        return jsonify(error=error), 404 if "不存在" in error else 400
    return jsonify(account)


@app.route("/api/accounts/<name>", methods=["DELETE"])
def remove_account(name):
    """删账户。还有账目挂在这个账户下就拒绝（409）。"""
    deleted, error = database.delete_account(name)
    if not deleted:
        return jsonify(error=error), 404 if "不存在" in error else 409
    return jsonify(deleted=name)


@app.route("/api/accounts/<name>/adjust_balance", methods=["POST"])
def adjust_account_balance(name):
    """快捷改余额（v0.14.0-TST）：直接覆盖余额，并按差额生成一笔收入 / 支出流水。

    body: {"balance": 1234.5, "generate_record": true,
           "note": "账户余额修改", "category_id": 3, "date": "2026-11-05"}

    与 PUT /api/accounts/<name> 的区别：这里会把差额记成账单，让「改余额」在流水里
    留痕；PUT 仍是纯改字段、不产生流水（行内编辑表单继续用它）。
    """
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400

    # 兼容 balance / new_balance 两种键名，前端传哪个都不会 400
    new_balance = data.get("balance", data.get("new_balance"))
    if isinstance(new_balance, bool) or not isinstance(new_balance, (int, float)):
        return jsonify(error="balance 必须是数字"), 400
    if new_balance != new_balance or new_balance in (float("inf"), float("-inf")):
        return jsonify(error="balance 必须是有效数字"), 400

    generate_record = data.get("generate_record", True)
    if not isinstance(generate_record, bool):
        generate_record = bool(generate_record)

    note = data.get("note", "账户余额修改")
    if note is None:
        note = "账户余额修改"
    if not isinstance(note, str):
        return jsonify(error="note 必须是字符串"), 400

    category_id = data.get("category_id")
    if category_id in ("", None):
        category_id = None
    else:
        try:
            category_id = int(category_id)
        except (TypeError, ValueError):
            return jsonify(error="category_id 必须是整数"), 400

    record_date = data.get("date")
    if record_date in ("", None):
        record_date = None
    elif not isinstance(record_date, str) or not re.match(
        r"^\d{4}-\d{2}-\d{2}([ T]\d{2}:\d{2}(:\d{2})?)?$", record_date.strip()
    ):
        return jsonify(error="date 格式应为 YYYY-MM-DD"), 400

    result, error = database.adjust_account_balance(
        name,
        new_balance,
        generate_record=generate_record,
        note=note.strip()[:60],
        category_id=category_id,
        record_date=record_date,
    )
    if error is not None:
        return jsonify(error=error), 404 if "不存在" in error else 400

    # 回带最新账户（含 market_value / total），前端可直接替换 state.accounts 对应项，
    # 不用为了一个数字再拉一次 /api/accounts
    latest = next(
        (item for item in database.list_accounts() if item["name"] == name), None
    )
    payload = dict(result)
    payload["account_detail"] = latest
    # v0.14.1：平账会连带账户余额（statistics 的 balance_total），必须失效缓存
    cache_ext.invalidate_record_caches()
    return jsonify(payload)


@app.route("/api/accounts/merge", methods=["POST"])
def merge_accounts():
    """把 AI 自动建出来的账户合并进用户已有的账户（v0.11.6）。

    body {"source": "微信零钱通", "target": "微信"}：余额相加、账目/借贷迁移后删掉 source。
    """
    data = request.get_json(silent=True) or {}
    source = data.get("source")
    target = data.get("target")
    if not isinstance(source, str) or not source.strip():
        return jsonify(error="source 必须是非空字符串"), 400
    if not isinstance(target, str) or not target.strip():
        return jsonify(error="target 必须是非空字符串"), 400

    account, error_message = database.merge_account(source.strip(), target.strip())
    if error_message is not None:
        status = 404 if "不存在" in error_message else 400
        return jsonify(error=error_message), status
    return jsonify(merged=True, account=account)


@app.route("/api/accounts/batch/delete", methods=["POST"])
def batch_delete_accounts():
    """批量删除账户（v0.11.6）：逐个删，仍挂账目的账户会被跳过并回报原因。"""
    data = request.get_json(silent=True) or {}
    names = data.get("names")
    if not isinstance(names, list) or not names:
        return jsonify(error="names 必须是非空数组"), 400

    deleted = []
    failed = []
    for raw in names:
        if not isinstance(raw, str) or not raw.strip():
            continue
        name = raw.strip()
        ok, error_message = database.delete_account(name)
        if ok:
            deleted.append(name)
        else:
            failed.append({"name": name, "error": error_message})
    return jsonify(deleted=len(deleted), names=deleted, failed=failed)


# ---------------- 投资接口（v0.13.3） ----------------
#
# 全部落在 /api/invest/*，全部挂 @login_required，全部由 database._uid() 做用户隔离。
# 资金口径（team-lead 决策 B）：买入 = 扣 accounts.balance + 写/加仓 holdings，**不写 records**；
# 删除持仓 = 撤销式清仓退款。全项目只有 database.buy_holding / database.liquidate_holding
# 两处能动这两张表，本文件禁止出现第二条扣款路径。

# 单一错误码映射源：数据库层只回中文文案，状态码在这里统一决定，避免各路由各写一套
def _invest_status(error):
    """按数据库层返回的中文文案决定 HTTP 状态码。

    跨用户 / 不存在一律 404（**不用 403**，避免泄露「这条数据存在但不属于你」）。
    """
    if not error:
        return 200
    if "不存在" in error:
        return 404
    # 冲突类：同名 / 已存在 / 平台下还有持仓（先清仓再删）
    if "已有" in error or "同名" in error or "还有" in error:
        return 409
    return 400


def _to_number(value, default=0.0):
    """把请求里的数字字段转成 float；非数字 / 布尔一律回落默认值。"""
    if isinstance(value, bool) or value is None or value == "":
        return default
    try:
        return float(value)
    except (TypeError, ValueError):
        return default


# 资产类型 -> 中文品类：投资页选中标的时的展示文案（股票 / 基金 / 黄金）
_INVEST_CATEGORY_LABELS = {"stock": "股票", "fund": "基金", "gold": "黄金", "bond": "债券"}


@app.route("/api/invest/search", methods=["GET"])
@login_required
def invest_search():
    """标的代码 / 名称 / 拼音搜索（东方财富全市场，失败自动降级本地 Mock）。

    `?keyword=005827&limit=10` → 200 {total, items:[{ticker,name,asset_type,price,source}]}
    未命中返回 {total: 0, items: []}（**不是 404**），前端据此显示「没有找到匹配的标的」。
    """
    keyword = request.args.get("keyword", "")
    if not isinstance(keyword, str) or not keyword.strip():
        return jsonify(error="请输入标的名称或代码"), 400
    keyword = keyword.strip()
    if len(keyword) > 50:
        return jsonify(error="搜索关键字不能超过 50 个字"), 400

    limit = _to_number(request.args.get("limit", 10), 10)
    limit = int(limit)
    if limit <= 0 or limit > 50:
        limit = 10

    items, fallback, reason = invest_eastmoney.search_with_fallback_info(keyword, limit)
    if fallback:
        app.logger.warning("[v0.13.4][投资搜索][东财不可用，回退本地字典] %s: %s", keyword, reason)
    # 两种字段名一起下发：code/name/category/type 是新契约，
    # ticker/asset_type/price 是 v0.13.3 前端已在用的旧字段，改契约要同时改前端，没到那一步。
    out = [
        {
            "code": it.get("ticker"),
            "name": it.get("name"),
            "category": _INVEST_CATEGORY_LABELS.get(it.get("asset_type"), "其他"),
            "type": it.get("asset_type"),
            "ticker": it.get("ticker"),
            "asset_type": it.get("asset_type"),
            "price": it.get("price", 0),
            "source": it.get("source"),
        }
        for it in items
    ]
    resp = {"total": len(out), "items": out, "fallback": fallback}
    if fallback:
        # 降级时必须让前端说清楚，别让用户以为「本地字典就是全部市场」
        resp["notice"] = "东方财富接口暂时不可用，已回退本地字典，结果可能不全"
    return jsonify(**resp)


@app.route("/api/invest/board", methods=["GET"])
@login_required
def invest_board():
    """投资看板聚合数据：一次请求拿全持仓 Tab 需要的全部数据。

    `?account=天天基金` → 200 {account, total_market_value, total_cost, day_pl, platforms}
    市值 / 盈亏一律服务端算好下发，前端不做二次计算。
    """
    account = request.args.get("account", "")
    if not isinstance(account, str) or not account.strip():
        return jsonify(error="请先指定要查看的投资账户"), 400

    board, error = database.list_invest_board(account.strip())
    if error is not None:
        return jsonify(error=error), _invest_status(error)
    return jsonify(board)


@app.route("/api/invest/overview", methods=["GET"])
@login_required
def invest_overview():
    """全部投资账户总览：一次请求拿所有账户的持仓与盈亏汇总。

    语义：`/api/invest/board` 是「单账户」，本接口是「跨账户扁平聚合」。
    用户不必先进资产页挑账户，在「我的」页就能看到全部持仓。

    返回 200：
    {
      total_market_value, total_cost, total_pl, day_pl,
      market_available,               # 是否至少有一个持仓同步过行情价
      accounts: [{name, market_value, cost, pl, pl_percent, holdings_count}],
      holdings: [{account, platform, platform_id, id, name, ticker, asset_type,
                  shares, cost_price, current_price, market_value, pl, pl_percent,
                  price_source}]
    }
    无投资账户时返回全 0 + 空数组（**不是 404 / 不是 500**），前端直接显示空态。
    单个账户聚合失败只跳过该账户并记日志，绝不让整页 500。
    """
    empty = {
        "total_market_value": 0.0,
        "total_cost": 0.0,
        "total_pl": 0.0,
        "day_pl": 0.0,
        "market_available": False,
        "accounts": [],
        "holdings": [],
    }

    try:
        accounts = database.list_accounts()
    except Exception as exc:  # noqa: BLE001 - 账户读取失败才整体报错，且要说清原因
        app.logger.warning("[投资总览] 读取账户列表失败: %s", exc)
        return jsonify(error="读取投资账户失败，请稍后重试"), 500

    # 用户隔离已由 database.list_accounts() 内部按 user_id 完成，这里只做类型筛选
    invest_names = [
        acc.get("name") for acc in accounts if acc.get("type") == "investment"
    ]
    if not invest_names:
        return jsonify(**empty)

    total_market_value = 0.0
    total_cost = 0.0
    total_day_pl = 0.0
    market_available = False
    account_items = []
    flat_holdings = []
    skipped = []

    for name in invest_names:
        try:
            board, error = database.list_invest_board(name)
        except Exception as exc:  # noqa: BLE001 - 单账户异常必须隔离
            app.logger.warning("[投资总览] 账户「%s」聚合异常: %s", name, exc)
            skipped.append(name)
            continue
        if error is not None:
            # 例如账户刚被改成普通账户 / 平台数据异常，跳过即可，不影响其它账户
            app.logger.info("[投资总览] 跳过账户「%s」: %s", name, error)
            skipped.append(name)
            continue

        market_value = round(float(board.get("total_market_value") or 0), 2)
        cost = round(float(board.get("total_cost") or 0), 2)
        profit = round(market_value - cost, 2)
        profit_percent = round(profit / cost * 100, 2) if cost > 0 else 0.0
        day_pl_obj = board.get("day_pl") or {}
        day_amount = round(float(day_pl_obj.get("amount") or 0), 2)

        holdings_count = 0
        for platform in board.get("platforms") or []:
            platform_name = platform.get("name") or ""
            platform_id = platform.get("id")
            for holding in platform.get("holdings") or []:
                # price 是后端唯一对外可见单价（有行情价用行情价，否则回落成本价）
                visible_price = round(float(holding.get("price") or 0), 4)
                price_source = holding.get("price_source") or "cost"
                if price_source == "market":
                    market_available = True
                flat_holdings.append(
                    {
                        "account": name,
                        "platform": platform_name,
                        "platform_id": platform_id,
                        "id": holding.get("id"),
                        "name": holding.get("name") or "",
                        "ticker": holding.get("ticker") or "",
                        "asset_type": holding.get("asset_type") or "",
                        "shares": round(float(holding.get("shares") or 0), 4),
                        "cost_price": round(float(holding.get("cost_price") or 0), 4),
                        "current_price": visible_price,
                        "market_value": round(float(holding.get("market_value") or 0), 2),
                        "pl": round(float(holding.get("pl") or 0), 2),
                        "pl_percent": round(float(holding.get("pl_percent") or 0), 2),
                        "price_source": price_source,
                    }
                )
                holdings_count += 1

        account_items.append(
            {
                "name": name,
                "market_value": market_value,
                "cost": cost,
                "pl": profit,
                "pl_percent": profit_percent,
                "holdings_count": holdings_count,
            }
        )
        total_market_value += market_value
        total_cost += cost
        total_day_pl += day_amount

    # 市值从高到低，用户一眼看到钱在哪
    account_items.sort(key=lambda item: item["market_value"], reverse=True)
    # 持仓按市值降序 + 二级按账户名，保证每次刷新顺序稳定
    flat_holdings.sort(key=lambda item: (-item["market_value"], item["account"], item["id"] or 0))

    total_market_value = round(total_market_value, 2)
    total_cost = round(total_cost, 2)
    resp = {
        "total_market_value": total_market_value,
        "total_cost": total_cost,
        "total_pl": round(total_market_value - total_cost, 2),
        "day_pl": round(total_day_pl, 2),
        "market_available": market_available,
        "accounts": account_items,
        "holdings": flat_holdings,
    }
    if skipped:
        resp["skipped_accounts"] = skipped
    return jsonify(resp)


# ---------------- 投资 K 线 / 行情（v0.15） ----------------
# 数据链路：东方财富历史 K 线（push2his，无鉴权）→ 30 分钟进程内缓存 → 前端 ECharts。
# 上游任何异常都必须降级为本地点位（source="mock"）并显式 degraded，绝不 500。
_INVEST_KLINE_TTL_SECONDS = 30 * 60
_INVEST_KLINE_PERIODS = ("day", "week", "month")
_INVEST_KLINE_CACHE_MAX = 256
_INVEST_QUOTE_MAX_CODES = 20
_invest_kline_cache = {}
_invest_kline_cache_lock = threading.Lock()
# v0.16.34.13：批量报价短缓存（30s）——行情 30s 内不会变，避免切页反复等东财 4s 超时
_INVEST_QUOTE_TTL_SECONDS = 30
_INVEST_QUOTE_CACHE_MAX = 128
_invest_quote_cache = {}
_invest_quote_cache_lock = threading.Lock()


def _quote_cache_get(key):
    now = time.time()
    with _invest_quote_cache_lock:
        entry = _invest_quote_cache.get(key)
        if not entry:
            return None
        if now - entry["at"] > _INVEST_QUOTE_TTL_SECONDS:
            _invest_quote_cache.pop(key, None)
            return None
        return entry["payload"]


def _quote_cache_put(key, payload):
    with _invest_quote_cache_lock:
        if len(_invest_quote_cache) >= _INVEST_QUOTE_CACHE_MAX:
            overflow = _INVEST_QUOTE_CACHE_MAX // 4
            for old_key, _ in sorted(
                _invest_quote_cache.items(), key=lambda kv: kv[1]["at"]
            )[: max(1, overflow)]:
                _invest_quote_cache.pop(old_key, None)
        _invest_quote_cache[key] = {"at": time.time(), "payload": payload}


def _invest_time_text():
    return datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def _invest_kline_cache_get(key):
    now = time.time()
    with _invest_kline_cache_lock:
        entry = _invest_kline_cache.get(key)
        if not entry:
            return None
        if now - entry["at"] > _INVEST_KLINE_TTL_SECONDS:
            _invest_kline_cache.pop(key, None)
            return None
        return entry["payload"]


def _invest_kline_cache_put(key, payload):
    with _invest_kline_cache_lock:
        if len(_invest_kline_cache) >= _INVEST_KLINE_CACHE_MAX:
            overflow = _INVEST_KLINE_CACHE_MAX // 4
            for old_key, _ in sorted(
                _invest_kline_cache.items(), key=lambda kv: kv[1]["at"]
            )[: max(1, overflow)]:
                _invest_kline_cache.pop(old_key, None)
        _invest_kline_cache[key] = {"at": time.time(), "payload": payload}


def _invest_fetch_quotes(codes):
    """批量取行情：东财优先，异常/空结果降级本地参考价，返回 (quotes, degraded, notice)。"""
    # v0.16.34.13：报价短缓存（30s）。投资页频繁切换/刷新时不再每次等东财 4s 超时。
    # key 用排序后的代码元组，顺序不同但标的相同也算命中；降级结果也缓存，
    # 避免上游故障时对同一批代码反复打 4s 超时请求。
    cache_key = tuple(sorted(set(codes)))
    cached = _quote_cache_get(cache_key)
    if cached is not None:
        return cached
    try:
        quotes = invest_eastmoney.fetch_quote_batch(codes)
    except Exception as exc:  # noqa: BLE001 - 上游异常一律降级，不许冒泡成 500
        app.logger.warning("[行情] 东方财富报价失败，降级本地参考价: %s", exc)
        result = (invest_mock.quote_batch(codes), True, "行情服务暂时不可用，当前为本地参考价，仅供界面预览")
        _quote_cache_put(cache_key, result)
        return result
    if not quotes:
        result = (invest_mock.quote_batch(codes), True, "东方财富未返回报价，当前为本地参考价，仅供界面预览")
        _quote_cache_put(cache_key, result)
        return result
    result = (quotes, False, None)
    _quote_cache_put(cache_key, result)
    return result


@app.route("/api/invest/kline", methods=["GET"])
@login_required
def invest_kline():
    """历史 K 线：?code=600519&period=day|week|month&limit=240。

    返回标准化 OHLCV：{code, period, name, source, count, points:[{date,open,close,low,high,volume}]}
    30 分钟内同一 (code, period, limit) 命中服务端缓存（cached=true）。
    """
    code = (request.args.get("code") or "").strip()
    if not code:
        return jsonify(error="请传入标的代码"), 400
    if len(code) > 20:
        return jsonify(error="标的代码最长 20 个字符"), 400

    period = (request.args.get("period") or "day").strip().lower()
    if period not in _INVEST_KLINE_PERIODS:
        return jsonify(error="period 仅支持 day / week / month"), 400

    raw_limit = request.args.get("limit")
    if raw_limit in (None, ""):
        limit = invest_eastmoney.KLINE_DEFAULT_LIMITS.get(period, 240)
    else:
        try:
            limit = int(float(raw_limit))
        except (TypeError, ValueError):
            return jsonify(error="limit 必须是正整数"), 400
        if limit <= 0:
            return jsonify(error="limit 必须是正整数"), 400
    limit = max(1, min(limit, invest_eastmoney.KLINE_MAX_LIMIT))

    cache_key = (code.upper(), period, limit)
    cached_payload = _invest_kline_cache_get(cache_key)
    if cached_payload is not None:
        data = dict(cached_payload)
        data["cached"] = True
        return jsonify(**data)

    degraded = False
    notice = None
    try:
        result = invest_eastmoney.fetch_kline(code, period, limit)
    except Exception as exc:  # noqa: BLE001 - 断网/上游改版都只降级
        app.logger.warning("[K线] 东方财富不可用，降级本地模拟曲线: %s", exc)
        result = {
            "code": code,
            "period": period,
            "name": invest_mock.display_name(code),
            "source": "mock",
            "points": invest_mock.synthetic_kline(code, period, limit),
        }
        degraded = True
        notice = "行情服务暂时不可用，当前为本地模拟曲线，仅供界面预览"

    points = result.get("points") or []
    payload = {
        "code": result.get("code") or code,
        "period": result.get("period") or period,
        "name": result.get("name") or invest_mock.display_name(code),
        "source": result.get("source") or "eastmoney",
        "degraded": degraded,
        "notice": notice,
        "count": len(points),
        "points": points,
        "cached": False,
        "fetched_at": _invest_time_text(),
    }
    # 只缓存成功结果：断网时每次重试都能重新试探上游，不被坏结果锁 30 分钟
    if not degraded and points:
        _invest_kline_cache_put(cache_key, payload)
    return jsonify(**payload)


@app.route("/api/invest/quote", methods=["GET"])
@login_required
def invest_quote():
    """批量报价：?code=600519,510300 → {total, requested, items:[{code,name,price,...}]}。"""
    raw = request.args.get("codes") or request.args.get("code") or ""
    codes = []
    seen = set()
    for part in re.split(r"[,;，；\s]+", raw):
        code = part.strip()
        if not code or code in seen:
            continue
        seen.add(code)
        codes.append(code)
    if not codes:
        return jsonify(error="请传入标的代码"), 400
    if len(codes) > _INVEST_QUOTE_MAX_CODES:
        return jsonify(error="一次最多查询 %d 个标的" % _INVEST_QUOTE_MAX_CODES), 400

    quotes, degraded, notice = _invest_fetch_quotes(codes)
    items = quotes or []
    payload = {
        "total": len(items),
        "requested": len(codes),
        "items": items,
        "degraded": degraded,
    }
    if notice:
        payload["notice"] = notice
    return jsonify(**payload)


@app.route("/api/invest/quotes/sync", methods=["POST"])
@login_required
def invest_quotes_sync():
    """把最新行情价写回持仓：只 UPDATE holdings.current_price，不碰份额/成本/余额。"""
    body = request.get_json(silent=True)
    if not isinstance(body, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400
    account = body.get("account")
    if not isinstance(account, str) or not account.strip():
        return jsonify(error="请先指定要同步的投资账户"), 400
    account = account.strip()

    items, error = database.list_holding_tickers(account)
    if error is not None:
        return jsonify(error=error), _invest_status(error)

    tickers = [it["ticker"] for it in (items or []) if (it.get("ticker") or "").strip()]
    if not tickers:
        return jsonify(
            account=account,
            updated=0,
            skipped=0,
            missing=0,
            quotes=[],
            degraded=False,
            notice="这个账户还没有带标的代码的持仓",
            synced_at=_invest_time_text(),
        )

    quotes, degraded, notice = _invest_fetch_quotes(tickers)
    price_map = {}
    for quote in quotes or []:
        try:
            price = float(quote.get("price") or 0)
        except (TypeError, ValueError):
            continue
        if price > 0:
            price_map[str(quote.get("code") or "").strip()] = price

    updated, skipped, apply_error = database.apply_holding_quotes(account, price_map)
    if apply_error is not None:
        return jsonify(error=apply_error), _invest_status(apply_error)

    payload = {
        "account": account,
        "updated": updated,
        "skipped": skipped,
        "missing": max(0, len(tickers) - len(price_map)),
        "quotes": quotes or [],
        "degraded": degraded,
        "synced_at": _invest_time_text(),
    }
    if notice:
        payload["notice"] = notice
    return jsonify(**payload)


@app.route("/api/invest/platforms", methods=["GET"])
@login_required
def list_invest_platforms():
    """某投资账户下的子平台列表（带持仓数与市值），给「新建持仓」弹窗的下拉用。"""
    account = request.args.get("account", "")
    if not isinstance(account, str) or not account.strip():
        return jsonify(error="请先指定投资账户"), 400

    platforms, error = database.list_invest_platforms(account.strip())
    if error is not None:
        return jsonify(error=error), _invest_status(error)
    return jsonify(count=len(platforms), platforms=platforms, account=account.strip())


@app.route("/api/invest/platforms", methods=["POST"])
@login_required
def create_invest_platform():
    """新建子平台。body: {"account": "天天基金", "name": "支付宝"}"""
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400

    account = data.get("account")
    if not isinstance(account, str) or not account.strip():
        return jsonify(error="请先指定投资账户"), 400
    name = data.get("name")
    if not isinstance(name, str) or not name.strip():
        return jsonify(error="平台名称不能为空"), 400

    platform, error = database.create_platform(account.strip(), name.strip())
    if error is not None:
        return jsonify(error=error), _invest_status(error)
    return jsonify(platform), 201


@app.route("/api/invest/platforms/<int:pid>", methods=["PUT"])
@login_required
def update_invest_platform(pid):
    """子平台改名。body: {"name": "支付宝"}"""
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400

    name = data.get("name")
    if not isinstance(name, str) or not name.strip():
        return jsonify(error="平台名称不能为空"), 400

    platform, error = database.rename_platform(pid, name.strip())
    if error is not None:
        return jsonify(error=error), _invest_status(error)
    return jsonify(platform)


@app.route("/api/invest/platforms/<int:pid>", methods=["DELETE"])
@login_required
def delete_invest_platform(pid):
    """删子平台。平台下还有持仓就拒绝（409），先清仓再删——删空平台不涉及任何资金。"""
    deleted, error = database.delete_platform(pid)
    if not deleted:
        return jsonify(error=error), _invest_status(error)
    return jsonify(deleted=pid)


@app.route("/api/invest/holdings", methods=["POST"])
@login_required
def create_invest_holding():
    """**全局唯一的投资入账口**（手动建仓 / AI 确认建仓 / 未来的 CSV 导入都走这里）。

    body: {
      "account": "天天基金", "platform_id": 3, "ticker": "005827",
      "name": "易方达蓝筹精选", "asset_type": "fund",
      "shares": 1000, "cost_price": 1.0, "amount": 1000,
      "dca": {"amount": 500, "frequency": "monthly", "next_date": "2026-11-01"}
    }
    201 {holding, platform, dca, record, balance}
    """
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400

    account = data.get("account")
    if not isinstance(account, str) or not account.strip():
        return jsonify(error="请先指定投资账户"), 400
    name = data.get("name")
    if not isinstance(name, str) or not name.strip():
        return jsonify(error="请填写标的名称"), 400

    # 决策 D 的写入侧：只允许在**建仓**时给定金额三要素，改只能改元信息
    price = data.get("price")
    if price is None:
        price = data.get("cost_price")
    dca = data.get("dca")
    if not isinstance(dca, dict):
        dca = None

    # v0.13.3：扣款来源账户（可选）。空串 = 用投资账户自己的可用资金。
    source_account = data.get("source_account", "")
    if source_account is None:
        source_account = ""
    if not isinstance(source_account, str):
        return jsonify(error="source_account 必须是账户名"), 400

    payload, error = database.buy_holding(
        account.strip(),
        platform_id=data.get("platform_id"),
        name=name.strip(),
        ticker=str(data.get("ticker") or "").strip(),
        asset_type=data.get("asset_type", database.DEFAULT_ASSET_TYPE),
        shares=_to_number(data.get("shares"), 0),
        price=_to_number(price, 0),
        amount=_to_number(data.get("amount"), 0),
        dca=dca,
        source_account=source_account.strip(),
    )
    if error is not None:
        return jsonify(error=error), _invest_status(error)
    return jsonify(payload), 201


@app.route("/api/invest/holdings/<int:hid>", methods=["PUT"])
@login_required
def update_invest_holding(hid):
    """改持仓**元信息**（名称 / 代码 / 资产类型 / 平台）。

    决策 D：**份额与成本一律不许改**——金额填错请走「删除（清仓退款）后重建」，
    否则 shares / cost_price / cost_total 三者漂移，勾稽再也对齐不上。
    """
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400

    for forbidden in ("shares", "cost_price", "price", "cost_total", "amount"):
        if forbidden in data:
            return jsonify(
                error="份额与成本不支持修改，金额填错了请先清仓再重新建仓"
            ), 400

    allowed = ("name", "ticker", "asset_type", "platform_id")
    if not any(key in data for key in allowed):
        return jsonify(error="至少要传 name / ticker / asset_type / platform_id 之一"), 400

    if "name" in data and (not isinstance(data["name"], str) or not data["name"].strip()):
        return jsonify(error="标的名称不能为空"), 400

    holding, error = database.update_holding_meta(
        hid,
        name=data["name"].strip() if "name" in data else None,
        ticker=data.get("ticker"),
        asset_type=data.get("asset_type"),
        platform_id=data.get("platform_id"),
    )
    if error is not None:
        return jsonify(error=error), _invest_status(error)
    return jsonify(holding)


@app.route("/api/invest/holdings/<int:hid>", methods=["DELETE"])
@login_required
def delete_invest_holding(hid):
    """撤销式清仓：可用资金加回累计成本并删除持仓，该持仓的定投计划一并暂停。"""
    payload, error = database.liquidate_holding(hid)
    if error is not None:
        return jsonify(error=error), _invest_status(error)
    return jsonify(payload)


@app.route("/api/invest/dca-plans", methods=["POST"])
@login_required
def create_dca_plan():
    """给持仓挂一条定投计划。本期只落库 + 展示，不自动生成任何账目。

    body: {"holding_id": 5, "amount": 500, "frequency": "monthly", "next_date": "2026-11-01"}
    """
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400

    holding_id = data.get("holding_id")
    try:
        holding_id = int(holding_id)
    except (TypeError, ValueError):
        return jsonify(error="holding_id 必须是整数"), 400

    if "amount" not in data:
        return jsonify(error="请填写定投金额"), 400

    plan, error = database.create_dca_plan(
        holding_id,
        _to_number(data.get("amount"), 0),
        frequency=data.get("frequency"),
        next_date=str(data.get("next_date") or "").strip(),
        status=data.get("status"),
    )
    if error is not None:
        return jsonify(error=error), _invest_status(error)
    return jsonify(plan), 201


@app.route("/api/invest/dca-plans/<int:did>", methods=["PUT"])
@login_required
def update_dca_plan(did):
    """改定投计划（金额 / 频率 / 下次扣款日 / 状态），只改计划本身，不产生任何账目。"""
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400

    plan, error = database.update_dca_plan(
        did,
        amount=data.get("amount"),
        frequency=data.get("frequency"),
        next_date=data.get("next_date"),
        status=data.get("status"),
    )
    if error is not None:
        return jsonify(error=error), _invest_status(error)
    return jsonify(plan)


@app.route("/api/invest/dca-plans/<int:did>", methods=["DELETE"])
@login_required
def delete_dca_plan(did):
    """删定投计划。计划不牵涉任何余额，可安全物理删除。"""
    deleted, error = database.delete_dca_plan(did)
    if not deleted:
        return jsonify(error=error), _invest_status(error)
    return jsonify(deleted=did)


@app.route("/api/records/batch/delete", methods=["POST"])
def batch_delete_records():
    """批量删账单（v0.11.6）：走软删除，每条都按原有规则回滚账户余额。"""
    data = request.get_json(silent=True) or {}
    ids = data.get("ids")
    if not isinstance(ids, list) or not ids:
        return jsonify(error="ids 必须是非空数组"), 400

    deleted = 0
    failed = []
    for raw in ids:
        try:
            record_id = int(raw)
        except (TypeError, ValueError):
            failed.append({"id": raw, "error": "id 必须是整数"})
            continue
        try:
            ok = database.delete_record(record_id)
        except database.RecordError as exc:
            failed.append({"id": record_id, "error": str(exc)})
            continue
        if ok:
            deleted += 1
        else:
            failed.append({"id": record_id, "error": "账单不存在或已删除"})
    return jsonify(deleted=deleted, failed=failed)


@app.route("/api/records/batch/category", methods=["PUT"])
def batch_update_record_category():
    """批量改分类（v0.11.6）：只动分类字段，不重算余额。"""
    data = request.get_json(silent=True) or {}
    ids = data.get("ids")
    category = data.get("category")
    if not isinstance(ids, list) or not ids:
        return jsonify(error="ids 必须是非空数组"), 400
    if not isinstance(category, str) or not category.strip():
        return jsonify(error="category 必须是非空字符串"), 400

    changed, error_message = database.set_records_category(ids, category.strip())
    if error_message is not None:
        return jsonify(error=error_message), 400
    return jsonify(updated=changed)


@app.route("/api/statistics", methods=["GET"])
def statistics():
    """总览：总收入、总支出、总余额，给首页三张卡片用。

    v0.14.1：结果走 cache_ext 的 @cache.memoize(timeout=600)。缓存 key 显式
    带 uid，且把同一个 uid 传给 database.get_statistics(user_id=...)，
    key 与 SQL 用同一个值，不会因为请求上下文串到别的用户。
    """
    uid = database.current_user_id()
    return jsonify(cache_ext.statistics_data(uid))


@app.route("/api/records/recent_7_days", methods=["GET"])
def recent_7_days():
    """近 7 天收支趋势（图表数据），同样按 uid 维度 memoize(600s)。"""
    uid = database.current_user_id()
    return jsonify(cache_ext.recent_7_days_data(uid))


@app.after_request
def _invalidate_caches_after_write(response):
    """缓存失效总闸门：任何成功的写请求之后清掉统计 / 近 7 天缓存。

    项目里写路径有几十条（普通记账、AI 记账、图片记账、导入确认、批量删除、
    还原 / 彻底删除、报销、账户调平、账户合并、借贷结清……），逐条在函数末尾
    补 delete_memoized 一定会漏。这里在「响应即将发出」时统一清一次，等价于
    在每条写逻辑末尾执行且不会漏；几个主写接口里另外显式调了一次做双保险。
    只对 2xx 生效：失败的请求没改数据，不必白白失效。
    """
    if (
        request.method in ("POST", "PUT", "PATCH", "DELETE")
        and response.status_code < 400
    ):
        cache_ext.invalidate_record_caches()
    return response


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


@app.route("/api/notifications", methods=["GET"])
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


@app.route("/api/notifications", methods=["POST"])
def create_notification():
    """后台手动写一条通知（v0.11.3：一律进「待审核草稿」，必须人工点发布才对外）。"""
    denied = _require_rbac_admin()
    if denied is not None:
        return denied
    data = request.get_json(silent=True) or {}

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


@app.route("/api/notifications/<int:notify_id>", methods=["PUT"])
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


@app.route("/api/notifications/<int:notify_id>", methods=["DELETE"])
def delete_notification(notify_id):
    """删通知。找不到就是 404，前端 Toast 直接显示。"""
    denied = _require_rbac_admin()
    if denied is not None:
        return denied
    if not database.delete_notification(notify_id):
        return jsonify(error="通知不存在"), 404
    return jsonify(deleted=notify_id)


@app.route("/api/notifications/draft", methods=["POST"])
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


@app.route("/api/notifications/<int:notify_id>/publish", methods=["PUT"])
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


@app.route("/api/notices/active_temp", methods=["GET"])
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


@app.route("/api/admin/temp-notices", methods=["GET"])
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


@app.route("/api/admin/temp-notices", methods=["POST"])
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


@app.route("/api/admin/temp-notices/<int:notice_id>", methods=["PUT"])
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


@app.route("/api/admin/temp-notices/<int:notice_id>", methods=["DELETE"])
def admin_delete_temp_notice(notice_id):
    denied = _require_rbac_admin()
    if denied is not None:
        return denied
    if not database.delete_temp_notice(notice_id):
        return jsonify(error="滚动通知不存在"), 404
    return jsonify(ok=True, id=notice_id)


def _save_upload_image(upload):
    """校验并保存一张图片；返回 (url, None)，失败返回 (None, 中文错误)。"""
    if upload is None or not upload.filename:
        return None, "没有收到文件，字段名应为 file"

    ext = os.path.splitext(upload.filename)[1].lower()
    if ext not in ALLOWED_IMAGE_EXTENSIONS:
        return None, "只支持 png / jpg / jpeg / gif / webp 图片"

    data = upload.read()
    if not data:
        return None, "图片是空文件"
    if len(data) > MAX_UPLOAD_BYTES:
        return None, "图片不能超过 5MB"

    # 文件名用 uuid 重命名：避免中文名、空格、同名覆盖，也顺带切断路径穿越
    filename = uuid.uuid4().hex + ext
    with open(os.path.join(UPLOAD_DIR, filename), "wb") as handle:
        handle.write(data)
    return "/static/uploads/" + filename, None


def _save_avatar_image(upload):
    """头像专用落盘：存进 static/uploads/avatars/，文件名 uuid 防重名、防路径穿越。

    返回 (访问路径 /static/uploads/avatars/<uuid>.<ext>, None)，失败返回 (None, 中文错误)。
    DB 只存这个相对路径，重启后 Flask 仍能通过 /static 直接服务。
    """
    if upload is None or not upload.filename:
        return None, "没有收到文件，字段名应为 file"
    ext = os.path.splitext(upload.filename)[1].lower()
    if ext not in ALLOWED_IMAGE_EXTENSIONS:
        return None, "只支持 png / jpg / jpeg / gif / webp 图片"
    data = upload.read()
    if not data:
        return None, "图片是空文件"
    if len(data) > MAX_UPLOAD_BYTES:
        return None, "图片不能超过 5MB"
    # 目录可能被人手动删掉，写前兜底补建
    os.makedirs(AVATAR_DIR, exist_ok=True)
    filename = uuid.uuid4().hex + ext
    with open(os.path.join(AVATAR_DIR, filename), "wb") as handle:
        handle.write(data)
    return "/static/uploads/avatars/" + filename, None


def _delete_avatar_file(url):
    """删除被替换掉的旧头像文件；只认 /static/uploads/avatars/ 前缀，绝不接受任意路径。"""
    prefix = "/static/uploads/avatars/"
    if not url or not url.startswith(prefix):
        return
    name = url[len(prefix):]
    # 阻断任何路径穿越（如 ../）；只接受纯文件名
    if name != os.path.basename(name) or not name:
        return
    path = os.path.join(AVATAR_DIR, name)
    try:
        if os.path.isfile(path):
            os.remove(path)
    except OSError:
        pass


@app.route("/api/upload", methods=["POST"])
def upload_image():
    """接收 multipart 表单里的 file 字段，存进 static/uploads，返回可直接访问的 URL。"""
    url, error = _save_upload_image(request.files.get("file"))
    if error:
        return jsonify(error=error), 400
    return jsonify(url=url, filename=url.rsplit("/", 1)[-1]), 201


# ---------------- 访问密码接口（v0.11.1） ----------------


@app.route("/api/access/config", methods=["GET"])
def access_config():
    """前端启动先问这个：有没有设密码、验证超时多久。"""
    return jsonify(database.get_access_config())


@app.route("/api/access/verify", methods=["POST"])
def access_verify():
    """交密码换 token；没设密码也发一个 token，前端逻辑保持统一。"""
    data = request.get_json(silent=True) or {}
    config = database.get_access_config()

    if config["protected"]:
        password = data.get("password")
        if not isinstance(password, str) or not password:
            return jsonify(error="请输入访问密码", code="access_denied"), 400
        if not database.verify_access_password(password):
            return jsonify(error="密码不正确，请重新输入", code="access_denied"), 401

    token = database.create_access_session()
    return jsonify(
        ok=True,
        token=token,
        protected=config["protected"],
        timeout_minutes=config["timeout_minutes"],
    )


@app.route("/api/access/passwords", methods=["GET"])
def access_passwords():
    """后台设置面板：密码列表（只有掩码序号）+ 当前超时。"""
    config = database.get_access_config()
    return jsonify(
        passwords=database.list_access_passwords(),
        timeout_minutes=config["timeout_minutes"],
        protected=config["protected"],
    )


@app.route("/api/access/passwords/reveal", methods=["POST"])
def reveal_access_password():
    """查看明文密码（v0.11.2）：必须现场交当前密码，独立二次验证。

    这里刻意不走 _fresh_admin_check：5 分钟内免密也不放行，必须每次重新输入。
    """
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400

    password = data.get("password")
    if not isinstance(password, str) or not password:
        return jsonify(error="请输入当前密码", code="access_denied"), 400

    ok, error, plain = database.reveal_access_password(data.get("index"), password)
    if not ok:
        code = "access_denied" if error == "当前密码不正确" else "bad_request"
        status = 401 if code == "access_denied" else 400
        return jsonify(error=error, code=code), status
    return jsonify(index=int(data.get("index")), password=plain)


@app.route("/api/access/passwords", methods=["POST"])
def add_access_password():
    """新增密码。敏感操作：最近 5 分钟内没验证过就要重新输当前密码。"""
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400

    denied = _fresh_admin_check(data)
    if denied is not None:
        return denied

    password = data.get("password")
    if not isinstance(password, str):
        return jsonify(error="password 必须是字符串"), 400

    ok, error, count = database.add_access_password(password)
    if not ok:
        return jsonify(error=error), 400
    return jsonify(added=True, password_count=count,
                   passwords=database.list_access_passwords()), 201


@app.route("/api/access/passwords/<int:index>", methods=["DELETE"])
def delete_access_password(index):
    """删除指定序号的密码，同样要 5 分钟内验证过。"""
    data = request.get_json(silent=True) or {}
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400

    denied = _fresh_admin_check(data)
    if denied is not None:
        return denied

    ok, error, count = database.remove_access_password(index)
    if not ok:
        return jsonify(error=error), 400
    return jsonify(deleted=index, password_count=count,
                   passwords=database.list_access_passwords())


@app.route("/api/access/timeout", methods=["PUT"])
def update_access_timeout():
    """调验证超时（10 分钟 ~ 1440 分钟），同样要 5 分钟内验证过。"""
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400

    denied = _fresh_admin_check(data)
    if denied is not None:
        return denied

    ok, error, minutes = database.set_access_timeout(data.get("timeout_minutes"))
    if not ok:
        return jsonify(error=error), 400
    return jsonify(timeout_minutes=minutes)


@app.route("/admin", methods=["GET"])
def admin():
    """开发者发布端：填标题 + 富文本 + 配图，发布后立刻出现在前台信封里。"""
    return render_template("admin.html", notifications=database.list_notifications())


# ---------------- PWA：清单 / Service Worker / 图标 ----------------

@app.route("/manifest.json")
def serve_manifest():
    """manifest 放根路径访问，作用域覆盖整站；实际文件以 static/manifest.json 为准。

    v0.14.0 修复：历史上项目根目录和 static/ 各有一份 manifest.json / service-worker.js，
    真正被浏览器加载的是根目录那份，而发版改的却是 static/ 副本 —— 于是
    「manifest 加 ?v」和「SW 升 r2 清缓存」永远不生效，页面一直吃旧缓存。
    这里统一把根路径指向 static/ 下的唯一版本，避免再出现两份文件打架。
    """
    return send_from_directory(
        os.path.join(BASE_DIR, "static"), "manifest.json", mimetype="application/manifest+json"
    )


@app.route("/service-worker.js")
def serve_service_worker():
    """SW 必须能从根路径访问，才能控制 / 与所有子路径；文件同样以 static/ 为准。"""
    response = send_from_directory(
        os.path.join(BASE_DIR, "static"), "service-worker.js", mimetype="text/javascript"
    )
    response.headers["Cache-Control"] = "no-cache"
    response.headers["Service-Worker-Allowed"] = "/"
    return response


@app.route("/favicon.ico")
def serve_favicon():
    """浏览器默认会抓 /favicon.ico；直接发我们的 PNG 图标，省掉一条 404。"""
    return send_from_directory(
        os.path.join(BASE_DIR, "static", "icons"), "favicon.png", mimetype="image/png"
    )


@app.route("/api/admin/users", methods=["GET"])
def admin_users():
    """后台「用户管理」：只读列表，带 UID（users.id）与账目数。

    v0.13.7：后台要能一眼拿到用户的专属 UID 方便定位。
    设了访问密码时要求带有效的 X-Access-Token（access-guard.js 会自动加）。
    """
    # A2：在访问密码体系之上叠加 RBAC（JWT + users.is_admin=1）。
    # 访问密码语义保留，但仅凭访问令牌不再能读全体用户邮箱。
    denied = _require_rbac_admin()
    if denied is not None:
        return denied
    config = database.get_access_config()
    if config["protected"] and not database.check_access_session(_request_access_token()):
        return jsonify(error="请先验证访问密码", code="access_denied"), 401
    return jsonify(users=database.list_users())


# ---------------- v0.14.0：提示文案库（Tips） ----------------
# 前端的 toast() 用 /api/tips 取「启用中的颜文字文案」，接口不可用时前端自动回退内置池；
# 后台「提示文案管理」用 /api/admin/tips 增删改查，守卫口径跟 /api/admin/users 一致。


def _require_admin_access():
    """后台接口的统一守卫：设了访问密码就必须带有效的 X-Access-Token。"""
    config = database.get_access_config()
    if config["protected"] and not database.check_access_session(_request_access_token()):
        return jsonify(error="请先验证访问密码", code="access_denied"), 401
    return None


@app.route("/api/tips", methods=["GET"])
def api_tips():
    """前端 toast() 专用：只回 is_active=1 的文案，按类型分组。

    返回结构 {"tips": {"success": [...], "error": [...], "info": [...], "warn": [...]}}，
    某类型空列表时前端回退内置保底池，所以这里不需要 404 / 兜底文案。
    """
    return jsonify(tips=database.active_tips_by_type())


@app.route("/api/admin/tips", methods=["GET"])
def admin_list_tips():
    """后台提示文案管理：全量列表（含停用的），按 type + id 排序。"""
    denied = _require_rbac_admin()
    if denied is not None:
        return denied
    denied = _require_admin_access()
    if denied is not None:
        return denied
    return jsonify(tips=database.list_system_tips())


@app.route("/api/admin/tips", methods=["POST"])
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


@app.route("/api/admin/tips/<int:tip_id>", methods=["PUT"])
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


@app.route("/api/admin/tips/<int:tip_id>", methods=["DELETE"])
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


@app.route("/api/help", methods=["GET"])
def api_help():
    """设置弹窗「帮助与反馈」：登录用户读取结构化帮助内容（无后台访问密码要求）。"""
    return jsonify(help=database.get_help_content())


@app.route("/api/admin/help", methods=["GET"])
def admin_get_help():
    """后台读取帮助内容原文（FAQ / 快捷键 / 联系方式 / 反馈占位文案）。"""
    denied = _require_rbac_admin()
    if denied is not None:
        return denied
    denied = _require_admin_access()
    if denied is not None:
        return denied
    return jsonify(help=database.get_help_raw())


@app.route("/api/admin/help", methods=["PUT"])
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


@app.route("/api/user-feedback", methods=["POST"])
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

ADMIN_DENY_MESSAGE = "抱歉呢，前面是管理员后端，用户止步哟！"


def _require_rbac_admin():
    """统一管理员守卫：JWT 合法 + users.is_admin=1，否则 403 + 固定提示语。"""
    user = g.get("current_user")
    if user is None:
        return jsonify(error=ADMIN_DENY_MESSAGE, code="forbidden"), 403
    try:
        uid = int(user.get("id") or 0)
    except (TypeError, ValueError):
        uid = 0
    if not database.is_admin(uid):
        return jsonify(error=ADMIN_DENY_MESSAGE, code="forbidden"), 403
    return None


def _admin_uid():
    user = g.get("current_user") or {}
    try:
        return int(user.get("id") or 0)
    except (TypeError, ValueError):
        return 0


def _parse_int_arg(name, allowed=None):
    """解析 query 里的整数参数；返回 (值, 错误响应)，错误响应非 None 时直接 return。"""
    raw = request.args.get(name)
    if raw is None or str(raw).strip() == "":
        return None, None
    try:
        value = int(str(raw).strip())
    except (TypeError, ValueError):
        return None, (jsonify(error="%s 必须是整数" % name), 400)
    if allowed is not None and value not in allowed:
        return None, (jsonify(error="%s 取值非法" % name), 400)
    return value, None


@app.route("/api/admin/check-identity", methods=["GET"])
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


@app.route("/api/admin/admins/add", methods=["POST"])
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


@app.route("/api/admin/admins/remove", methods=["POST"])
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


@app.route("/api/admin/feedback", methods=["GET"])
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


@app.route("/api/admin/feedback/<int:feedback_id>/detail", methods=["GET"])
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


@app.route("/api/admin/feedback/<int:feedback_id>/reply", methods=["POST"])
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


@app.route("/api/user-feedback/<int:feedback_id>/supplement", methods=["POST"])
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


@app.route("/api/admin/issue-logs", methods=["GET"])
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


@app.route("/api/admin/issue-logs", methods=["POST"])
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

@app.route("/api/admin/quick-replies", methods=["GET"])
def admin_list_quick_replies():
    """列出全部快捷语录（管理员话术库）。"""
    denied = _require_rbac_admin()
    if denied is not None:
        return denied
    return jsonify(replies=database.list_quick_replies())


@app.route("/api/admin/quick-replies", methods=["POST"])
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


@app.route("/api/admin/quick-replies/<int:rid>", methods=["DELETE"])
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


@app.route("/api/admin/feedback/<int:feedback_id>/reply", methods=["PUT"])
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


@app.route("/api/feedback/my", methods=["GET"])
@app.route("/api/user-feedback", methods=["GET"])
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


@app.route("/api/access/check-identity", methods=["GET"])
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


@app.route("/api/admin/admins", methods=["GET"])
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


@app.route("/api/admin/admins", methods=["POST"])
def admin_admins_add_alias():
    denied = _require_rbac_admin()
    if denied is not None:
        return denied
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400
    uid = _resolve_admin_target(data)
    if uid is None:
        return jsonify(error="目标用户不存在或格式不对"), 404
    if not database.set_admin(uid, 1):
        return jsonify(error="目标用户不存在"), 404
    return jsonify(ok=True, admins=_public_admin_list()), 201


@app.route("/api/admin/admins/<int:uid>", methods=["DELETE"])
def admin_admins_remove_alias(uid):
    denied = _require_rbac_admin()
    if denied is not None:
        return denied
    if uid == database.ADMIN_USER_ID:
        return jsonify(error="不能移除 1 号超级管理员的权限", code="protected_admin"), 403
    if not database.set_admin(uid, 0):
        return jsonify(error="目标用户不存在"), 404
    return jsonify(ok=True, admins=_public_admin_list())


@app.route("/api/admin/feedback/<int:feedback_id>/read", methods=["PUT"])
def admin_feedback_read_alias(feedback_id):
    denied = _require_rbac_admin()
    if denied is not None:
        return denied
    if not database.mark_feedback_read(feedback_id):
        return jsonify(error="工单不存在"), 404
    return jsonify(ok=True, read_status=1, is_read=True)


@app.route("/api/admin/feedback/<int:feedback_id>/status", methods=["PUT"])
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


@app.route("/api/admin/problem-logs", methods=["GET"])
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


@app.route("/api/admin/problem-logs", methods=["POST"])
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


@app.route("/api/admin/problem-logs/<int:log_id>", methods=["PUT"])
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


@app.route("/api/feedback/<int:feedback_id>/messages", methods=["GET"])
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


@app.route("/api/feedback/<int:feedback_id>/messages", methods=["POST"])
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


# ---------------- 版本号：优先环境变量，其次 Git Tag ----------------

APP_VERSION_FALLBACK = "v0.16.37"


def detect_version():
    """返回当前统一版本号 v0.16。

    v0.14.0-TST 修复：原实现优先读本地 Git Tag，但仓库最新 tag 还停在
    v0.13.9-DEV，导致 /api/version 把侧边栏、「我的」页卡片、后台公告草稿
    全部串成旧版本，和静态文案对不上。验收期直接钉死内置版本号；
    部署时仍可用 APP_VERSION 环境变量显式覆盖，封版时同步改本常量即可。
    """
    pinned = (os.environ.get("APP_VERSION") or "").strip()
    return pinned or APP_VERSION_FALLBACK


@app.route("/api/version")
def api_version():
    return jsonify(version=detect_version())


# ---------------- 导出 CSV（带 BOM，Excel 打开不乱码） ----------------

TYPE_LABELS = {"expense": "支出", "income": "收入", "transfer": "转账"}


@app.route("/api/export")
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

@app.route("/api/categories/order", methods=["PUT"])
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


@app.route("/api/accounts/order", methods=["PUT"])
def reorder_accounts():
    """body: {"names": ["微信", "支付宝", ...]} —— 账户是全量顺序，可跨大类拖。"""
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400

    error = database.reorder_accounts(data.get("names"))
    if error is not None:
        return jsonify(error=error), 400
    return jsonify(ok=True)


# ---------------- 通讯录接口（v0.07） ----------------

@app.route("/api/contacts", methods=["GET"])
def list_contacts():
    """全部联系人，带各自的借贷条数。"""
    contacts = database.list_contacts()
    return jsonify(count=len(contacts), contacts=contacts)


@app.route("/api/contacts", methods=["POST"])
def create_contact():
    """body: {"name": "张三", "identity": "室友", "phone": "138...", "wechat": "zs"}"""
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400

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


@app.route("/api/contacts/<int:contact_id>", methods=["PUT"])
def update_contact(contact_id):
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


@app.route("/api/contacts/<int:contact_id>", methods=["DELETE"])
def delete_contact(contact_id):
    """删联系人；有关联借贷或报销时返回 409，让用户先处理。"""
    deleted, error = database.delete_contact(contact_id)
    if error is not None:
        status = 404 if error == "联系人不存在" else 409
        return jsonify(error=error), status
    return jsonify(ok=True)


# ---------------- 借贷接口（v0.07） ----------------

@app.route("/api/debts", methods=["GET"])
def list_debts():
    """全部借贷；?contact_id=1 筛人，?status=unpaid 筛未结清。"""
    contact_id = request.args.get("contact_id", type=int)
    status = (request.args.get("status") or "").strip()
    if status and status not in database.DEBT_STATUSES:
        return jsonify(error="status 只能是 unpaid / paid"), 400

    debts = database.list_debts(contact_id=contact_id, status=status or None)
    return jsonify(count=len(debts), debts=debts)


@app.route("/api/debts", methods=["POST"])
def create_debt():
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

    debt, error = database.create_debt(
        data.get("contact_id"),
        data.get("amount"),
        debt_type=data.get("type", "lend"),
        account=data.get("account", database.DEFAULT_ACCOUNT),
        date=data.get("date"),
        status=data.get("status", "unpaid"),
        due_date=data.get("due_date") or "",
        interest=data.get("interest") or 0,
        image_path=image_path,
    )
    if error is not None:
        status = 404 if error == "联系人不存在" else 400
        return jsonify(error=error), status
    return jsonify(debt), 201


@app.route("/api/debts/<int:debt_id>", methods=["PUT"])
def update_debt(debt_id):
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


@app.route("/api/debts/<int:debt_id>", methods=["DELETE"])
def delete_debt(debt_id):
    deleted, error = database.delete_debt(debt_id)
    if error is not None:
        return jsonify(error=error), 404
    return jsonify(ok=True)


@app.route("/api/debts/<int:debt_id>/settle", methods=["POST"])
def settle_debt(debt_id):
    """结清借贷：状态置 paid；有利息时自动补一笔利息收入/支出账单。"""
    data = request.get_json(silent=True) or {}
    debt, record, error = database.settle_debt(debt_id, data.get("date"))
    if error is not None:
        status = 404 if error == "借贷记录不存在" else 400
        return jsonify(error=error), status
    return jsonify(debt=debt, record=record, message="已结清" + ("，利息账单已入账" if record else ""))


@app.route("/api/debts/<int:debt_id>/repay", methods=["POST"])
def repay_debt(debt_id):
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


@app.route("/api/records/<int:record_id>/reimburse", methods=["POST"])
def reimburse_record(record_id):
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


# ---------------- v0.16.3 定存（FixedDeposit） ----------------


# 定存的数值上限：只为「保证利息计算不溢出成 inf」而设，业务上够用到个人记账场景
# （1 万亿本金 / 100% 年利率 / 100 年存期）。三者上限相乘 ≈ 1e14，远小于 float 上限，
# 因此 _fixed_deposit_interest 的结果必然有限，jsonify 不会再吐出 Infinity / NaN。
_FD_MAX_PRINCIPAL = 1e12
_FD_MAX_ANNUAL_RATE = 100.0
_FD_MAX_TERM_MONTHS = 1200


def _validate_fixed_deposit_payload(data, creating):
    """定存新增/编辑的公共校验。creating=True 时本金/存期/起存日/到期日必填。

    必须用 math.isfinite() 拦 inf/nan：`"1e400"` → float 得 inf、`"nan"` → nan，
    而 inf > 0 为真，能绕过下面的 >0 / >=0 判断，一路算到 _fixed_deposit_interest，
    最后 jsonify 输出 Infinity / NaN —— 前端 JSON.parse 直接抛错，整个台账白屏。
    """
    try:
        if data.get("principal") is not None:
            principal = float(data.get("principal"))
            if not math.isfinite(principal):
                return "本金必须为有限数值"
            if principal <= 0:
                return "本金必须大于 0"
            if principal > _FD_MAX_PRINCIPAL:
                return "本金超出可记录范围（上限 %.0f）" % _FD_MAX_PRINCIPAL
        if data.get("annual_rate") is not None:
            annual_rate = float(data.get("annual_rate"))
            if not math.isfinite(annual_rate):
                return "年利率必须为有限数值"
            if annual_rate < 0:
                return "年利率不能为负"
            if annual_rate > _FD_MAX_ANNUAL_RATE:
                return "年利率超出可记录范围（上限 %g%%）" % _FD_MAX_ANNUAL_RATE
        if data.get("term_months") is not None:
            term_months = float(data.get("term_months"))
            if not math.isfinite(term_months):
                return "存期必须为有限数值"
            if int(term_months) <= 0:
                return "存期必须大于 0 个月"
            if term_months > _FD_MAX_TERM_MONTHS:
                return "存期超出可记录范围（上限 %d 个月）" % _FD_MAX_TERM_MONTHS
    except (TypeError, ValueError):
        return "本金 / 年利率 / 存期格式不正确"
    except OverflowError:
        return "本金 / 年利率 / 存期数值超出范围"
    if creating:
        if data.get("principal") is None or data.get("term_months") is None:
            return "请填写本金与存期"
        if not str(data.get("start_date") or "").strip():
            return "请填写起存日期"
        if not str(data.get("maturity_date") or "").strip():
            return "请填写到期日期"
    return None


@app.route("/api/fixed-deposits", methods=["GET"])
def list_fixed_deposits_api():
    """定存列表；?status=active|matured|withdrawn 可选筛选。"""
    status = (request.args.get("status") or "").strip()
    if status and status not in database.FIXED_DEPOSIT_STATUSES:
        return jsonify(error="status 只能是 active / matured / withdrawn"), 400
    deposits = database.list_fixed_deposits(status=status or None)
    return jsonify(count=len(deposits), deposits=deposits)


@app.route("/api/fixed-deposits", methods=["POST"])
def create_fixed_deposit_api():
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400
    error = _validate_fixed_deposit_payload(data, creating=True)
    if error:
        return jsonify(error=error), 400
    deposit = database.create_fixed_deposit(data)
    return jsonify(deposit), 201


@app.route("/api/fixed-deposits/<int:deposit_id>", methods=["PUT"])
def update_fixed_deposit_api(deposit_id):
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400
    error = _validate_fixed_deposit_payload(data, creating=False)
    if error:
        return jsonify(error=error), 400
    deposit = database.update_fixed_deposit(deposit_id, data)
    if deposit is None:
        return jsonify(error="定存记录不存在"), 404
    return jsonify(deposit)


@app.route("/api/fixed-deposits/<int:deposit_id>", methods=["DELETE"])
def delete_fixed_deposit_api(deposit_id):
    if not database.delete_fixed_deposit(deposit_id):
        return jsonify(error="定存记录不存在"), 404
    return jsonify(ok=True)


# ---------------- v0.16.4 发票（Invoice） ----------------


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


@app.route("/api/invoices", methods=["GET"])
def list_invoices_api():
    """发票列表；?status=active|archived 可选筛选。"""
    status = (request.args.get("status") or "").strip()
    if status and status not in database.INVOICE_STATUSES:
        return jsonify(error="status 只能是 active / archived"), 400
    invoices = database.list_invoices(status=status or None)
    return jsonify(count=len(invoices), invoices=invoices)


@app.route("/api/invoices", methods=["POST"])
def create_invoice_api():
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400
    error = _validate_invoice_payload(data, creating=True)
    if error:
        return jsonify(error=error), 400
    invoice = database.create_invoice(data)
    return jsonify(invoice), 201


@app.route("/api/invoices/<int:invoice_id>", methods=["PUT"])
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


@app.route("/api/invoices/<int:invoice_id>", methods=["DELETE"])
def delete_invoice_api(invoice_id):
    if not database.delete_invoice(invoice_id):
        return jsonify(error="发票记录不存在"), 404
    return jsonify(ok=True)


# ---------------- 图标素材库（v0.12.3） ----------------


@app.route("/api/icons", methods=["GET"])
def list_icons():
    """图标列表：系统内置 + 自己上传；?all=1 仅管理员可看全站上传。"""
    include_others = request.args.get("all") in ("1", "true", "yes")
    if include_others and (g.current_user.get("id") != database.ADMIN_USER_ID):
        return jsonify(error="只有管理员可以查看全部图标"), 403
    items = database.list_icons(include_others=include_others)
    return jsonify(items=items, total=len(items))


@app.route("/api/icons", methods=["POST"])
def create_icon():
    """上传图标：body {name, image: dataURL}；管理员可传系统内置图标（is_system=1）。"""
    data = request.get_json(silent=True) or {}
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


@app.route("/api/icons/<int:icon_id>", methods=["DELETE"])
def delete_icon(icon_id):
    """删自己上传的图标（系统图标删不掉）。"""
    deleted, error = database.delete_icon(icon_id)
    if error is not None:
        return jsonify(error=error), 400
    return jsonify(ok=True)


@app.route("/api/user-icons", methods=["GET"])
def list_user_icons():
    """当前用户的图标覆盖：{category: {名称: {...}}, account: {...}}。"""
    return jsonify(icons=database.list_user_icons())


@app.route("/api/user-icons", methods=["PUT"])
def set_user_icon():
    """把分类/账户换成指定图标：{kind, name, icon_id}。"""
    data = request.get_json(silent=True) or {}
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


@app.route("/api/user-icons", methods=["DELETE"])
def clear_user_icon():
    """恢复系统默认图标：?kind=category&name=餐饮。"""
    kind = (request.args.get("kind") or "").strip()
    name = (request.args.get("name") or "").strip()
    if kind not in ("category", "account") or not name:
        return jsonify(error="kind 与 name 都必填"), 400
    database.clear_user_icon(kind, name)
    return jsonify(ok=True)


# ---------------- 404：接口给 JSON，页面给有人情味的 404.html ----------------

@app.errorhandler(404)
def not_found(_error):
    if request.path.startswith("/api/"):
        return jsonify(error="接口不存在：%s" % request.path), 404
    return render_template("404.html"), 404



# ==================== BIZ-V0151 业务专项路由：月度结账 / 周期模板 / 报销进阶 ====================
# Agent G 追加，全部走 database 层函数（SQL 自带 user_id），不改图片区 / K 线区任何一行。
# 财务红线：唯一动余额的入口是 /generate，且只经 database.generate_recurring_bill -> add_record。


@app.route("/api/biz/monthly-settlement", methods=["GET"])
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


@app.route("/api/biz/recurring/templates", methods=["GET"])
@login_required
def biz_recurring_list():
    return jsonify(templates=database.list_recurring_templates(user_id=database.current_user_id()))


@app.route("/api/biz/recurring/templates", methods=["POST"])
@login_required
def biz_recurring_create():
    data = request.get_json(silent=True) or {}
    tpl, error = database.create_recurring_template(data, user_id=database.current_user_id())
    if error:
        return jsonify(error=error), 400
    return jsonify(template=tpl), 201


@app.route("/api/biz/recurring/templates/<int:template_id>", methods=["PUT"])
@login_required
def biz_recurring_update(template_id):
    data = request.get_json(silent=True) or {}
    tpl, error = database.update_recurring_template(
        template_id, data, user_id=database.current_user_id()
    )
    if error:
        return jsonify(error=error), 400
    return jsonify(template=tpl)


@app.route("/api/biz/recurring/templates/<int:template_id>", methods=["DELETE"])
@login_required
def biz_recurring_delete(template_id):
    if not database.delete_recurring_template(template_id, user_id=database.current_user_id()):
        return jsonify(error="模板不存在"), 404
    return jsonify(ok=True)


@app.route("/api/biz/recurring/reminders", methods=["GET"])
@login_required
def biz_recurring_reminders():
    """到期提醒（只读）：前端合并进通知中心，不落库、不改余额。"""
    return jsonify(notifications=database.recurring_due_reminders(
        user_id=database.current_user_id()
    ))


@app.route("/api/biz/recurring/templates/<int:template_id>/generate", methods=["POST"])
@login_required
def biz_recurring_generate(template_id):
    """手动生成账单（唯一动余额入口，绝无自动定时器）。body 可带 account/date/amount/note。"""
    data = request.get_json(silent=True) or {}
    record, error = database.generate_recurring_bill(
        template_id, data, user_id=database.current_user_id()
    )
    if error:
        return jsonify(error=error), 400
    return jsonify(record=record)


@app.route("/api/biz/reimbursements", methods=["GET"])
@login_required
def biz_reimbursements():
    """报销列表：?contact_id=&status=all|pending|partial|done。"""
    contact_id = (request.args.get("contact_id") or "").strip()
    status = (request.args.get("status") or "all").strip()
    rows = database.list_reimbursements(
        contact_id=contact_id or None, status=status,
        user_id=database.current_user_id(),
    )
    contacts = database.list_reimbursement_contacts(user_id=database.current_user_id())
    return jsonify(reimbursements=rows, contacts=contacts)


@app.route("/api/biz/reimbursements/export", methods=["GET"])
@login_required
def biz_reimbursements_export():
    """报销记录导出 CSV（UTF-8 BOM，Excel 不乱码）。筛选条件与列表一致。"""
    contact_id = (request.args.get("contact_id") or "").strip()
    status = (request.args.get("status") or "all").strip()
    rows = database.list_reimbursements(
        contact_id=contact_id or None, status=status,
        user_id=database.current_user_id(),
    )
    buffer = io.StringIO()
    buffer.write(chr(0xFEFF))
    crlf = chr(13) + chr(10)
    headers = ["日期", "类型", "分类", "账户", "报销人", "账目金额",
               "应报销", "已报销", "待报销", "报销进度", "状态", "备注"]
    buffer.write(",".join(headers) + crlf)

    def cell(value):
        text = "" if value is None else str(value)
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


@app.route("/api/sync/status", methods=["GET"])
@login_required
def sync_status_endpoint():
    """契约 3.1：同步前看服务器时间 / 最后变更 / 待同步条数。"""
    return jsonify(database.sync_status(_sync_uid()))


@app.route("/api/sync/pull", methods=["POST"])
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


@app.route("/api/sync/push", methods=["POST"])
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


@app.route("/api/sync/resolve", methods=["POST"])
@login_required
def sync_resolve_endpoint():
    """契约 3.4：用户在冲突弹窗选择后写入最终版本。"""
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400
    return jsonify(database.sync_resolve(_sync_uid(), data.get("resolutions", [])))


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


@app.errorhandler(_Phase2NotReady)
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
@app.errorhandler(database.RecordError)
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

@app.route("/api/tags", methods=["GET"])
@login_required
def phase2_list_tags():
    """当前用户的标签列表（软删的不返回）。"""
    return jsonify(tags=_p2_db.list_tags(_p2_uid()))


@app.route("/api/tags", methods=["POST"])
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


@app.route("/api/tags/<int:tag_id>", methods=["PUT"])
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


@app.route("/api/tags/<int:tag_id>", methods=["DELETE"])
@login_required
def phase2_delete_tag(tag_id):
    """软删标签：只删标签，账目一条不动（关联关系由数据层清理）。"""
    if not _p2_db.delete_tag(_p2_uid(), tag_id):
        return _p2_missing("标签")
    _p2_touch_records()
    return jsonify(ok=True)


@app.route("/api/tags/<int:tag_id>/records", methods=["GET"])
@login_required
def phase2_tag_records(tag_id):
    """【契约外补充·只读】按标签取账单 id 列表，供账单页标签筛选使用。"""
    uid = _p2_uid()
    if not any(tag.get("id") == tag_id for tag in _p2_db.list_tags(uid)):
        return _p2_missing("标签")
    record_ids = _p2_db.list_record_ids_by_tag(uid, tag_id)
    return jsonify(tag_id=tag_id, count=len(record_ids), record_ids=record_ids)


@app.route("/api/records/<int:record_id>/tags", methods=["GET"])
@login_required
def phase2_get_record_tags(record_id):
    """一条账目的标签列表。"""
    if _p2_owned_record(record_id) is None:
        return _p2_missing()
    return jsonify(tags=_p2_db.get_record_tags(_p2_uid(), record_id))


@app.route("/api/records/<int:record_id>/tags", methods=["POST"])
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

@app.route("/api/budgets", methods=["GET"])
@login_required
def phase2_list_budgets():
    """某月（默认当月）的预算列表。"""
    period, error = _p2_period(request.args.get("period"))
    if error:
        return _p2_bad(error)
    return jsonify(period=period, budgets=_p2_db.list_budgets(_p2_uid(), period))


@app.route("/api/budgets", methods=["POST"])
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


@app.route("/api/budgets/<int:budget_id>", methods=["DELETE"])
@login_required
def phase2_delete_budget(budget_id):
    """删一条预算；不是自己的预算等于不存在。"""
    if not _p2_db.delete_budget(_p2_uid(), budget_id):
        return _p2_missing("预算")
    _p2_touch_records()
    return jsonify(ok=True)


@app.route("/api/budgets/status", methods=["GET"])
@login_required
def phase2_budget_status():
    """预算执行情况：已用金额由数据层从 records 只读聚合，不改统计口径。"""
    period, error = _p2_period(request.args.get("period"))
    if error:
        return _p2_bad(error)
    return jsonify(period=period, status=_p2_db.budget_status(_p2_uid(), period))


# ---------------- 功能 3：分账 ----------------

@app.route("/api/records/<int:record_id>/members", methods=["GET"])
@login_required
def phase2_get_record_members(record_id):
    """一条账目的分账参与人。"""
    if _p2_owned_record(record_id) is None:
        return _p2_missing()
    return jsonify(members=_p2_db.get_record_members(_p2_uid(), record_id))


@app.route("/api/records/<int:record_id>/members", methods=["POST"])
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

@app.route("/api/records/<int:record_id>/installment", methods=["GET"])
@login_required
def phase2_get_record_installment(record_id):
    """分期信息；没设置过返回 null。"""
    if _p2_owned_record(record_id) is None:
        return _p2_missing()
    return jsonify(installment=_p2_db.get_record_installment(_p2_uid(), record_id))


@app.route("/api/records/<int:record_id>/installment", methods=["POST"])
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

@app.route("/api/records/<int:record_id>/refund", methods=["GET"])
@login_required
def phase2_get_record_refund(record_id):
    """【契约外补充·只读】退款信息；没退款返回 null，供账单详情展示退款徽标。"""
    if _p2_owned_record(record_id) is None:
        return _p2_missing()
    return jsonify(refund=_p2_db.get_record_refund(_p2_uid(), record_id))


@app.route("/api/records/<int:record_id>/refund", methods=["POST"])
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

@app.route("/api/records/combine", methods=["POST"])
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


@app.route("/api/records/<int:record_id>/combine", methods=["GET"])
@login_required
def phase2_get_record_combine(record_id):
    """【契约外补充·只读】这条账目所属的合并组；没合并返回 null。"""
    if _p2_owned_record(record_id) is None:
        return _p2_missing()
    return jsonify(group=_p2_db.get_record_combine_group(_p2_uid(), record_id))


# ---------------- 功能 7：首页卡片偏好（存 app_settings，不新建表） ----------------

@app.route("/api/home-cards", methods=["GET"])
@login_required
def phase2_get_home_cards():
    """首页卡片布局；从没存过时数据层返回默认 6 张卡配置。"""
    return jsonify(cards=_p2_db.get_home_cards(_p2_uid()))


@app.route("/api/home-cards", methods=["POST"])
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


@app.route("/api/goals", methods=["GET"])
@login_required
def user_get_goal():
    """读当前用户目标；没设过返回 goal:null（结单据此隐藏目标区）。

    uid 只从 g.current_user 取，body / query 里塞的 uid 一律无视。
    """
    return jsonify(ok=True, goal=database.get_user_goal(g.current_user["id"]))


@app.route("/api/goals", methods=["PUT"])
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


@app.route("/api/goals", methods=["DELETE"])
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


@app.route("/api/accounts/net-worth", methods=["GET"])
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


# ---------------- 模块 A：黄金 ----------------


@app.route("/api/gold/price", methods=["GET"])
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


@app.route("/api/gold/history", methods=["GET"])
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


@app.route("/api/subscriptions", methods=["GET"])
@login_required
def list_subscriptions_api():
    status = (request.args.get("status") or "").strip()
    if status and status not in database.SUBSCRIPTION_STATUSES:
        return jsonify(ok=False, error="status 只能是 " + " / ".join(database.SUBSCRIPTION_STATUSES)), 400
    items = database.list_subscriptions(status=status or None)
    return jsonify(ok=True, count=len(items), subscriptions=items)


@app.route("/api/subscriptions", methods=["POST"])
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


@app.route("/api/subscriptions/check-due", methods=["POST"])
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


@app.route("/api/subscriptions/audit", methods=["GET"])
@login_required
def list_subscription_audit_api():
    try:
        limit = int(request.args.get("limit") or 50)
    except (TypeError, ValueError):
        return jsonify(ok=False, error="limit 必须是整数"), 400
    logs = database.list_subscription_audit(limit)
    return jsonify(ok=True, count=len(logs), logs=logs)


@app.route("/api/subscriptions/<int:subscription_id>/respond", methods=["POST"])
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


@app.route("/api/subscriptions/<int:subscription_id>", methods=["PUT"])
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


@app.route("/api/subscriptions/<int:subscription_id>", methods=["DELETE"])
@login_required
def delete_subscription_api(subscription_id):
    if not database.delete_subscription(subscription_id):
        return jsonify(ok=False, error="订阅不存在"), 404
    return jsonify(ok=True, deleted=True, keepHistory=True)


# ---------------- 模块 C：日程提醒 ----------------


@app.route("/api/schedules", methods=["GET"])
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


@app.route("/api/schedules/today", methods=["GET"])
@login_required
def today_schedules_api():
    """登录提醒用：当天日程（含法定节假日）。"""
    database.ensure_holiday_schedules(g.current_user["id"])
    day = (request.args.get("date") or "").strip() or datetime.date.today().isoformat()
    items = database.list_schedules_for_day(day)
    return jsonify(ok=True, date=day, count=len(items), schedules=items)


@app.route("/api/schedules", methods=["POST"])
@login_required
def create_schedule_api():
    data, failure = _v024_body()
    if failure:
        return failure
    error = _validate_schedule_payload(data, creating=True)
    if error:
        return jsonify(ok=False, error=error), 400
    return jsonify(ok=True, schedule=database.create_schedule(data)), 201


@app.route("/api/schedules/<int:schedule_id>", methods=["PUT"])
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


@app.route("/api/schedules/<int:schedule_id>", methods=["DELETE"])
@login_required
def delete_schedule_api(schedule_id):
    if not database.delete_schedule(schedule_id):
        return jsonify(ok=False, error="日程不存在"), 404
    return jsonify(ok=True, deleted=True)


# ============================================================================
# v0.16.31 多币种 API（D1）
# 全部走全局 JWT before_request + @login_required；uid 只取 JWT，不读请求体参数。
# ============================================================================


@app.route("/api/currencies", methods=["GET"])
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


@app.route("/api/currency-pref", methods=["GET"])
@login_required
def currency_pref_get_api():
    """读多币种偏好：默认关闭 + CNY；supported 供前端下拉。"""
    return jsonify(**_v028_pref_payload(int(g.current_user["id"])))


@app.route("/api/currency-pref", methods=["POST"])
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


@app.route("/api/foreign-currencies", methods=["GET"])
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


@app.route("/api/exchange/rate", methods=["GET"])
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


@app.route("/api/exchange/convert", methods=["POST"])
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

@app.route("/api/invest/return-series", methods=["GET"])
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
        app.logger.warning("[历史快照] 收益序列失败 uid=%s: %s", uid, exc)
        return jsonify(ok=False, error="收益序列读取失败"), 500
    return jsonify(payload)


@app.route("/api/invest/snapshot", methods=["POST"])
@login_required
def invest_snapshot_api():
    """手动触发当天快照（登录后可调一次）。已有当天快照则 created:false。"""
    uid = int(g.current_user["id"])
    try:
        snapshot, created = database.ensure_daily_snapshot(uid)
    except Exception as exc:  # noqa: BLE001 - 快照失败不阻断主流程
        app.logger.warning("[历史快照] 落快照失败 uid=%s: %s", uid, exc)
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


@app.route("/api/accounts/<name>/installments", methods=["GET"])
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


@app.route("/api/accounts/<name>/reconcile", methods=["GET"])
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


if __name__ == "__main__":
    app.run(debug=False)
