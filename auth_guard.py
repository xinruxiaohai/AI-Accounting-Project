"""v0.16.46 · 登录态装饰器（app.py 与各业务蓝图共用）

`login_required` 从 app.py 抽出，行为与抽出前逐字节一致：路由内部再确认一次
`g.current_user`，未登录统一 401 `auth_required`。它只依赖 Flask 的 `g` /
`jsonify` 与 `functools.wraps`，因此蓝图模块可以直接 import，不产生循环导入。

鉴权主链路仍是 app.py 的 `before_request`（`_access_guard` → `_identity_guard`）：
先校验访问密码，再解析 JWT 并把用户写进 `g.current_user`；本装饰器只是兜底。
"""

from __future__ import annotations

import functools

from flask import g, jsonify


def login_required(view):
    """装饰器版保护：路由内部再确认一次，防止被绕过 before_request。"""

    @functools.wraps(view)
    def wrapped(*args, **kwargs):
        if g.get("current_user") is None:
            return jsonify(error="请先登录", code="auth_required"), 401
        return view(*args, **kwargs)

    return wrapped
