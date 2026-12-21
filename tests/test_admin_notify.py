"""后台管理簇 + 通知中心/临时滚动通知 回归测试（对应 admin_api / notify_api 抽取）。

覆盖：
  * 管理员 RBAC 守卫（普通用户 403 / 未登录 401 / 身份探测别名一致）
  * Tips 文案库、帮助内容、用户反馈工单流、问题日志、快捷语录、管理员增删与兼容别名
  * 通知中心草稿/发布/可见性/CRUD/危险标签清洗
  * 临时滚动通知 public active 列表与管理员 CRUD、时间窗状态
所有数据在临时空库上；不触外网（不触发 AI 草稿 / 邮件发送）。
"""

import datetime

from conftest import auth, db, login, make_user

ADMIN_DENY_CODE = "forbidden"


def _make_admin(email, password="Admin@2026"):
    """造一个管理员：普通用户 + users.is_admin=1，返回用户字典。"""
    user = make_user(email, password)
    assert db.set_admin(user["id"], 1) is True
    return user


def _now_shift(hours=0, days=0):
    return (
        datetime.datetime.now()
        + datetime.timedelta(hours=hours, days=days)
    ).strftime("%Y-%m-%d %H:%M:%S")


# ---------------------------------------------------------------------------
# RBAC 守卫与身份探测
# ---------------------------------------------------------------------------
def test_admin_rbac_guards_and_identity(client):
    """普通用户访问管理接口一律 403；未登录一律 401；身份探测别名语义不变。"""
    admin = _make_admin("rbac_admin@test.local")
    admin_token = login(client, "rbac_admin@test.local", "Admin@2026")
    make_user("rbac_user@test.local")
    user_token = login(client, "rbac_user@test.local")

    # /api/admin/check-identity：未登录与普通用户都给 403 + 固定提示语
    for headers in (None, auth(user_token)):
        resp = client.get("/api/admin/check-identity", headers=headers or {})
        assert resp.status_code == 403, resp.get_json()
        assert resp.get_json()["code"] == ADMIN_DENY_CODE
        assert "管理员" in resp.get_json()["error"]

    ok = client.get("/api/admin/check-identity", headers=auth(admin_token))
    assert ok.status_code == 200, ok.get_json()
    assert ok.get_json()["is_admin"] is True
    assert ok.get_json()["uid"] == admin["id"]
    assert ok.get_json()["email"] == "rbac_admin@test.local"

    # /api/access/check-identity：恒 200，用 is_admin 布尔表达
    guest = client.get("/api/access/check-identity")
    assert guest.status_code == 200
    assert guest.get_json()["is_admin"] is False
    assert guest.get_json()["user"] is None

    normal = client.get("/api/access/check-identity", headers=auth(user_token))
    assert normal.status_code == 200
    assert normal.get_json()["is_admin"] is False
    assert normal.get_json()["user"]["email"] == "rbac_user@test.local"

    admin_alias = client.get("/api/access/check-identity", headers=auth(admin_token))
    assert admin_alias.status_code == 200
    assert admin_alias.get_json()["is_admin"] is True
    assert admin_alias.get_json()["user"]["email"] == "rbac_admin@test.local"

    # 所有管理接口：普通用户 403（code=forbidden），未登录 401
    admin_routes = [
        ("get", "/api/admin/users", None),
        ("get", "/api/admin/tips", None),
        ("post", "/api/admin/tips", {"type": "success", "content": "越权"}),
        ("put", "/api/admin/tips/1", {"content": "越权"}),
        ("delete", "/api/admin/tips/1", None),
        ("get", "/api/admin/help", None),
        ("put", "/api/admin/help", {"faq": "a|b"}),
        ("get", "/api/admin/feedback", None),
        ("get", "/api/admin/feedback/1/detail", None),
        ("post", "/api/admin/feedback/1/reply", {"content": "越权"}),
        ("put", "/api/admin/feedback/1/reply", {"reply": "越权"}),
        ("put", "/api/admin/feedback/1/read", None),
        ("put", "/api/admin/feedback/1/status", {"status": "resolved"}),
        ("get", "/api/admin/issue-logs", None),
        ("post", "/api/admin/issue-logs", {"content": "越权"}),
        ("get", "/api/admin/problem-logs", None),
        ("post", "/api/admin/problem-logs", {"content": "越权"}),
        ("put", "/api/admin/problem-logs/1", {"status": 1}),
        ("get", "/api/admin/quick-replies", None),
        ("post", "/api/admin/quick-replies", {"content": "越权"}),
        ("delete", "/api/admin/quick-replies/1", None),
        ("post", "/api/admin/admins/add", {"uid": 2, "password": "x"}),
        ("post", "/api/admin/admins/remove", {"uid": 2, "password": "x"}),
        ("get", "/api/admin/admins", None),
        ("post", "/api/admin/admins", {"uid": 2}),
        ("delete", "/api/admin/admins/2", None),
        ("get", "/api/admin/temp-notices", None),
        ("post", "/api/admin/temp-notices", {"content": "x", "start_time": "2026-01-01 00:00", "end_time": "2026-01-02 00:00"}),
        ("put", "/api/admin/temp-notices/1", {"content": "x"}),
        ("delete", "/api/admin/temp-notices/1", None),
    ]
    for method, path, body in admin_routes:
        kwargs = {"headers": auth(user_token)}
        if body is not None:
            kwargs["json"] = body
        resp = getattr(client, method)(path, **kwargs)
        assert resp.status_code == 403, ("non-admin", method, path, resp.status_code, resp.get_json())
        assert resp.get_json().get("code") == ADMIN_DENY_CODE, (method, path, resp.get_json())

        kwargs = {}
        if body is not None:
            kwargs["json"] = body
        resp = getattr(client, method)(path, **kwargs)
        assert resp.status_code == 401, ("guest", method, path, resp.status_code, resp.get_json())

    # 管理员可读用户列表，且绝不泄露密码哈希
    users = client.get("/api/admin/users", headers=auth(admin_token))
    assert users.status_code == 200, users.get_json()
    rows = users.get_json()["users"]
    assert any(u["email"] == "rbac_admin@test.local" for u in rows)
    assert all("password_hash" not in u for u in rows)

    # 公共读取接口：普通用户可读，未登录 401
    for path in ("/api/tips", "/api/help"):
        assert client.get(path, headers=auth(user_token)).status_code == 200
        assert client.get(path).status_code == 401


