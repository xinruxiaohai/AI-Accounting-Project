"""发票 CRUD + 不计入统计 + 币种继承测试。"""

from conftest import auth, login, make_user


def test_invoice_crud(client):
    """发票新增 / 列表 / 编辑 / 删除全链路。"""
    make_user("invoice@test.local")
    token = login(client, "invoice@test.local")
    created = client.post(
        "/api/invoices",
        json={"title": "测试发票", "amount": 123.45, "invoice_date": "2026-12-20"},
        headers=auth(token),
    )
    assert created.status_code == 201, created.get_json()
    iid = created.get_json()["id"]

    listed = client.get("/api/invoices", headers=auth(token)).get_json()
    assert listed["count"] >= 1
    assert any(i["id"] == iid for i in listed["invoices"])

    updated = client.put(
        "/api/invoices/%d" % iid,
        json={"title": "改名发票", "amount": 200, "invoice_date": "2026-12-21"},
        headers=auth(token),
    )
    assert updated.status_code == 200
    assert updated.get_json()["title"] == "改名发票"

    deleted = client.delete("/api/invoices/%d" % iid, headers=auth(token))
    assert deleted.status_code == 200
    assert client.get("/api/invoices", headers=auth(token)).get_json()["count"] == 0


def test_invoice_validation(client):
    make_user("invoice2@test.local")
    token = login(client, "invoice2@test.local")
    resp = client.post(
        "/api/invoices", json={"title": "缺金额"}, headers=auth(token)
    )
    assert resp.status_code == 400


def test_exclude_from_stats_does_not_change_statistics(client):
    """exclude_from_stats=1 的账：钱照扣，统计不计入。"""
    make_user("exclude@test.local")
    token = login(client, "exclude@test.local")
    client.post(
        "/api/records",
        json={"amount": 500, "category": "其他", "type": "expense", "account": "现金", "exclude_from_stats": 1},
        headers=auth(token),
    )
    stats = client.get("/api/statistics", headers=auth(token)).get_json()
    assert stats["expense_total"] == 0  # 统计不计
    assert stats["balance_total"] == -500  # 余额仍扣

    records = client.get("/api/records", headers=auth(token)).get_json()["records"]
    assert records[0]["exclude_from_stats"] == 1


def test_currency_inherited_from_account(client):
    """不传 currency 时继承账户原币；显式传非法币种 400。"""
    import database as db
    from conftest import app

    make_user("currency@test.local")
    uid = db.get_user_by_email("currency@test.local")["id"]
    conn = db.get_conn()
    try:
        with conn:
            conn.execute(
                "UPDATE accounts SET currency = 'USD' WHERE user_id = ? AND name = '微信'", (uid,)
            )
    finally:
        conn.close()
    token = login(client, "currency@test.local")

    resp = client.post(
        "/api/records",
        json={"amount": 10, "category": "餐饮", "account": "微信", "type": "expense"},
        headers=auth(token),
    )
    assert resp.status_code == 201
    assert resp.get_json()["currency"] == "USD"

    bad = client.post(
        "/api/records",
        json={"amount": 10, "category": "餐饮", "account": "微信", "currency": "XXX"},
        headers=auth(token),
    )
    assert bad.status_code == 400
