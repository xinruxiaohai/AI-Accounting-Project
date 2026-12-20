"""JWT 守卫 / 登录 / 用户隔离相关测试。"""

import pytest

from conftest import auth, login, make_user


def test_api_requires_jwt(client):
    """所有 /api/* 默认要 JWT；未登录返回 401 auth_required。"""
    resp = client.get("/api/records")
    assert resp.status_code == 401
    assert resp.get_json().get("code") == "auth_required"


def test_invalid_jwt_rejected(client):
    resp = client.get("/api/records", headers=auth("this-is-not-a-jwt"))
    assert resp.status_code == 401


def test_login_wrong_password_lockout_hint(client):
    make_user("lock@test.local", "Test@2026")
    resp = client.post(
        "/api/auth/login", json={"email": "lock@test.local", "password": "Wrong@123"}
    )
    assert resp.status_code == 401
    assert resp.get_json().get("code") == "bad_password"
    assert "还可尝试" in resp.get_json().get("error", "")


def test_register_endpoint_requires_email_code(client):
    """注册接口必须带邮箱验证码；没有验证码时 400，不发任何外部邮件。"""
    resp = client.post(
        "/api/auth/register",
        json={"email": "new@test.local", "password": "Test@2026"},
    )
    assert resp.status_code == 400
    assert "验证码" in resp.get_json().get("error", "")


def test_me_returns_public_user_without_password_hash(client):
    user = make_user("me@test.local")
    token = login(client, "me@test.local")
    resp = client.get("/api/auth/me", headers=auth(token))
    assert resp.status_code == 200
    body = resp.get_json()["user"]
    assert body["email"] == "me@test.local"
    assert "password_hash" not in body
    assert body["id"] == user["id"]


def test_cross_user_cannot_read_others_records(client):
    """A 用户不能读到 B 用户的记录（按 JWT 身份 + DB contextvar 隔离）。"""
    user_a = make_user("alice@test.local")
    user_b = make_user("bob@test.local")
    token_a = login(client, "alice@test.local")
    token_b = login(client, "bob@test.local")

    # B 记一笔私有账
    resp = client.post(
        "/api/records",
        json={"amount": 88.5, "category": "餐饮", "note": "B的隐私午餐", "account": "微信"},
        headers=auth(token_b),
    )
    assert resp.status_code == 201
    record_id = resp.get_json()["id"]

    # A 读列表：看不到 B 的记录
    listing = client.get("/api/records", headers=auth(token_a)).get_json()
    assert listing["count"] == 0
    assert all(r["id"] != record_id for r in listing["records"])

    # A 搜索也搜不到
    search = client.get("/api/search?q=B的隐私", headers=auth(token_a)).get_json()
    assert search["total"] == 0

    # A 直接按 id 改 / 删 B 的记录：应当 404，不能越权
    update = client.put(
        "/api/records/%d" % record_id,
        json={"amount": 1, "category": "餐饮", "note": "hack", "account": "微信"},
        headers=auth(token_a),
    )
    assert update.status_code == 404
    delete = client.delete("/api/records/%d" % record_id, headers=auth(token_a))
    assert delete.status_code == 404

    # B 自己仍然能看到
    own = client.get("/api/records", headers=auth(token_b)).get_json()
    assert any(r["id"] == record_id for r in own["records"])


def test_public_paths_accessible_without_jwt(client):
    """version / health / notices 等公开路径不需要 JWT。"""
    assert client.get("/api/version").status_code == 200
    assert client.get("/health").status_code == 200
    assert client.get("/api/notices/active_temp").status_code == 200
