"""借贷与报销归档回归：仅已结清/已报销完可归档、默认列表隐藏、可取消、跨用户隔离。"""

from conftest import auth, login, make_user


def _make_debt(client, token, contact_id, amount=100):
    resp = client.post(
        "/api/debts",
        json={"contact_id": contact_id, "amount": amount, "type": "lend", "account": "微信"},
        headers=auth(token),
    )
    assert resp.status_code == 201, resp.get_json()
    return resp.get_json()["id"]


def test_debt_archive_flow_and_isolation(client):
    make_user("debt_arch@test.local")
    make_user("debt_other@test.local")
    token = login(client, "debt_arch@test.local")
    other = login(client, "debt_other@test.local")
    contact = client.post(
        "/api/contacts", json={"name": "小王"}, headers=auth(token)
    ).get_json()
    debt_id = _make_debt(client, token, contact["id"])

    # 未结清不能归档
    early = client.post("/api/debts/%d/archive" % debt_id, headers=auth(token))
    assert early.status_code == 400
    assert "已结清" in early.get_json()["error"]

    # 结清后归档
    assert client.post(
        "/api/debts/%d/settle" % debt_id, json={}, headers=auth(token)
    ).status_code == 200
    archived = client.post("/api/debts/%d/archive" % debt_id, headers=auth(token))
    assert archived.status_code == 200, archived.get_json()
    assert archived.get_json()["debt"]["archived"] is True

    # 默认列表隐藏；archived=1 只看归档；archived=all 全部；archived_count 准确
    active = client.get("/api/debts", headers=auth(token)).get_json()
    assert active["count"] == 0 and active["archived_count"] == 1
    only_archived = client.get("/api/debts?archived=1", headers=auth(token)).get_json()
    assert only_archived["count"] == 1
    assert only_archived["debts"][0]["archived"] is True
    assert client.get("/api/debts?archived=all", headers=auth(token)).get_json()["count"] == 1

    # 跨用户不能操作他人借贷
    assert client.post("/api/debts/%d/unarchive" % debt_id, headers=auth(other)).status_code == 404
    assert client.post("/api/debts/%d/archive" % debt_id, headers=auth(other)).status_code == 404

    # 取消归档恢复
    un = client.post("/api/debts/%d/unarchive" % debt_id, headers=auth(token))
    assert un.status_code == 200 and un.get_json()["debt"]["archived"] is False
    assert client.get("/api/debts", headers=auth(token)).get_json()["count"] == 1
    assert client.post("/api/debts/999999/archive", headers=auth(token)).status_code == 404


def test_debt_reopened_clears_archive(client):
    make_user("debt_reopen@test.local")
    token = login(client, "debt_reopen@test.local")
    contact = client.post(
        "/api/contacts", json={"name": "小张"}, headers=auth(token)
    ).get_json()
    debt_id = _make_debt(client, token, contact["id"])
    client.post("/api/debts/%d/settle" % debt_id, json={}, headers=auth(token))
    assert client.post(
        "/api/debts/%d/archive" % debt_id, headers=auth(token)
    ).status_code == 200
    # 改回未结清：自动取消归档，回到默认列表
    reopened = client.put(
        "/api/debts/%d" % debt_id, json={"status": "unpaid"}, headers=auth(token)
    )
    assert reopened.status_code == 200, reopened.get_json()
    assert reopened.get_json()["archived"] is False
    assert client.get("/api/debts", headers=auth(token)).get_json()["count"] == 1


def test_reimbursement_archive_flow_and_isolation(client):
    make_user("reimb_arch@test.local")
    make_user("reimb_other@test.local")
    token = login(client, "reimb_arch@test.local")
    other = login(client, "reimb_other@test.local")
    contact = client.post(
        "/api/contacts", json={"name": "公司行政"}, headers=auth(token)
    ).get_json()
    rec = client.post(
        "/api/records",
        json={"amount": 80, "category": "交通", "note": "出差打车", "account": "微信",
              "type": "expense"},
        headers=auth(token),
    )
    assert rec.status_code == 201, rec.get_json()
    rid = rec.get_json()["id"]
    assert client.put(
        "/api/records/%d/reimbursement" % rid,
        json={"is_reimbursable": True, "contact_id": contact["id"],
              "total_reimbursement": 80, "reimbursed_amount": 0},
        headers=auth(token),
    ).status_code == 200

    # 未报销完不能归档
    early = client.post("/api/biz/reimbursements/%d/archive" % rid, headers=auth(token))
    assert early.status_code == 400
    assert "已报销完" in early.get_json()["error"]

    # 报销入账 80 → 已报销完，可归档
    assert client.post(
        "/api/records/%d/reimburse" % rid,
        json={"amount": 80, "account": "微信"}, headers=auth(token),
    ).status_code == 200
    archived = client.post("/api/biz/reimbursements/%d/archive" % rid, headers=auth(token))
    assert archived.status_code == 200, archived.get_json()

    # 默认列表隐藏 / archived=1 只看归档 / all 全部 / 导出筛选一致
    lst = client.get("/api/biz/reimbursements", headers=auth(token)).get_json()
    assert lst["reimbursements"] == [] and lst["archived_count"] == 1
    only_archived = client.get(
        "/api/biz/reimbursements?archived=1", headers=auth(token)
    ).get_json()
    assert len(only_archived["reimbursements"]) == 1
    assert only_archived["reimbursements"][0]["reimburse_archived"] is True
    assert len(client.get(
        "/api/biz/reimbursements?archived=all", headers=auth(token)
    ).get_json()["reimbursements"]) == 1
    export = client.get("/api/biz/reimbursements/export?archived=1", headers=auth(token))
    assert export.status_code == 200 and "出差打车" in export.get_data(as_text=True)

    # 跨用户 404
    assert client.post(
        "/api/biz/reimbursements/%d/unarchive" % rid, headers=auth(other)
    ).status_code == 404
    # 取消归档恢复
    un = client.post("/api/biz/reimbursements/%d/unarchive" % rid, headers=auth(token))
    assert un.status_code == 200
    assert len(client.get(
        "/api/biz/reimbursements", headers=auth(token)
    ).get_json()["reimbursements"]) == 1
    assert client.post(
        "/api/biz/reimbursements/999999/archive", headers=auth(token)
    ).status_code == 404


def test_closing_reimbursement_resets_archive(client):
    make_user("reimb_close@test.local")
    token = login(client, "reimb_close@test.local")
    contact = client.post(
        "/api/contacts", json={"name": "行政"}, headers=auth(token)
    ).get_json()
    rid = client.post(
        "/api/records",
        json={"amount": 50, "category": "餐饮", "note": "团建", "account": "现金",
              "type": "expense"},
        headers=auth(token),
    ).get_json()["id"]
    client.put(
        "/api/records/%d/reimbursement" % rid,
        json={"is_reimbursable": True, "contact_id": contact["id"],
              "total_reimbursement": 50, "reimbursed_amount": 0},
        headers=auth(token),
    )
    client.post(
        "/api/records/%d/reimburse" % rid, json={"amount": 50, "account": "现金"},
        headers=auth(token),
    )
    assert client.post(
        "/api/biz/reimbursements/%d/archive" % rid, headers=auth(token)
    ).status_code == 200
    # 关闭报销开关：归档标记同步清零，不再出现在任何报销列表
    assert client.put(
        "/api/records/%d/reimbursement" % rid,
        json={"is_reimbursable": False}, headers=auth(token),
    ).status_code == 200
    assert client.get(
        "/api/biz/reimbursements?archived=all", headers=auth(token)
    ).get_json()["reimbursements"] == []