# ---------------------------------------------------------------------------
# Tips 文案库
# ---------------------------------------------------------------------------
def test_admin_tips_crud(client):
    """Tips 文案库：校验 / 增删改 / 前台只回启用项并按类型分组。"""
    _make_admin("tips_admin@test.local")
    admin_token = login(client, "tips_admin@test.local", "Admin@2026")
    make_user("tips_user@test.local")
    user_token = login(client, "tips_user@test.local")

    listed = client.get("/api/admin/tips", headers=auth(admin_token))
    assert listed.status_code == 200
    assert isinstance(listed.get_json()["tips"], list)

    marker = "回归测试提示文案A"
    marker2 = "回归测试提示文案B"

    # 校验
    for body in (
        [],
        {"type": "nope", "content": "x"},
        {"content": ""},
        {"content": "   "},
        {"content": "x" * 81},
    ):
        resp = client.post("/api/admin/tips", json=body, headers=auth(admin_token))
        assert resp.status_code == 400, (body, resp.status_code, resp.get_json())

    created = client.post(
        "/api/admin/tips",
        json={"type": "success", "content": marker, "location": "记账页"},
        headers=auth(admin_token),
    )
    assert created.status_code == 201, created.get_json()
    tip = created.get_json()["tip"]
    tid = tip["id"]
    assert tip["content"] == marker
    assert tip["type"] == "success"
    assert tip["is_active"] == 1

    # 前台 /api/tips：按类型分组，只包含启用项
    public = client.get("/api/tips", headers=auth(user_token))
    assert public.status_code == 200
    tips = public.get_json()["tips"]
    assert set(("success", "error", "info", "warn")).issubset(tips.keys())
    assert marker in tips["success"]

    # 修改内容
    updated = client.put(
        "/api/admin/tips/%d" % tid, json={"content": marker2}, headers=auth(admin_token)
    )
    assert updated.status_code == 200, updated.get_json()
    assert updated.get_json()["tip"]["content"] == marker2
    assert updated.get_json()["tip"]["type"] == "success"
    tips = client.get("/api/tips", headers=auth(user_token)).get_json()["tips"]
    assert marker2 in tips["success"] and marker not in tips["success"]

    # 停用后前台不可见、后台仍可见
    off = client.put(
        "/api/admin/tips/%d" % tid, json={"is_active": 0}, headers=auth(admin_token)
    )
    assert off.status_code == 200, off.get_json()
    assert off.get_json()["tip"]["is_active"] == 0
    tips = client.get("/api/tips", headers=auth(user_token)).get_json()["tips"]
    assert marker2 not in tips["success"]
    admin_list = client.get("/api/admin/tips", headers=auth(admin_token)).get_json()["tips"]
    row = next(t for t in admin_list if t["id"] == tid)
    assert row["is_active"] == 0

    # 重新启用并换类型
    on = client.put(
        "/api/admin/tips/%d" % tid,
        json={"is_active": 1, "type": "warn"},
        headers=auth(admin_token),
    )
    assert on.status_code == 200, on.get_json()
    tips = client.get("/api/tips", headers=auth(user_token)).get_json()["tips"]
    assert marker2 in tips["warn"]

    # 更新校验
    assert client.put(
        "/api/admin/tips/999999", json={"content": "x"}, headers=auth(admin_token)
    ).status_code == 404
    for body in ([], {"type": "bad"}, {"content": ""}):
        assert client.put(
            "/api/admin/tips/%d" % tid, json=body, headers=auth(admin_token)
        ).status_code == 400

    # 删除
    assert client.delete("/api/admin/tips/999999", headers=auth(admin_token)).status_code == 404
    deleted = client.delete("/api/admin/tips/%d" % tid, headers=auth(admin_token))
    assert deleted.status_code == 200, deleted.get_json()
    assert deleted.get_json()["ok"] is True
    admin_list = client.get("/api/admin/tips", headers=auth(admin_token)).get_json()["tips"]
    assert all(t["id"] != tid for t in admin_list)
    tips = client.get("/api/tips", headers=auth(user_token)).get_json()["tips"]
    assert marker2 not in tips["warn"]


# ---------------------------------------------------------------------------
# 帮助内容
# ---------------------------------------------------------------------------
def test_admin_help_update_and_public_view(client):
    """帮助内容：后台读取/局部保存原文，前台读取结构化内容；改完恢复原值避免污染。"""
    _make_admin("help_admin@test.local")
    admin_token = login(client, "help_admin@test.local", "Admin@2026")
    make_user("help_user@test.local")
    user_token = login(client, "help_user@test.local")

    raw_resp = client.get("/api/admin/help", headers=auth(admin_token))
    assert raw_resp.status_code == 200, raw_resp.get_json()
    original = raw_resp.get_json()["help"]
    assert set(original.keys()) == {"faq", "shortcuts", "contact", "feedback_placeholder"}
    assert all(isinstance(v, str) for v in original.values())

    public = client.get("/api/help", headers=auth(user_token))
    assert public.status_code == 200, public.get_json()
    pub = public.get_json()["help"]
    assert isinstance(pub["faq"], list) and pub["faq"]
    assert set(pub["faq"][0].keys()) == {"q", "a"}
    assert isinstance(pub["shortcuts"], list) and set(pub["shortcuts"][0].keys()) == {"keys", "desc"}
    assert isinstance(pub["contact"], list) and set(pub["contact"][0].keys()) == {"label", "value"}
    assert isinstance(pub["feedback_placeholder"], str)
    initial_pub = pub

    try:
        # 校验
        assert client.put("/api/admin/help", json=[], headers=auth(admin_token)).status_code == 400
        assert client.put(
            "/api/admin/help", json={"faq": 123}, headers=auth(admin_token)
        ).status_code == 400
        assert client.put(
            "/api/admin/help", json={"faq": "x" * 8001}, headers=auth(admin_token)
        ).status_code == 400

        # 局部更新：只改 faq / contact / placeholder，shortcuts 保持原样
        saved = client.put(
            "/api/admin/help",
            json={
                "faq": "回归问题一|回归答案一\n回归问题二|回归答案二",
                "contact": "回归客服|test@test.local",
                "feedback_placeholder": "回归占位文案",
            },
            headers=auth(admin_token),
        )
        assert saved.status_code == 200, saved.get_json()
        help_raw = saved.get_json()["help"]
        assert help_raw["faq"] == "回归问题一|回归答案一\n回归问题二|回归答案二"
        assert help_raw["shortcuts"] == original["shortcuts"]

        pub = client.get("/api/help", headers=auth(user_token)).get_json()["help"]
        assert pub["faq"] == [
            {"q": "回归问题一", "a": "回归答案一"},
            {"q": "回归问题二", "a": "回归答案二"},
        ]
        assert {"label": "回归客服", "value": "test@test.local"} in pub["contact"]
        assert pub["feedback_placeholder"] == "回归占位文案"
        assert pub["shortcuts"] == initial_pub["shortcuts"]
    finally:
        # 恢复原始帮助内容，避免 app_settings 残留影响其他用例
        restored = client.put(
            "/api/admin/help", json=original, headers=auth(admin_token)
        )
        assert restored.status_code == 200, restored.get_json()
        after = client.get("/api/admin/help", headers=auth(admin_token)).get_json()["help"]
        assert after == original


