"""v0.16.52 · 后台共享守卫（RBAC / 访问密码二次校验 / 版本号）

从 app.py 抽出的「被多处共用」的小函数与常量，行为与抽出前逐行一致：

    _request_access_token()      读取请求头 X-Access-Token
    _fresh_admin_check(data)     敏感操作二次验证（fresh_password 或 5 分钟内令牌）
    _require_admin_access()      后台接口访问密码守卫（设了密码必须带有效令牌）
    _require_rbac_admin()        管理员守卫（JWT 合法 + users.is_admin=1，否则 403）
    _admin_uid()                 当前请求用户 id（失败兜底 0）
    _parse_int_arg(name, allowed) query 整数参数解析
    detect_version()             当前统一版本号（APP_VERSION 环境变量优先，其次内置常量）

边界约定
--------
1. 只依赖 flask（g / jsonify / request）与 database 高层 API，不依赖 app.py，
   因此 app.py、admin_api、notify_api、access_api 均可直接 import，无循环导入。
2. 守卫口径与原 app.py 完全一致：不新增、不放宽任何校验；错误文案与状态码逐字保留。
3. 不读写数据库以外的状态；APP_VERSION 每次调用时读取，便于测试与部署覆盖。
"""

from __future__ import annotations

import os

from flask import g, jsonify, request

import database

# 改密码 / 删密码 / 调超时，要求最近 5 分钟内验证过密码
ACCESS_REAUTH_MINUTES = 5

ADMIN_DENY_MESSAGE = "抱歉呢，前面是管理员后端，用户止步哟！"

APP_VERSION_FALLBACK = "v0.16.62"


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


def _require_admin_access():
    """后台接口的统一守卫：设了访问密码就必须带有效的 X-Access-Token。"""
    config = database.get_access_config()
    if config["protected"] and not database.check_access_session(_request_access_token()):
        return jsonify(error="请先验证访问密码", code="access_denied"), 401
    return None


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


def detect_version():
    """返回当前统一版本号 v0.16。

    v0.14.0-TST 修复：原实现优先读本地 Git Tag，但仓库最新 tag 还停在
    v0.13.9-DEV，导致 /api/version 把侧边栏、「我的」页卡片、后台公告草稿
    全部串成旧版本，和静态文案对不上。验收期直接钉死内置版本号；
    部署时仍可用 APP_VERSION 环境变量显式覆盖，封版时同步改本常量即可。
    """
    pinned = (os.environ.get("APP_VERSION") or "").strip()
    return pinned or APP_VERSION_FALLBACK
