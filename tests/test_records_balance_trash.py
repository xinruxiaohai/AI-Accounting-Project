"""记账 CRUD 与余额联动 + 回收站测试。"""

from conftest import auth, login, make_user


def _balance(client, token, account):
    body = client.get("/api/accounts", headers=auth(token)).get_json()
    for item in body["accounts"]:
        if item["name"] == account:
            return item["balance"]
    raise AssertionError("account not found: %s" % account)


def test_create_record_updates_balance(client):
    """记一笔支出应扣减账户余额；删除进回收站后余额回滚。"""
    make_user("bal@test.local")
    token = login(client, "bal@test.local")

    before = _balance(client, token, "微信")
    resp = client.post(
        "/api/records",
        json={
            "amount": 35.5,
            "category": "交通",
            "note": "打车",
            "account": "微信",
            "type": "expense",
        },
        headers=auth(token),
    )
    assert resp.status_code == 201
    record_id = resp.get_json()["id"]
    assert abs(_balance(client, token, "微信") - (before - 35.5)) < 0.01

    # 删除 → 回收站 + 余额回滚
    deleted = client.delete("/api/records/%d" % record_id, headers=auth(token))
    assert deleted.status_code == 200
    assert deleted.get_json().get("trashed") is True
    assert abs(_balance(client, token, "微信") - before) < 0.01

    # 回收站能看到，普通列表看不到
    trash = client.get("/api/records/trash", headers=auth(token)).get_json()
    assert any(r["id"] == record_id for r in trash["records"])
    assert client.get("/api/records", headers=auth(token)).get_json()["count"] == 0

    # 恢复 → 余额再次扣减
    restored = client.put(
        "/api/records/%d/restore" % record_id, headers=auth(token)
    )
    assert restored.status_code == 200
    assert abs(_balance(client, token, "微信") - (before - 35.5)) < 0.01

    # 彻底删除前需要重新移入回收站（restore 已把 deleted_at 清空）
    client.delete("/api/records/%d" % record_id, headers=auth(token))
    purged = client.delete(
        "/api/records/%d/purge" % record_id, headers=auth(token)
    )
    assert purged.status_code == 200
    assert client.get("/api/records/trash", headers=auth(token)).get_json()["count"] == 0


def test_transfer_moves_balance_between_accounts(client):
    """转账：转出账户减 amount+fee，转入账户加 amount。"""
    make_user("transfer@test.local")
    token = login(client, "transfer@test.local")
    # 先给微信充 200
    client.post(
        "/api/records",
        json={"amount": 200, "category": "其他", "note": "初始", "type": "income", "account": "微信"},
        headers=auth(token),
    )
    wechat_before = _balance(client, token, "微信")
    alipay_before = _balance(client, token, "支付宝")

    resp = client.post(
        "/api/records",
        json={
            "amount": 50,
            "type": "transfer",
            "account": "微信",
            "to_account": "支付宝",
            "fee": 2,
            "note": "转账测试",
        },
        headers=auth(token),
    )
    assert resp.status_code == 201, resp.get_json()
    assert abs(_balance(client, token, "微信") - (wechat_before - 52)) < 0.01
    assert abs(_balance(client, token, "支付宝") - (alipay_before + 50)) < 0.01


def test_create_record_validation(client):
    """amount / type / 账户等参数校验。"""
    make_user("valid@test.local")
    token = login(client, "valid@test.local")

    bad_amount = client.post(
        "/api/records", json={"amount": -1, "category": "餐饮"}, headers=auth(token)
    )
    assert bad_amount.status_code == 400
    bad_type = client.post(
        "/api/records", json={"amount": 1, "type": "weird", "category": "餐饮"}, headers=auth(token)
    )
    assert bad_type.status_code == 400
    bad_transfer = client.post(
        "/api/records",
        json={"amount": 1, "type": "transfer", "account": "微信", "to_account": "微信"},
        headers=auth(token),
    )
    assert bad_transfer.status_code == 400


def test_update_record_and_statistics(client):
    """整条更新账目后统计口径一致（after_request 清缓存）。"""
    make_user("stats@test.local")
    token = login(client, "stats@test.local")
    created = client.post(
        "/api/records",
        json={"amount": 100, "category": "购物", "type": "expense", "account": "现金", "note": "旧"},
        headers=auth(token),
    ).get_json()
    rid = created["id"]

    before = client.get("/api/statistics", headers=auth(token)).get_json()
    updated = client.put(
        "/api/records/%d" % rid,
        json={"amount": 300, "category": "购物", "type": "expense", "account": "现金", "note": "新"},
        headers=auth(token),
    )
    assert updated.status_code == 200
    after = client.get("/api/statistics", headers=auth(token)).get_json()
    # 更新后总支出应增加 200（统计字段名是 expense_total）
    assert float(after.get("expense_total", 0)) - float(before.get("expense_total", 0)) >= 199.99