# ---------------------------------------------------------------------------
# 用户反馈 + 后台工单流
# ---------------------------------------------------------------------------
def test_user_feedback_submit_and_ticket_flow(client):
    """用户提交反馈 → 管理员列表/详情/回复/状态流转 → 用户追加补充与对话流别名。"""
    admin = _make_admin("fb_admin@test.local")
    admin_token = login(client, "fb_admin@test.local", "Admin@2026")
    user = make_user("fb_user@test.local")
    user_token = login(client, "fb_user@test.local")
    make_user("fb_other@test.local")
    other_token = login(client, "fb_other@test.local")

    # ---- 提交校验 ----
    for body in (
        [],
        {},
        {"issue_description": "   "},
        {"issue_description": "x", "occur_date": "2026/12/01"},
        {"issue_description": "x", "contact_type": "email"},
        {"issue_description": "x", "contact_info": "a" * 101},
    ):
        resp = client.post("/api/user-feedback", json=body, headers=auth(user_token))
        assert resp.status_code == 400, (body, resp.status_code, resp.get_json())
    assert client.post(
        "/api/user-feedback", json={"issue_description": "未登录"}, headers={}
    ).status_code == 401

    submitted = client.post(
        "/api/user-feedback",
        json={
            "issue_description": "回归反馈：保存按钮无响应",
            "occur_date": "2026-12-01",
            "contact_type": "qq",
            "contact_info": "10001",
            "email": "fb_user@test.local",
            "nickname": "反馈用户",
        },
        headers=auth(user_token),
    )
    assert submitted.status_code == 201, submitted.get_json()
    fb = submitted.get_json()["feedback"]
    fid = fb["id"]
    assert fb["user_id"] == user["id"]
    assert fb["uid"] == user["id"]
    assert fb["issue_description"] == "回归反馈：保存按钮无响应"
    assert fb["read_status"] == 0
    assert fb["process_status"] == 0

    # 10 秒防刷：同用户立即再提交 → 400
    too_fast = client.post(
        "/api/user-feedback",
        json={"issue_description": "再提一次"},
        headers=auth(user_token),
    )
    assert too_fast.status_code == 400
    assert "频繁" in too_fast.get_json()["error"]

    # 用户查自己的工单：两个路径一致，且看不到别人的
    mine = client.get("/api/user-feedback", headers=auth(user_token))
    assert mine.status_code == 200
    assert any(item["id"] == fid for item in mine.get_json()["feedback"])
    alias = client.get("/api/feedback/my", headers=auth(user_token))
    assert alias.status_code == 200
    assert alias.get_json()["feedback"] == mine.get_json()["feedback"]
    other_list = client.get("/api/user-feedback", headers=auth(other_token)).get_json()
    assert all(item["id"] != fid for item in other_list["feedback"])

    # ---- 管理员列表 + 过滤 ----
    all_list = client.get("/api/admin/feedback", headers=auth(admin_token))
    assert all_list.status_code == 200, all_list.get_json()
    rows = all_list.get_json()["feedback"]
    row = next(r for r in rows if r["id"] == fid)
    assert row["email"] == "fb_user@test.local"
    assert row["read_status"] == 0
    assert row["process_status"] == 0

    unread = client.get("/api/admin/feedback?read_status=0", headers=auth(admin_token)).get_json()["feedback"]
    assert any(r["id"] == fid for r in unread)
    read_only = client.get("/api/admin/feedback?read_status=1", headers=auth(admin_token)).get_json()["feedback"]
    assert all(r["id"] != fid for r in read_only)
    # keyword 模糊匹配 工单编号 / UID / 邮箱 / 昵称
    keyword = client.get(
        "/api/admin/feedback?keyword=fb_user@test.local", headers=auth(admin_token)
    ).get_json()["feedback"]
    assert any(r["id"] == fid for r in keyword)
    by_id = client.get(
        "/api/admin/feedback?keyword=%d" % fid, headers=auth(admin_token)
    ).get_json()["feedback"]
    assert any(r["id"] == fid for r in by_id)
    missing = client.get(
        "/api/admin/feedback?keyword=绝对不存在的关键词xyz", headers=auth(admin_token)
    ).get_json()["feedback"]
    assert all(r["id"] != fid for r in missing)
    for query in (
        "?read_status=9",
        "?read_status=abc",
        "?process_status=9",
        "?process_status=abc",
    ):
        assert client.get(
            "/api/admin/feedback" + query, headers=auth(admin_token)
        ).status_code == 400, query

    # ---- 详情：查看即标记已读 ----
    assert client.get(
        "/api/admin/feedback/999999/detail", headers=auth(admin_token)
    ).status_code == 404
    detail = client.get("/api/admin/feedback/%d/detail" % fid, headers=auth(admin_token))
    assert detail.status_code == 200, detail.get_json()
    assert detail.get_json()["feedback"]["id"] == fid
    assert detail.get_json()["feedback"]["read_status"] == 1
    assert detail.get_json()["replies"] == []
    read_after = client.get(
        "/api/admin/feedback?read_status=1", headers=auth(admin_token)
    ).get_json()["feedback"]
    assert any(r["id"] == fid for r in read_after)
    unread_after = client.get(
        "/api/admin/feedback?read_status=0", headers=auth(admin_token)
    ).get_json()["feedback"]
    assert all(r["id"] != fid for r in unread_after)

    # ---- 管理员回复（对话流 POST）----
    assert client.post(
        "/api/admin/feedback/999999/reply", json={"content": "x"}, headers=auth(admin_token)
    ).status_code == 404
    for body in ([], {}, {"content": "   "}, {"content": "x" * 2001}):
        resp = client.post(
            "/api/admin/feedback/%d/reply" % fid, json=body, headers=auth(admin_token)
        )
        assert resp.status_code == 400, (body, resp.status_code, resp.get_json())

    replied = client.post(
        "/api/admin/feedback/%d/reply" % fid,
        json={"content": "已收到，正在排查"},
        headers=auth(admin_token),
    )
    assert replied.status_code == 201, replied.get_json()
    rb = replied.get_json()
    assert rb["reply"]["sender_type"] == "admin"
    assert rb["reply"]["content"] == "已收到，正在排查"
    assert rb["feedback"]["id"] == fid

    listed = client.get("/api/admin/feedback", headers=auth(admin_token)).get_json()["feedback"]
    row = next(r for r in listed if r["id"] == fid)
    assert row["reply_status"] == 1
    assert row["reply_count"] >= 1

    # ---- 状态别名：resolved / ignored / pending ----
    assert client.put(
        "/api/admin/feedback/%d/status" % fid, json=[], headers=auth(admin_token)
    ).status_code == 400
    assert client.put(
        "/api/admin/feedback/%d/status" % fid, json={"status": "bogus"}, headers=auth(admin_token)
    ).status_code == 400
    assert client.put(
        "/api/admin/feedback/999999/status", json={"status": "resolved"}, headers=auth(admin_token)
    ).status_code == 404

    resolved = client.put(
        "/api/admin/feedback/%d/status" % fid,
        json={"status": "resolved"},
        headers=auth(admin_token),
    )
    assert resolved.status_code == 200, resolved.get_json()
    assert resolved.get_json()["process_status"] == 1
    assert resolved.get_json()["status"] == "resolved"

    ignored = client.put(
        "/api/admin/feedback/%d/status" % fid,
        json={"status": "ignored"},
        headers=auth(admin_token),
    )
    assert ignored.status_code == 200
    assert ignored.get_json()["process_status"] == 2
    pending = client.put(
        "/api/admin/feedback/%d/status" % fid,
        json={"status": "pending"},
        headers=auth(admin_token),
    )
    assert pending.status_code == 200
    assert pending.get_json()["process_status"] == 0
    numeric = client.put(
        "/api/admin/feedback/%d/status" % fid, json={"status": "1"}, headers=auth(admin_token)
    )
    assert numeric.status_code == 200
    assert numeric.get_json()["process_status"] == 1

    # 已读别名
    assert client.put(
        "/api/admin/feedback/999999/read", headers=auth(admin_token)
    ).status_code == 404
    read_alias = client.put("/api/admin/feedback/%d/read" % fid, headers=auth(admin_token))
    assert read_alias.status_code == 200
    assert read_alias.get_json()["read_status"] == 1

    # ---- 用户追加补充：归属校验 + 状态强制打回未读/待处理 ----
    assert client.post(
        "/api/user-feedback/999999/supplement", json={"content": "x"}, headers=auth(user_token)
    ).status_code == 404
    assert client.post(
        "/api/user-feedback/%d/supplement" % fid, json={"content": "x"}, headers=auth(other_token)
    ).status_code == 403
    assert client.post(
        "/api/user-feedback/%d/supplement" % fid, json={"content": ""}, headers=auth(user_token)
    ).status_code == 400
    supplemented = client.post(
        "/api/user-feedback/%d/supplement" % fid,
        json={"content": "补充：换浏览器也一样"},
        headers=auth(user_token),
    )
    assert supplemented.status_code == 201, supplemented.get_json()
    assert supplemented.get_json()["reply"]["sender_type"] == "user"
    assert supplemented.get_json()["feedback"]["read_status"] == 0
    assert supplemented.get_json()["feedback"]["process_status"] == 0

    # ---- 对话流别名：/api/feedback/<id>/messages ----
    assert client.get("/api/feedback/999999/messages", headers=auth(user_token)).status_code == 404
    assert client.get(
        "/api/feedback/%d/messages" % fid, headers=auth(other_token)
    ).status_code == 403
    messages = client.get("/api/feedback/%d/messages" % fid, headers=auth(user_token))
    assert messages.status_code == 200, messages.get_json()
    assert len(messages.get_json()["messages"]) == 2
    assert client.post(
        "/api/feedback/%d/messages" % fid, json={"text": "越权"}, headers=auth(other_token)
    ).status_code == 403
    assert client.post(
        "/api/feedback/999999/messages", json={"text": "x"}, headers=auth(user_token)
    ).status_code == 404
    assert client.post(
        "/api/feedback/%d/messages" % fid, json={"text": "  "}, headers=auth(user_token)
    ).status_code == 400
    appended = client.post(
        "/api/feedback/%d/messages" % fid,
        json={"text": "再补充一条"},
        headers=auth(user_token),
    )
    assert appended.status_code == 201, appended.get_json()
    assert len(appended.get_json()["messages"]) == 3
    assert appended.get_json()["message"]["content"] == "再补充一条"

    # ---- 旧版 PUT 回复兼容 ----
    assert client.put(
        "/api/admin/feedback/%d/reply" % fid, json=[], headers=auth(admin_token)
    ).status_code == 400
    assert client.put(
        "/api/admin/feedback/%d/reply" % fid, json={"reply": ""}, headers=auth(admin_token)
    ).status_code == 400
    assert client.put(
        "/api/admin/feedback/%d/reply" % fid,
        json={"reply": "x", "status": "bogus"},
        headers=auth(admin_token),
    ).status_code == 400
    assert client.put(
        "/api/admin/feedback/999999/reply",
        json={"reply": "x"},
        headers=auth(admin_token),
    ).status_code == 404
    legacy = client.put(
        "/api/admin/feedback/%d/reply" % fid,
        json={"reply": "旧接口回复", "status": "closed"},
        headers=auth(admin_token),
    )
    assert legacy.status_code == 200, legacy.get_json()
    assert legacy.get_json()["feedback"]["status"] == "closed"
    assert legacy.get_json()["feedback"]["admin_reply"] == "旧接口回复"


