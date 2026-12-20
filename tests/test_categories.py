"""分类隔离 / 停用 / 合并测试（按 id 断言，不按名字）。"""

from conftest import auth, login, make_user


def _tree(client, token, include_disabled=False):
    url = "/api/categories"
    if include_disabled:
        url += "?include_disabled=1"
    return client.get(url, headers=auth(token)).get_json()


def test_category_tree_isolated_by_user(client):
    """A、B 各自创建同名分类，id 必须不同，且互不出现在对方树里。"""
    make_user("cat_a@test.local")
    make_user("cat_b@test.local")
    token_a = login(client, "cat_a@test.local")
    token_b = login(client, "cat_b@test.local")

    resp_a = client.post(
        "/api/categories", json={"name": "专属分类"}, headers=auth(token_a)
    )
    resp_b = client.post(
        "/api/categories", json={"name": "专属分类"}, headers=auth(token_b)
    )
    assert resp_a.status_code == 201
    assert resp_b.status_code == 201
    id_a = resp_a.get_json()["id"]
    id_b = resp_b.get_json()["id"]
    # 按 id 断言隔离：同名不同用户，id 必然不同
    assert id_a != id_b

    def ids_in(tree):
        result = set()
        for node in tree["categories"]:
            result.add(node["id"])
            for child in node.get("children", []):
                result.add(child["id"])
        return result

    assert id_a in ids_in(_tree(client, token_a))
    assert id_b not in ids_in(_tree(client, token_a))
    assert id_b in ids_in(_tree(client, token_b))
    assert id_a not in ids_in(_tree(client, token_b))


def test_disable_category_hides_from_default_tree(client):
    """停用分类仍在 include_disabled=1 里，但默认树看不到。"""
    make_user("disable@test.local")
    token = login(client, "disable@test.local")
    created = client.post(
        "/api/categories", json={"name": "待停用"}, headers=auth(token)
    ).get_json()
    cid = created["id"]

    default_ids = set()
    for node in _tree(client, token)["categories"]:
        default_ids.add(node["id"])
        default_ids.update(c["id"] for c in node.get("children", []))
    assert cid in default_ids

    disabled = client.patch(
        "/api/categories/%d/disabled" % cid,
        json={"disabled": True},
        headers=auth(token),
    )
    assert disabled.status_code == 200
    assert disabled.get_json().get("disabled") is True

    default_ids = set()
    for node in _tree(client, token)["categories"]:
        default_ids.add(node["id"])
        default_ids.update(c["id"] for c in node.get("children", []))
    assert cid not in default_ids

    all_ids = set()
    for node in _tree(client, token, include_disabled=True)["categories"]:
        all_ids.add(node["id"])
        all_ids.update(c["id"] for c in node.get("children", []))
    assert cid in all_ids


def test_merge_category_moves_records_without_touching_balance(client):
    """合并分类：账目 category_id 改到目标，源停用，金额与余额不变。"""
    make_user("merge@test.local")
    token = login(client, "merge@test.local")
    src = client.post(
        "/api/categories", json={"name": "源分类"}, headers=auth(token)
    ).get_json()["id"]
    dst = client.post(
        "/api/categories", json={"name": "目标分类"}, headers=auth(token)
    ).get_json()["id"]

    # 记一笔用源分类的账
    rec = client.post(
        "/api/records",
        json={"amount": 42, "category_id": src, "category": "源分类", "account": "现金", "type": "expense"},
        headers=auth(token),
    ).get_json()
    rid = rec["id"]

    from conftest import db
    user_id = client.get("/api/auth/me", headers=auth(token)).get_json()["user"]["id"]
    conn = db.get_conn()
    try:
        bal_before = conn.execute(
            "SELECT balance FROM accounts WHERE name = '现金' AND user_id = ?", (user_id,)
        ).fetchone()["balance"]
    finally:
        conn.close()

    result = client.post(
        "/api/categories/%d/merge" % src,
        json={"target_id": dst},
        headers=auth(token),
    )
    assert result.status_code == 200, result.get_json()

    records = client.get("/api/records", headers=auth(token)).get_json()["records"]
    moved = next(r for r in records if r["id"] == rid)
    assert moved["category_id"] == dst
    assert moved["amount"] == 42

    conn = db.get_conn()
    try:
        bal_after = conn.execute(
            "SELECT balance FROM accounts WHERE name = '现金' AND user_id = ?", (user_id,)
        ).fetchone()["balance"]
    finally:
        conn.close()
    assert bal_after == bal_before  # 改分类不动钱
