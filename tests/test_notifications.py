"""通知中心核心点：已发布可见 / 草稿需管理员 / XSS 净化。"""

from conftest import auth, login, make_user, db, security_module
import database
from conftest import app


def _make_admin(email):
    user, error = db.create_user(
        email, security_module.generate_password_hash("Admin@2026")
    )
    assert error is None
    db.seed_default_accounts_for(user["id"])
    db.ensure_category_templates(user["id"])
    conn = db.get_conn()
    try:
        with conn:
            conn.execute("UPDATE users SET is_admin = 1 WHERE id = ?", (user["id"],))
    finally:
        conn.close()
    return user


def test_notifications_published_vs_draft(client):
    """游客只能看已发布通知；草稿列表需管理员。"""
    admin = _make_admin("admin_user@test.local")
    token = login(client, "admin_user@test.local", "Admin@2026")

    # 创建草稿（走真实接口，管理员权限）
    created = client.post(
        "/api/notifications",
        json={"title": "测试公告", "content": "第一行<br>第二行"},
        headers=auth(token),
    )
    assert created.status_code == 201, created.get_json()
    nid = created.get_json()["id"]
    assert created.get_json()["status"] == "draft"

    # 游客看已发布列表：草稿不可见
    guest = client.get("/api/notifications").get_json()
    assert all(n["id"] != nid for n in guest["notifications"])
    drafts = client.get("/api/notifications?include=drafts", headers=auth(token))
    assert drafts.status_code == 200
    assert any(n["id"] == nid for n in drafts.get_json()["notifications"])

    # 发布后游客可见
    published = client.put(
        "/api/notifications/%d/publish" % nid, headers=auth(token)
    )
    assert published.status_code == 200
    guest = client.get("/api/notifications").get_json()
    assert any(n["id"] == nid for n in guest["notifications"])


def test_notification_content_sanitized(client):
    """通知正文的 HTML 标签被剥离，防存储型 XSS。"""
    _make_admin("admin_sanitize@test.local")
    token = login(client, "admin_sanitize@test.local", "Admin@2026")
    resp = client.post(
        "/api/notifications",
        json={
            "title": "安全测试",
            "content": "<script>alert(1)</script>正常文字<b>加粗</b>",
        },
        headers=auth(token),
    )
    assert resp.status_code == 201
    content = resp.get_json()["content"]
    assert "<script" not in content
    assert "alert(1)" not in content
    assert "正常文字" in content


def test_non_admin_cannot_create_notification(client):
    """普通用户不能写通知（403）。"""
    make_user("normal@test.local")
    token = login(client, "normal@test.local")
    resp = client.post(
        "/api/notifications",
        json={"title": "越权", "content": "test"},
        headers=auth(token),
    )
    assert resp.status_code == 403