# ---------------------------------------------------------------------------
# 问题日志 + 快捷语录 + 兼容别名
# ---------------------------------------------------------------------------
def test_admin_issue_logs_and_quick_replies(client):
    """问题日志（主路径与 problem-logs 别名一致）、快捷语录 CRUD。"""
    admin = _make_admin("log_admin@test.local")
    admin_token = login(client, "log_admin@test.local", "Admin@2026")

    # ---- 问题日志：查询校验 ----
    base = client.get("/api/admin/issue-logs", headers=auth(admin_token))
    assert base.status_code == 200
    assert isinstance(base.get_json()["logs"], list)
    for query in ("?status=5", "?status=abc", "?feedback_id=abc"):
        assert client.get(
            "/api/admin/issue-logs" + query, headers=auth(admin_token)
        ).status_code == 400, query
    for query in ("?status=5", "?status=abc"):
        assert client.get(
            "/api/admin/problem-logs" + query, headers=auth(admin_token)
        ).status_code == 400, query

    # ---- 新建校验 ----
    for body in ([], {}, {"content": "   "}, {"content": "x" * 2001}, {"content": "x", "feedback_id": "abc"}):
        resp = client.post("/api/admin/issue-logs", json=body, headers=auth(admin_token))
        assert resp.status_code == 400, (body, resp.status_code, resp.get_json())

    log_a = client.post(
        "/api/admin/issue-logs",
        json={"content": "日志A：回归问题", "feedback_id": 123, "result": "已解决"},
        headers=auth(admin_token),
    )
    assert log_a.status_code == 201, log_a.get_json()
    la = log_a.get_json()["log"]
    id_a = la["id"]
    assert la["status"] == 1
    assert la["feedback_id"] == 123
    assert la["user_uid"] == admin["id"]

    log_b = client.post(
        "/api/admin/issue-logs",
        json={"content": "日志B：待跟进"},
        headers=auth(admin_token),
    )
    assert log_b.status_code == 201, log_b.get_json()
    id_b = log_b.get_json()["log"]["id"]
    assert log_b.get_json()["log"]["status"] == 0

    # 过滤：状态 + 关键字 / 关联工单
    by_status = client.get(
        "/api/admin/issue-logs?status=1", headers=auth(admin_token)
    ).get_json()["logs"]
    ids = {l["id"] for l in by_status}
    assert id_a in ids and id_b not in ids
    by_kw = client.get(
        "/api/admin/issue-logs?keyword=日志A", headers=auth(admin_token)
    ).get_json()["logs"]
    assert any(l["id"] == id_a for l in by_kw)
    by_fb = client.get(
        "/api/admin/issue-logs?feedback_id=123", headers=auth(admin_token)
    ).get_json()["logs"]
    assert any(l["id"] == id_a for l in by_fb)

    # 兼容别名：GET /api/admin/problem-logs 与主路径同源
    alias_list = client.get(
        "/api/admin/problem-logs?status=1", headers=auth(admin_token)
    )
    assert alias_list.status_code == 200
    alias_ids = {l["id"] for l in alias_list.get_json()["logs"]}
    assert id_a in alias_ids and id_b not in alias_ids

    # 别名新建：result 映射 status
    c = client.post(
        "/api/admin/problem-logs",
        json={"content": "别名日志C：未解决", "result": "未解决"},
        headers=auth(admin_token),
    )
    assert c.status_code == 201, c.get_json()
    id_c = c.get_json()["log"]["id"]
    assert c.get_json()["log"]["status"] == 0
    d = client.post(
        "/api/admin/problem-logs",
        json={"content": "别名日志D：已解决", "result": "已解决"},
        headers=auth(admin_token),
    )
    assert d.status_code == 201
    assert d.get_json()["log"]["status"] == 1

    # 别名切换状态
    assert client.put(
        "/api/admin/problem-logs/%d" % id_c, json=[], headers=auth(admin_token)
    ).status_code == 400
    assert client.put(
        "/api/admin/problem-logs/%d" % id_c, json={"status": 9}, headers=auth(admin_token)
    ).status_code == 400
    assert client.put(
        "/api/admin/problem-logs/999999", json={"status": 1}, headers=auth(admin_token)
    ).status_code == 404
    toggled = client.put(
        "/api/admin/problem-logs/%d" % id_c, json={"status": 1}, headers=auth(admin_token)
    )
    assert toggled.status_code == 200, toggled.get_json()
    assert toggled.get_json()["ok"] is True
    assert toggled.get_json()["log"]["status"] == 1
    back = client.put(
        "/api/admin/problem-logs/%d" % id_c,
        json={"result": "未解决"},
        headers=auth(admin_token),
    )
    assert back.status_code == 200
    assert back.get_json()["log"]["status"] == 0
    again = client.put(
        "/api/admin/problem-logs/%d" % id_c,
        json={"result": "resolved"},
        headers=auth(admin_token),
    )
    assert again.status_code == 200
    assert again.get_json()["log"]["status"] == 1

    # ---- 快捷语录 ----
    replies = client.get("/api/admin/quick-replies", headers=auth(admin_token))
    assert replies.status_code == 200
    assert isinstance(replies.get_json()["replies"], list)
    for body in ([], {}, {"content": ""}, {"content": "x" * 501}):
        resp = client.post("/api/admin/quick-replies", json=body, headers=auth(admin_token))
        assert resp.status_code == 400, (body, resp.status_code, resp.get_json())

    added = client.post(
        "/api/admin/quick-replies",
        json={"content": "回归快捷话术A"},
        headers=auth(admin_token),
    )
    assert added.status_code == 201, added.get_json()
    assert added.get_json()["ok"] is True
    rid = added.get_json()["reply"]["id"]
    assert added.get_json()["reply"]["content"] == "回归快捷话术A"
    listed = client.get("/api/admin/quick-replies", headers=auth(admin_token)).get_json()["replies"]
    assert any(r["id"] == rid for r in listed)

    assert client.delete("/api/admin/quick-replies/999999", headers=auth(admin_token)).status_code == 404
    removed = client.delete("/api/admin/quick-replies/%d" % rid, headers=auth(admin_token))
    assert removed.status_code == 200
    assert removed.get_json()["ok"] is True
    listed = client.get("/api/admin/quick-replies", headers=auth(admin_token)).get_json()["replies"]
    assert all(r["id"] != rid for r in listed)
    assert client.delete("/api/admin/quick-replies/%d" % rid, headers=auth(admin_token)).status_code == 404


