"""审查发现的后端缺陷回归：金额有限性、AI 三表隔离、游客泄露、CSV 公式注入等。

所有测试跑在 conftest 的临时空库上，不触外网、不写 records.db。
"""

import invest_eastmoney
from conftest import auth, db, login, make_user


def _add_record(client, token, amount=100, account="现金", note="测试", kind="expense",
                to_account="", fee=0):
    body = {
        "amount": amount, "category": "餐饮", "note": note, "account": account,
        "type": kind, "date": "2026-12-21 12:00",
    }
    if to_account:
        body["to_account"] = to_account
        body["fee"] = fee
    resp = client.post("/api/records", json=body, headers=auth(token))
    assert resp.status_code == 201, resp.get_json()
    return resp.get_json()["id"]


def _account(client, token, name):
    rows = client.get("/api/accounts", headers=auth(token)).get_json()
    rows = rows.get("accounts", rows) if isinstance(rows, dict) else rows
    return next(row for row in rows if row["name"] == name)


def test_non_finite_amounts_and_types_rejected(client):
    make_user("num@test.local")
    token = login(client, "num@test.local")
    bad = (
        {"amount": float("inf"), "category": "餐饮", "account": "现金"},
        {"amount": float("nan"), "category": "餐饮", "account": "现金"},
        {"amount": 10, "category": "餐饮", "account": "现金", "note": 123},
        {"amount": 10, "category": "餐饮", "account": 123},
        {"amount": 10, "category": "餐饮", "account": "现金", "type": "transfer",
         "to_account": 456},
    )
    for body in bad:
        resp = client.post("/api/records", json=body, headers=auth(token))
        assert resp.status_code == 400, (body, resp.get_json())

    # 账户余额同样不能是 inf / nan
    for balance in (float("inf"), float("nan")):
        resp = client.post(
            "/api/accounts",
            json={"name": "坏账", "balance": balance},
            headers=auth(token),
        )
        assert resp.status_code == 400, resp.get_json()


def test_ai_revise_cannot_create_money_with_negative_fee(client):
    make_user("revise@test.local")
    token = login(client, "revise@test.local")
    client.post(
        "/api/accounts/微信/adjust_balance",
        json={"balance": 500, "generate_record": False}, headers=auth(token),
    )
    rid = _add_record(client, token, amount=100, account="微信", kind="transfer",
                      to_account="现金", fee=1)
    before = (_account(client, token, "微信")["balance"],
              _account(client, token, "现金")["balance"])
    resp = client.post(
        "/api/records/%d/ai-revise" % rid,
        json={"amount": 100, "fee": -100}, headers=auth(token),
    )
    assert resp.status_code == 400, resp.get_json()
    after = (_account(client, token, "微信")["balance"],
             _account(client, token, "现金")["balance"])
    assert after == before

    for bad_amount in ("1e999", "nan"):
        resp = client.post(
            "/api/records/%d/ai-revise" % rid,
            json={"amount": bad_amount}, headers=auth(token),
        )
        assert resp.status_code == 400, resp.get_json()


def test_reimbursement_rejects_non_finite_amount(client):
    make_user("reimb@test.local")
    token = login(client, "reimb@test.local")
    rid = _add_record(client, token)
    resp = client.put(
        "/api/records/%d/reimbursement" % rid,
        json={"is_reimbursable": True, "total_reimbursement": float("nan")},
        headers=auth(token),
    )
    assert resp.status_code == 400, resp.get_json()


