"""预算 / 搜索 / 图表趋势核心点测试。"""

from conftest import auth, login, make_user


def test_budget_upsert_and_list(client):
    """预算同一 (scope, period) 幂等覆盖，列表可读回。"""
    make_user("budget@test.local")
    token = login(client, "budget@test.local")
    created = client.post(
        "/api/budgets",
        json={"scope": "total", "period": "2026-12", "amount": 1000},
        headers=auth(token),
    )
    assert created.status_code == 200, created.get_json()
    assert created.get_json()["budget"]["amount"] == 1000

    updated = client.post(
        "/api/budgets",
        json={"scope": "total", "period": "2026-12", "amount": 1200},
        headers=auth(token),
    )
    assert updated.status_code == 200
    listed = client.get("/api/budgets?period=2026-12", headers=auth(token)).get_json()
    assert listed["period"] == "2026-12"
    assert len(listed["budgets"]) == 1
    assert listed["budgets"][0]["amount"] == 1200


def test_budget_invalid_scope(client):
    make_user("budget2@test.local")
    token = login(client, "budget2@test.local")
    resp = client.post(
        "/api/budgets", json={"scope": "weird", "amount": 100}, headers=auth(token)
    )
    assert resp.status_code == 400


def test_search_and_recent_7_days(client):
    """搜索按备注命中；近 7 天图表返回数据结构。"""
    make_user("search@test.local")
    token = login(client, "search@test.local")
    client.post(
        "/api/records",
        json={"amount": 9.9, "category": "咖啡饮品", "note": "拿铁搜索关键词", "account": "现金"},
        headers=auth(token),
    )
    found = client.get("/api/search?q=拿铁搜索关键词", headers=auth(token)).get_json()
    assert found["total"] == 1
    assert found["items"][0]["note"] == "拿铁搜索关键词"

    trend = client.get("/api/records/recent_7_days", headers=auth(token))
    assert trend.status_code == 200
    assert isinstance(trend.get_json(), (list, dict))