# ---------------------------------------------------------------------------
# 管理员增删与别名
# ---------------------------------------------------------------------------
def test_admin_admins_management_aliases(client):
    """管理员增删（二次验证 / 1 号超管保护）与 /api/admin/admins 兼容别名。"""
    ops = _make_admin("ops_admin@test.local", "Admin@2026")
    ops_token = login(client, "ops_admin@test.local", "Admin@2026")
    target = make_user("target_user@test.local")
    target_token = login(client, "target_user@test.local")
    tid = target["id"]

    # 主路径：加管理员
    assert client.post(
        "/api/admin/admins/add", json=[], headers=auth(ops_token)
    ).status_code == 400
    assert client.post(
        "/api/admin/admins/add", json={"uid": tid}, headers=auth(ops_token)
    ).status_code == 400
    wrong_pw = client.post(
        "/api/admin/admins/add",
        json={"uid": tid, "password": "wrong-password"},
        headers=auth(ops_token),
    )
    assert wrong_pw.status_code == 403
    assert "验证密码不正确" in wrong_pw.get_json()["error"]
    assert client.post(
        "/api/admin/admins/add",
        json={"uid": "abc", "password": "Admin@2026"},
        headers=auth(ops_token),
    ).status_code == 400
    assert client.post(
        "/api/admin/admins/add",
        json={"uid": 999999, "password": "Admin@2026"},
        headers=auth(ops_token),
    ).status_code == 404

    added = client.post(
        "/api/admin/admins/add",
        json={"uid": tid, "password": "Admin@2026"},
        headers=auth(ops_token),
    )
    assert added.status_code == 200, added.get_json()
    assert added.get_json()["ok"] is True
    assert added.get_json()["is_admin"] == 1
    assert any(a["id"] == tid for a in added.get_json()["admins"])
    # 被提升的用户立刻具备管理员身份
    promoted = client.get("/api/admin/check-identity", headers=auth(target_token))
    assert promoted.status_code == 200, promoted.get_json()
    assert promoted.get_json()["is_admin"] is True

    # 主路径：移除管理员（1 号超管不可移除）
    protected = client.post(
        "/api/admin/admins/remove",
        json={"uid": 1, "password": "Admin@2026"},
        headers=auth(ops_token),
    )
    assert protected.status_code == 403
    assert protected.get_json()["code"] == "protected_admin"
    assert client.post(
        "/api/admin/admins/remove",
        json={"uid": tid, "password": "wrong"},
        headers=auth(ops_token),
    ).status_code == 403
    assert client.post(
        "/api/admin/admins/remove", json={"uid": tid}, headers=auth(ops_token)
    ).status_code == 400
    assert client.post(
        "/api/admin/admins/remove",
        json={"uid": 999999, "password": "Admin@2026"},
        headers=auth(ops_token),
    ).status_code == 404
    removed = client.post(
        "/api/admin/admins/remove",
        json={"uid": tid, "password": "Admin@2026"},
        headers=auth(ops_token),
    )
    assert removed.status_code == 200, removed.get_json()
    assert removed.get_json()["is_admin"] == 0
    demoted = client.get("/api/admin/check-identity", headers=auth(target_token))
    assert demoted.status_code == 403

    # 兼容别名：GET / POST / DELETE /api/admin/admins
    listed = client.get("/api/admin/admins", headers=auth(ops_token))
    assert listed.status_code == 200, listed.get_json()
    admins = listed.get_json()["admins"]
    assert any(a["uid"] == ops["id"] and a["builtin"] is False for a in admins)
    assert all("password_hash" not in a for a in admins)
    assert all(set(("uid", "id", "email", "nickname", "avatar", "builtin")).issubset(a.keys()) for a in admins)

    assert client.post("/api/admin/admins", json=[], headers=auth(ops_token)).status_code == 400
    # 兼容别名同样要求操作者密码（修复：原来绕过二次验证）
    assert client.post(
        "/api/admin/admins", json={"uid": tid}, headers=auth(ops_token)
    ).status_code == 400
    assert client.post(
        "/api/admin/admins", json={"uid": 999999, "password": "Admin@2026"}, headers=auth(ops_token)
    ).status_code == 404
    assert client.post(
        "/api/admin/admins", json={"email": "nobody@test.local", "password": "Admin@2026"}, headers=auth(ops_token)
    ).status_code == 404
    alias_add = client.post(
        "/api/admin/admins", json={"email": "target_user@test.local", "password": "Admin@2026"}, headers=auth(ops_token)
    )
    assert alias_add.status_code == 201, alias_add.get_json()
    assert alias_add.get_json()["ok"] is True
    assert any(a["uid"] == tid for a in alias_add.get_json()["admins"])

    assert client.delete("/api/admin/admins/1", json={"password": "Admin@2026"}, headers=auth(ops_token)).status_code == 403
    assert client.delete("/api/admin/admins/999999", json={"password": "Admin@2026"}, headers=auth(ops_token)).status_code == 404
    assert client.delete("/api/admin/admins/%d" % tid, headers=auth(ops_token)).status_code == 400
    alias_remove = client.delete("/api/admin/admins/%d" % tid, json={"password": "Admin@2026"}, headers=auth(ops_token))
    assert alias_remove.status_code == 200, alias_remove.get_json()
    assert all(a["uid"] != tid for a in alias_remove.get_json()["admins"])
    # 被移除后不再具备管理员身份
    assert client.get("/api/admin/check-identity", headers=auth(target_token)).status_code == 403