def test_ai_memory_and_correction_log_are_user_isolated(client):
    make_user("alice@test.local")
    make_user("bob@test.local")
    alice_token = login(client, "alice@test.local")
    bob_token = login(client, "bob@test.local")
    rid = _add_record(client, alice_token, note="A的私密备注")
    corrected = client.post(
        "/api/records/%d/correction" % rid,
        json={"corrected_category": "餐饮", "original_text": "A私密原话-不要给B看",
              "note": "A的私密备注-体检"},
        headers=auth(alice_token),
    )
    assert corrected.status_code == 200, corrected.get_json()

    alice_memories = client.get("/api/ai-memory", headers=auth(alice_token)).get_json()
    assert any("A私密原话" in (m.get("original_text") or "")
               for m in alice_memories.get("items", []))
    for endpoint in ("/api/ai-memory", "/api/ai-correction-log"):
        body = client.get(endpoint, headers=auth(bob_token)).get_json()
        assert "A私密原话" not in str(body), endpoint
        assert "A的私密备注-体检" not in str(body), endpoint

    # B 不能删除 A 的记忆
    memory_id = next(m["id"] for m in alice_memories["items"]
                     if "A私密原话" in (m.get("original_text") or ""))
    assert client.delete("/api/ai-memory/%d" % memory_id,
                         headers=auth(bob_token)).status_code in (403, 404)
    assert any(m["id"] == memory_id for m in
               client.get("/api/ai-memory", headers=auth(alice_token)).get_json()["items"])


def test_guest_home_does_not_leak_admin_account_names(client):
    db.set_current_user(1)
    account, err = db.create_account("我的招商银行工资卡-私密")
    assert err is None, err
    html = client.get("/").get_data(as_text=True)
    assert "我的招商银行工资卡-私密" not in html


def test_non_dict_json_body_returns_400(client):
    resp = client.post("/api/auth/login", json=[1])
    assert resp.status_code == 400, resp.get_json()
    make_user("json@test.local")
    token = login(client, "json@test.local")
    for path in ("/api/records/ai", "/api/ai-memory"):
        resp = client.post(path, json=[1], headers=auth(token))
        assert resp.status_code == 400, (path, resp.get_json())


def test_csv_export_neutralizes_formula_injection(client):
    make_user("csv@test.local")
    token = login(client, "csv@test.local")
    _add_record(client, token, note="=1+1")
    csv_text = client.get("/api/export", headers=auth(token)).get_data(as_text=True)
    assert "'=1+1" in csv_text


def test_invest_invalid_limit_is_not_500(client, monkeypatch):
    make_user("invest@test.local")
    token = login(client, "invest@test.local")
    monkeypatch.setattr(
        invest_eastmoney, "search_with_fallback_info",
        lambda keyword, limit: ([], True, "mock offline"),
    )
    resp = client.get("/api/invest/search?keyword=x&limit=inf", headers=auth(token))
    assert resp.status_code != 500, resp.get_data(as_text=True)[:200]
    resp = client.get("/api/invest/kline?code=600519&limit=inf", headers=auth(token))
    assert resp.status_code != 500, resp.get_data(as_text=True)[:200]


def test_update_debt_rejects_foreign_contact(client):
    make_user("debt_a@test.local")
    make_user("debt_b@test.local")
    a_token = login(client, "debt_a@test.local")
    b_token = login(client, "debt_b@test.local")
    a_contact = client.post("/api/contacts", json={"name": "A的联系人"},
                            headers=auth(a_token)).get_json()
    b_contact = client.post("/api/contacts", json={"name": "B的联系人"},
                            headers=auth(b_token)).get_json()
    created = client.post(
        "/api/debts",
        json={"contact_id": b_contact["id"], "amount": 50, "type": "lend",
              "account": "现金"},
        headers=auth(b_token),
    )
    assert created.status_code == 201, created.get_json()
    debt_id = created.get_json()["id"]
    resp = client.put(
        "/api/debts/%d" % debt_id,
        json={"contact_id": a_contact["id"]}, headers=auth(b_token),
    )
    assert resp.status_code in (400, 404), resp.get_json()


def test_family_account_balance_unchanged_after_delete(client):
    make_user("family@test.local")
    token = login(client, "family@test.local")
    created = client.post(
        "/api/accounts",
        json={"name": "亲情卡", "account_kind": "family", "monthly_limit": 1000},
        headers=auth(token),
    )
    assert created.status_code == 201, created.get_json()
    rid = _add_record(client, token, amount=100, account="亲情卡")
    assert _account(client, token, "亲情卡")["balance"] == 0
    assert client.delete("/api/records/%d" % rid, headers=auth(token)).status_code == 200
    assert _account(client, token, "亲情卡")["balance"] == 0
