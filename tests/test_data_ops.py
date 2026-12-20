"""数据进出与周期业务蓝图回归（v0.16.49 抽取后行为不变）。

覆盖：CSV 导出 / 分类与账户排序 / 月度结账 / 周期模板 CRUD 与生成 / 报销列表 / 三端同步。
"""

from conftest import auth, login, make_user


def _seed_record(client, token, **overrides):
    payload = {
        "amount": 20,
        "category": "餐饮",
        "note": "早餐",
        "account": "微信",
        "type": "expense",
    }
    payload.update(overrides)
    resp = client.post("/api/records", json=payload, headers=auth(token))
    assert resp.status_code == 201, resp.get_json()
    return resp.get_json()


def test_export_csv_with_bom(client):
    make_user("export@test.local")
    token = login(client, "export@test.local")
    _seed_record(client, token, note="导出测试早餐")

    resp = client.get("/api/export", headers=auth(token))
    assert resp.status_code == 200
    assert "text/csv" in resp.headers.get("Content-Type", "")
    raw = resp.get_data()
    assert raw.startswith(b"\xef\xbb\xbf"), "CSV 必须带 UTF-8 BOM，Excel 打开才不乱码"
    text = raw.decode("utf-8-sig")
    assert "日期" in text and "导出测试早餐" in text
    assert "attachment" in resp.headers.get("Content-Disposition", "")


def test_reorder_categories_and_accounts(client):
    make_user("order@test.local")
    token = login(client, "order@test.local")

    # 非法 body / 空数组 → 400
    assert client.put("/api/categories/order", json=[], headers=auth(token)).status_code == 400
    assert client.put("/api/categories/order", json={"ids": []}, headers=auth(token)).status_code == 400
    assert client.put("/api/categories/order", json={"ids": ["a"]}, headers=auth(token)).status_code == 400
    assert client.put("/api/accounts/order", json={}, headers=auth(token)).status_code == 400

    # 合法排序：把自己账户按给定顺序重排
    accounts = client.get("/api/accounts", headers=auth(token)).get_json()["accounts"]
    names = [a["name"] for a in accounts]
    if len(names) >= 2:
        reversed_names = list(reversed(names))
        ok = client.put("/api/accounts/order", json={"names": reversed_names}, headers=auth(token))
        assert ok.status_code == 200, ok.get_json()
        after = [a["name"] for a in client.get("/api/accounts", headers=auth(token)).get_json()["accounts"]]
        assert after == reversed_names


def test_monthly_settlement(client):
    make_user("settle@test.local")
    token = login(client, "settle@test.local")
    _seed_record(client, token)

    resp = client.get("/api/biz/monthly-settlement?month=2026-12", headers=auth(token))
    assert resp.status_code == 200, resp.get_json()
    body = resp.get_json()
    assert "2026-12" in body.get("available_months", [])


def test_recurring_template_crud_and_generate(client):
    make_user("recur@test.local")
    token = login(client, "recur@test.local")

    created = client.post(
        "/api/biz/recurring/templates",
        json={"name": "房租", "record_type": "expense", "amount": 1500, "day_of_month": 5, "account": "微信"},
        headers=auth(token),
    )
    assert created.status_code == 201, created.get_json()
    tpl_id = created.get_json()["template"]["id"]

    listed = client.get("/api/biz/recurring/templates", headers=auth(token)).get_json()
    assert any(t["id"] == tpl_id for t in listed["templates"])
    assert client.get("/api/biz/recurring/reminders", headers=auth(token)).status_code == 200

    updated = client.put(
        "/api/biz/recurring/templates/%d" % tpl_id,
        json={"amount": 1600},
        headers=auth(token),
    )
    assert updated.status_code == 200, updated.get_json()

    # 手动生成账单：唯一动余额入口
    generated = client.post(
        "/api/biz/recurring/templates/%d/generate" % tpl_id,
        json={"date": "2026-12-05 09:00"},
        headers=auth(token),
    )
    assert generated.status_code == 200, generated.get_json()
    assert generated.get_json()["record"]["amount"] == 1600

    assert client.delete("/api/biz/recurring/templates/%d" % tpl_id, headers=auth(token)).status_code == 200
    assert client.delete("/api/biz/recurring/templates/%d" % tpl_id, headers=auth(token)).status_code == 404
    assert client.post(
        "/api/biz/recurring/templates", json={"name": "", "amount": 1}, headers=auth(token)
    ).status_code == 400


def test_reimbursements_list_and_export(client):
    make_user("biz@test.local")
    token = login(client, "biz@test.local")
    resp = client.get("/api/biz/reimbursements", headers=auth(token))
    assert resp.status_code == 200, resp.get_json()
    assert "reimbursements" in resp.get_json()

    export = client.get("/api/biz/reimbursements/export", headers=auth(token))
    assert export.status_code == 200
    assert "text/csv" in export.headers.get("Content-Type", "")
    assert export.get_data().startswith(b"\xef\xbb\xbf")


def test_sync_status_pull_push_resolve(client):
    make_user("sync@test.local")
    token = login(client, "sync@test.local")

    status = client.get("/api/sync/status", headers=auth(token))
    assert status.status_code == 200, status.get_json()

    assert client.post("/api/sync/pull", json=[], headers=auth(token)).status_code == 400
    assert client.post("/api/sync/pull", json={"entity_types": "records"}, headers=auth(token)).status_code == 400
    pulled = client.post("/api/sync/pull", json={"since": 0}, headers=auth(token))
    assert pulled.status_code == 200, pulled.get_json()

    pushed = client.post("/api/sync/push", json={"changes": [], "device_id": "test-device"}, headers=auth(token))
    assert pushed.status_code == 200, pushed.get_json()
    assert client.post("/api/sync/push", json=[], headers=auth(token)).status_code == 400

    resolved = client.post("/api/sync/resolve", json={"resolutions": []}, headers=auth(token))
    assert resolved.status_code == 200, resolved.get_json()
    assert client.post("/api/sync/resolve", json=[], headers=auth(token)).status_code == 400


def test_data_ops_routes_require_auth(client):
    for method, path in [
        ("get", "/api/export"),
        ("put", "/api/categories/order"),
        ("get", "/api/biz/monthly-settlement"),
        ("get", "/api/biz/recurring/templates"),
        ("get", "/api/biz/reimbursements"),
        ("get", "/api/sync/status"),
        ("post", "/api/sync/pull"),
    ]:
        resp = getattr(client, method)(path, json={} if method in ("put", "post") else None)
        assert resp.status_code == 401, (method, path, resp.status_code)