# ---------------------------------------------------------------------------
# 通知中心
# ---------------------------------------------------------------------------
def test_notifications_crud_validation_and_sanitize(client):
    """通知：创建校验、危险标签清洗、局部更新、删除与草稿列表。"""
    _make_admin("notify_admin@test.local")
    admin_token = login(client, "notify_admin@test.local", "Admin@2026")

    # 创建校验
    for body in (
        [],
        {},
        {"title": ""},
        {"title": "   "},
        {"title": "x" * 81},
        {"title": "ok", "content": 123},
        {"title": "ok", "content": "x" * 20001},
        {"title": "ok", "image_url": "javascript:alert(1)"},
        {"title": "ok", "image_url": 123},
        {"title": "ok", "publish_date": 123},
        {"title": "ok", "visible_at": 123},
    ):
        resp = client.post("/api/notifications", json=body, headers=auth(admin_token))
        assert resp.status_code == 400, (body, resp.status_code, resp.get_json())

    dirty = (
        '<script>alert("xss")</script>第一行<br>第二行'
        '<iframe src="https://evil.example"></iframe>'
        "<b>粗体</b><img src=x onerror=alert(2)>"
        "<style>body{color:red}</style>结尾&amp;实体"
    )
    created = client.post(
        "/api/notifications",
        json={"title": "清洗测试", "content": dirty, "image_url": "/static/uploads/demo.png"},
        headers=auth(admin_token),
    )
    assert created.status_code == 201, created.get_json()
    nb = created.get_json()
    nid = nb["id"]
    assert nb["status"] == "draft"
    content = nb["content"]
    for bad in (
        "<script",
        "alert",
        "<iframe",
        "<b>",
        "<img",
        "onerror",
        "<style",
        "body{color:red}",
    ):
        assert bad not in content, (bad, content)
    assert "第一行\n第二行" in content
    assert "粗体" in content
    assert "结尾&实体" in content

    with_image = client.post(
        "/api/notifications",
        json={"title": "带图通知", "content": "正文", "image_url": "/static/uploads/demo.png"},
        headers=auth(admin_token),
    )
    assert with_image.status_code == 201
    second_id = with_image.get_json()["id"]

    # 局部更新：只改 title，正文/配图保持
    renamed = client.put(
        "/api/notifications/%d" % nid, json={"title": "新标题"}, headers=auth(admin_token)
    )
    assert renamed.status_code == 200, renamed.get_json()
    assert renamed.get_json()["title"] == "新标题"
    assert renamed.get_json()["content"] == content
    assert renamed.get_json()["image_url"] == "/static/uploads/demo.png"

    sanitized_update = client.put(
        "/api/notifications/%d" % nid,
        json={"content": "<script>bad()</script>更新正文<object>obj</object>"},
        headers=auth(admin_token),
    )
    assert sanitized_update.status_code == 200, sanitized_update.get_json()
    assert sanitized_update.get_json()["content"] == "更新正文"

    # 更新校验
    for body in (
        [],
        {"title": ""},
        {"title": "x" * 81},
        {"content": 123},
        {"content": "x" * 20001},
        {"image_url": "javascript:x"},
        {"image_url": 123},
        {"publish_date": 123},
        {"visible_at": 123},
    ):
        resp = client.put(
            "/api/notifications/%d" % nid, json=body, headers=auth(admin_token)
        )
        assert resp.status_code == 400, (body, resp.status_code, resp.get_json())
    assert client.put(
        "/api/notifications/999999", json={"title": "x"}, headers=auth(admin_token)
    ).status_code == 404

    # 草稿列表（管理员）：两个都在
    drafts = client.get("/api/notifications?include=drafts", headers=auth(admin_token))
    assert drafts.status_code == 200
    ids = {n["id"] for n in drafts.get_json()["notifications"]}
    assert {nid, second_id}.issubset(ids)
    all_items = client.get("/api/notifications?include=all", headers=auth(admin_token))
    assert all_items.status_code == 200
    assert {nid, second_id}.issubset({n["id"] for n in all_items.get_json()["notifications"]})

    # 删除
    assert client.delete("/api/notifications/999999", headers=auth(admin_token)).status_code == 404
    deleted = client.delete("/api/notifications/%d" % nid, headers=auth(admin_token))
    assert deleted.status_code == 200
    assert deleted.get_json()["deleted"] == nid
    assert client.delete("/api/notifications/%d" % nid, headers=auth(admin_token)).status_code == 404
    drafts = client.get("/api/notifications?include=drafts", headers=auth(admin_token))
    assert all(n["id"] != nid for n in drafts.get_json()["notifications"])


def test_notifications_visibility_and_auth(client):
    """通知可见性（草稿/定时生效时间）与权限边界（游客/普通用户/未登录）。"""
    _make_admin("notify_auth_admin@test.local")
    admin_token = login(client, "notify_auth_admin@test.local", "Admin@2026")
    make_user("notify_auth_user@test.local")
    user_token = login(client, "notify_auth_user@test.local")

    assert client.get("/api/notifications").status_code == 200
    assert client.get("/api/notifications").get_json()["notifications"] == []

    # 定时生效（未来）：即使已发布，游客也不可见
    future = client.post(
        "/api/notifications",
        json={
            "title": "未来公告",
            "content": "未来正文",
            "visible_at": "2099-01-01 00:00",
        },
        headers=auth(admin_token),
    )
    assert future.status_code == 201, future.get_json()
    future_id = future.get_json()["id"]
    published_future = client.put(
        "/api/notifications/%d/publish" % future_id, headers=auth(admin_token)
    )
    assert published_future.status_code == 200, published_future.get_json()
    assert published_future.get_json()["status"] == "published"
    assert published_future.get_json()["visible_at"] == "2099-01-01 00:00"
    assert all(
        n["id"] != future_id
        for n in client.get("/api/notifications").get_json()["notifications"]
    )

    # 立即生效的公告：发布后游客可见
    now_draft = client.post(
        "/api/notifications",
        json={"title": "立即公告", "content": "立即正文"},
        headers=auth(admin_token),
    )
    assert now_draft.status_code == 201
    now_id = now_draft.get_json()["id"]
    # 草稿阶段游客不可见
    assert all(
        n["id"] != now_id for n in client.get("/api/notifications").get_json()["notifications"]
    )
    assert client.put(
        "/api/notifications/%d/publish" % now_id, headers=auth(admin_token)
    ).status_code == 200
    guest = client.get("/api/notifications")
    assert guest.status_code == 200
    visible_ids = {n["id"] for n in guest.get_json()["notifications"]}
    assert now_id in visible_ids and future_id not in visible_ids
    # 发布不存在的草稿 → 404
    assert client.put(
        "/api/notifications/999999/publish", headers=auth(admin_token)
    ).status_code == 404

    # 草稿列表：游客（无 JWT）与普通用户都 403；未登录写操作 401
    for headers in ({}, auth(user_token)):
        resp = client.get("/api/notifications?include=drafts", headers=headers)
        assert resp.status_code == 403, (headers, resp.status_code, resp.get_json())
        assert resp.get_json()["code"] == ADMIN_DENY_CODE

    for method, path, body in (
        ("post", "/api/notifications", {"title": "越权", "content": "x"}),
        ("post", "/api/notifications/draft", {}),
        ("put", "/api/notifications/%d" % now_id, {"title": "越权"}),
        ("delete", "/api/notifications/%d" % now_id, None),
    ):
        kwargs = {"headers": auth(user_token)}
        if body is not None:
            kwargs["json"] = body
        resp = getattr(client, method)(path, **kwargs)
        assert resp.status_code == 403, ("user", method, path, resp.status_code, resp.get_json())

        kwargs = {}
        if body is not None:
            kwargs["json"] = body
        resp = getattr(client, method)(path, **kwargs)
        assert resp.status_code == 401, ("guest", method, path, resp.status_code, resp.get_json())


# ---------------------------------------------------------------------------
# 临时滚动通知
# ---------------------------------------------------------------------------
def test_temp_notices_public_and_admin_crud(client):
    """滚动通知：public active 列表按时间窗过滤；管理员 CRUD 与状态判定。"""
    _make_admin("temp_admin@test.local")
    admin_token = login(client, "temp_admin@test.local", "Admin@2026")
    make_user("temp_user@test.local")
    user_token = login(client, "temp_user@test.local")

    # 游客（登录页）即可读取 active_temp；初始为空
    active = client.get("/api/notices/active_temp")
    assert active.status_code == 200, active.get_json()
    ab = active.get_json()
    assert ab["notices"] == []
    assert ab["count"] == 0
    assert "server_time" in ab and "version" in ab

    admin_list = client.get("/api/admin/temp-notices", headers=auth(admin_token))
    assert admin_list.status_code == 200, admin_list.get_json()
    assert admin_list.get_json()["notices"] == []
    assert admin_list.get_json()["count"] == 0
    assert admin_list.get_json()["default_content"]

    # 创建校验
    valid_start = _now_shift(hours=-1)
    valid_end = _now_shift(hours=1)
    for body in (
        [],
        {},
        {"content": "  ", "start_time": valid_start, "end_time": valid_end},
        {"content": "x" * 201, "start_time": valid_start, "end_time": valid_end},
        {"content": "缺少时间"},
        {"content": "坏时间", "start_time": "2026/01/01", "end_time": valid_end},
        {"content": "结束早于开始", "start_time": valid_end, "end_time": valid_start},
        {"content": "相同时间", "start_time": valid_start, "end_time": valid_start},
    ):
        resp = client.post("/api/admin/temp-notices", json=body, headers=auth(admin_token))
        assert resp.status_code == 400, (body, resp.status_code, resp.get_json())

    # 播放中
    playing = client.post(
        "/api/admin/temp-notices",
        json={"content": "滚动通知：回归测试进行中", "start_time": valid_start, "end_time": valid_end},
        headers=auth(admin_token),
    )
    assert playing.status_code == 201, playing.get_json()
    p_notice = playing.get_json()["notice"]
    pid = p_notice["id"]
    assert p_notice["status"] == "playing"
    assert p_notice["is_active"] == 1

    # 未开始 / 已过期
    upcoming = client.post(
        "/api/admin/temp-notices",
        json={
            "content": "未开始通知",
            "start_time": _now_shift(days=1),
            "end_time": _now_shift(days=2),
        },
        headers=auth(admin_token),
    )
    assert upcoming.status_code == 201, upcoming.get_json()
    uid_upcoming = upcoming.get_json()["notice"]["id"]
    assert upcoming.get_json()["notice"]["status"] == "upcoming"
    expired = client.post(
        "/api/admin/temp-notices",
        json={
            "content": "已过期通知",
            "start_time": _now_shift(days=-2),
            "end_time": _now_shift(days=-1),
        },
        headers=auth(admin_token),
    )
    assert expired.status_code == 201, expired.get_json()
    uid_expired = expired.get_json()["notice"]["id"]
    assert expired.get_json()["notice"]["status"] == "expired"

    # public active 只含播放中的那条，且只暴露 4 个字段
    pub = client.get("/api/notices/active_temp")
    assert pub.status_code == 200
    pb = pub.get_json()
    assert pb["count"] == 1
    assert [n["id"] for n in pb["notices"]] == [pid]
    assert set(pb["notices"][0].keys()) == {"id", "content", "start_time", "end_time"}
    assert pb["notices"][0]["content"] == "滚动通知：回归测试进行中"
    # 普通登录用户同样可读
    assert client.get("/api/notices/active_temp", headers=auth(user_token)).status_code == 200

    # 后台列表带状态
    rows = client.get("/api/admin/temp-notices", headers=auth(admin_token)).get_json()
    assert rows["count"] == 3
    status_map = {n["id"]: n["status"] for n in rows["notices"]}
    assert status_map == {pid: "playing", uid_upcoming: "upcoming", uid_expired: "expired"}

    # 更新：局部改文案，时间窗保持不变
    updated = client.put(
        "/api/admin/temp-notices/%d" % pid,
        json={"content": "滚动通知：文案已更新"},
        headers=auth(admin_token),
    )
    assert updated.status_code == 200, updated.get_json()
    assert updated.get_json()["notice"]["content"] == "滚动通知：文案已更新"
    assert updated.get_json()["notice"]["start_time"] == p_notice["start_time"]
    assert updated.get_json()["notice"]["end_time"] == p_notice["end_time"]
    assert updated.get_json()["notice"]["status"] == "playing"

    # 停用 → paused，前台不可见；再启用恢复播放
    paused = client.put(
        "/api/admin/temp-notices/%d" % pid, json={"is_active": 0}, headers=auth(admin_token)
    )
    assert paused.status_code == 200, paused.get_json()
    assert paused.get_json()["notice"]["status"] == "paused"
    assert paused.get_json()["notice"]["is_active"] == 0
    assert client.get("/api/notices/active_temp").get_json()["count"] == 0
    resumed = client.put(
        "/api/admin/temp-notices/%d" % pid, json={"is_active": 1}, headers=auth(admin_token)
    )
    assert resumed.status_code == 200
    assert resumed.get_json()["notice"]["status"] == "playing"
    pub = client.get("/api/notices/active_temp").get_json()
    assert pub["count"] == 1
    assert pub["notices"][0]["content"] == "滚动通知：文案已更新"

    # 更新校验
    assert client.put(
        "/api/admin/temp-notices/%d" % pid, json=[], headers=auth(admin_token)
    ).status_code == 400
    assert client.put(
        "/api/admin/temp-notices/%d" % pid, json={"content": ""}, headers=auth(admin_token)
    ).status_code == 400
    assert client.put(
        "/api/admin/temp-notices/%d" % pid,
        json={"start_time": "bad-time"},
        headers=auth(admin_token),
    ).status_code == 400
    assert client.put(
        "/api/admin/temp-notices/%d" % pid,
        json={"end_time": _now_shift(hours=-3)},
        headers=auth(admin_token),
    ).status_code == 400
    assert client.put(
        "/api/admin/temp-notices/999999", json={"content": "x"}, headers=auth(admin_token)
    ).status_code == 404

    # 删除
    assert client.delete(
        "/api/admin/temp-notices/999999", headers=auth(admin_token)
    ).status_code == 404
    removed = client.delete(
        "/api/admin/temp-notices/%d" % uid_upcoming, headers=auth(admin_token)
    )
    assert removed.status_code == 200, removed.get_json()
    assert removed.get_json()["ok"] is True
    assert removed.get_json()["id"] == uid_upcoming
    assert client.delete(
        "/api/admin/temp-notices/%d" % uid_upcoming, headers=auth(admin_token)
    ).status_code == 404
    remaining_ids = {
        n["id"]
        for n in client.get("/api/admin/temp-notices", headers=auth(admin_token)).get_json()["notices"]
    }
    assert uid_upcoming not in remaining_ids
    assert {pid, uid_expired}.issubset(remaining_ids)
    # 删除未开始/已过期条目不影响正在播放的条目
    assert [n["id"] for n in client.get("/api/notices/active_temp").get_json()["notices"]] == [pid]
