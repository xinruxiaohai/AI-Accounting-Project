"""Phase 2 增效功能蓝图与生活账务蓝图回归（v0.16.47 / v0.16.48 抽取后行为不变）。

覆盖：标签 / 预算 / 首页卡片 / 攒钱目标 / 净资产；订阅 / 日程 / 多币种偏好。
重点验证两件事：
  1. 抽取成蓝图后路由仍被正确注册、鉴权仍由 before_request + login_required 守住；
  2. 参数校验口径（inf/nan、日期格式、枚举、越权按不存在处理）未漂移。
"""

import datetime

from conftest import auth, login, make_user


def _current_period():
    return datetime.date.today().strftime("%Y-%m")


# ---------------------------------------------------------------------------
# Phase 2 蓝图（phase2_api）
# ---------------------------------------------------------------------------
def test_tags_crud_and_record_tagging(client):
    make_user("tags@test.local")
    token = login(client, "tags@test.local")

    created = client.post(
        "/api/tags", json={"name": "旅行", "color": "#ff8800"}, headers=auth(token)
    )
    assert created.status_code in (200, 201), created.get_json()
    tag = created.get_json().get("tag") or created.get_json()
    tag_id = tag["id"]

    listed = client.get("/api/tags", headers=auth(token)).get_json()
    assert any(t["name"] == "旅行" for t in listed["tags"])

    # 非法颜色 → 400
    assert client.post(
        "/api/tags", json={"name": "坏颜色", "color": "red"}, headers=auth(token)
    ).status_code == 400
    # 空名 → 400
    assert client.post("/api/tags", json={"name": "  "}, headers=auth(token)).status_code == 400

    renamed = client.put(
        "/api/tags/%d" % tag_id, json={"name": "出差"}, headers=auth(token)
    )
    assert renamed.status_code == 200, renamed.get_json()

    record = client.post(
        "/api/records",
        json={"amount": 12, "category": "交通", "note": "地铁", "account": "微信", "type": "expense"},
        headers=auth(token),
    ).get_json()
    tagged = client.post(
        "/api/records/%d/tags" % record["id"], json={"tag_ids": [tag_id]}, headers=auth(token)
    )
    assert tagged.status_code == 200, tagged.get_json()
    got = client.get("/api/records/%d/tags" % record["id"], headers=auth(token)).get_json()
    assert tag_id in [t["id"] for t in (got.get("tags") or [])]

    assert client.delete("/api/tags/%d" % tag_id, headers=auth(token)).status_code == 200


def test_budgets_upsert_status_and_delete(client):
    make_user("budget@test.local")
    token = login(client, "budget@test.local")
    period = _current_period()

    saved = client.post(
        "/api/budgets",
        json={"scope": "total", "period": period, "amount": 3000},
        headers=auth(token),
    )
    assert saved.status_code == 200, saved.get_json()
    budget = saved.get_json()["budget"]

    # 同月同 scope 幂等覆盖，不产生重复行
    again = client.post(
        "/api/budgets",
        json={"scope": "total", "period": period, "amount": 3500},
        headers=auth(token),
    )
    assert again.status_code == 200, again.get_json()
    listed = client.get("/api/budgets?period=" + period, headers=auth(token)).get_json()
    assert len([b for b in listed["budgets"] if b["scope"] == "total"]) == 1

    status = client.get("/api/budgets/status?period=" + period, headers=auth(token))
    assert status.status_code == 200, status.get_json()

    # 非法 scope / 金额 / 周期
    assert client.post(
        "/api/budgets", json={"scope": "week", "period": period, "amount": 10}, headers=auth(token)
    ).status_code == 400
    assert client.post(
        "/api/budgets", json={"scope": "total", "period": period, "amount": "1e400"}, headers=auth(token)
    ).status_code == 400
    assert client.post(
        "/api/budgets", json={"scope": "total", "period": "2026-13", "amount": 10}, headers=auth(token)
    ).status_code == 400
    assert client.get("/api/budgets?period=bad", headers=auth(token)).status_code == 400

    assert client.delete("/api/budgets/%d" % budget["id"], headers=auth(token)).status_code == 200
    assert client.delete("/api/budgets/%d" % budget["id"], headers=auth(token)).status_code == 404


def test_home_cards_and_goal(client):
    make_user("cards@test.local")
    token = login(client, "cards@test.local")

    cards = client.get("/api/home-cards", headers=auth(token)).get_json()["cards"]
    assert isinstance(cards, list) and cards

    saved = client.post(
        "/api/home-cards",
        json={"cards": [{"id": "hero", "visible": True, "order": 0}, {"id": "recent", "visible": False, "order": 1}]},
        headers=auth(token),
    )
    assert saved.status_code == 200, saved.get_json()
    assert client.post("/api/home-cards", json={"cards": []}, headers=auth(token)).status_code == 400
    assert client.post(
        "/api/home-cards",
        json={"cards": [{"id": "a"}, {"id": "a"}]},
        headers=auth(token),
    ).status_code == 400

    assert client.get("/api/goals", headers=auth(token)).get_json()["goal"] is None
    put = client.put(
        "/api/goals",
        json={"type": "savings", "name": "旅行基金", "targetAmount": 5000},
        headers=auth(token),
    )
    assert put.status_code == 200, put.get_json()
    assert put.get_json()["goal"]["targetAmount"] == 5000
    assert client.put(
        "/api/goals", json={"type": "bad", "targetAmount": 10}, headers=auth(token)
    ).status_code == 400
    assert client.put(
        "/api/goals", json={"type": "savings", "targetAmount": 0}, headers=auth(token)
    ).status_code == 400
    assert client.delete("/api/goals", headers=auth(token)).status_code == 200
    assert client.get("/api/goals", headers=auth(token)).get_json()["goal"] is None


def test_net_worth_endpoint(client):
    make_user("nw@test.local")
    token = login(client, "nw@test.local")
    resp = client.get("/api/accounts/net-worth", headers=auth(token))
    assert resp.status_code == 200, resp.get_json()
    assert resp.get_json()["ok"] is True


# ---------------------------------------------------------------------------
# 生活账务蓝图（life_api）
# ---------------------------------------------------------------------------
def test_subscriptions_crud_and_validation(client):
    make_user("subs@test.local")
    token = login(client, "subs@test.local")

    base = {"name": "视频会员", "amount": 25, "next_charge_date": "2027-01-05", "billing_cycle": "monthly"}
    created = client.post("/api/subscriptions", json=base, headers=auth(token))
    assert created.status_code == 201, created.get_json()
    sub_id = created.get_json()["subscription"]["id"]

    listed = client.get("/api/subscriptions", headers=auth(token)).get_json()
    assert listed["count"] == 1

    updated = client.put(
        "/api/subscriptions/%d" % sub_id, json={"amount": 30}, headers=auth(token)
    )
    assert updated.status_code == 200, updated.get_json()
    assert abs(float(updated.get_json()["subscription"]["amount"]) - 30) < 0.01

    # 校验：inf / 非日期 / 非法枚举 / 非 JSON 对象
    for bad, keyword in [
        (dict(base, amount="1e400"), "有限数值"),
        (dict(base, amount=-1), "大于 0"),
        (dict(base, next_charge_date="2027/01/05"), "YYYY-MM-DD"),
        (dict(base, billing_cycle="weekly"), "billing_cycle"),
        ({k: v for k, v in base.items() if k != "name"}, "订阅名称"),
    ]:
        resp = client.post("/api/subscriptions", json=bad, headers=auth(token))
        assert resp.status_code == 400, (bad, resp.get_json())
        assert keyword in resp.get_json()["error"], resp.get_json()
    assert client.post("/api/subscriptions", json=[], headers=auth(token)).status_code == 400

    assert client.post("/api/subscriptions/check-due", json={}, headers=auth(token)).status_code == 200
    assert client.delete("/api/subscriptions/%d" % sub_id, headers=auth(token)).status_code == 200
    assert client.delete("/api/subscriptions/%d" % sub_id, headers=auth(token)).status_code == 404


def test_schedules_crud_and_validation(client):
    make_user("sched@test.local")
    token = login(client, "sched@test.local")

    created = client.post(
        "/api/schedules",
        json={"title": "体检", "date": "2026-12-25", "time": "09:30", "calendar_type": "solar"},
        headers=auth(token),
    )
    assert created.status_code == 201, created.get_json()
    sched_id = created.get_json()["schedule"]["id"]

    listed = client.get("/api/schedules", headers=auth(token)).get_json()
    assert any(s["id"] == sched_id for s in listed["schedules"])
    assert client.get("/api/schedules/today", headers=auth(token)).status_code == 200

    updated = client.put(
        "/api/schedules/%d" % sched_id, json={"title": "年度体检"}, headers=auth(token)
    )
    assert updated.status_code == 200, updated.get_json()
    assert updated.get_json()["schedule"]["title"] == "年度体检"

    for bad, keyword in [
        ({"title": "x", "date": "2026-13-99"}, "YYYY-MM-DD"),
        ({"title": "x", "date": "2026-12-25", "time": "25:00"}, "HH:MM"),
        ({"title": "x", "date": "2026-12-25", "calendar_type": "mars"}, "calendar_type"),
        ({"title": "", "date": "2026-12-25"}, "日程标题"),
    ]:
        resp = client.post("/api/schedules", json=bad, headers=auth(token))
        assert resp.status_code == 400, (bad, resp.get_json())
        assert keyword in resp.get_json()["error"], resp.get_json()

    assert client.delete("/api/schedules/%d" % sched_id, headers=auth(token)).status_code == 200
    assert client.delete("/api/schedules/%d" % sched_id, headers=auth(token)).status_code == 404
    assert client.put("/api/schedules/999999", json={"title": "x"}, headers=auth(token)).status_code == 404


def test_currency_pref_endpoints(client):
    make_user("cur@test.local")
    token = login(client, "cur@test.local")
    currencies = client.get("/api/currencies", headers=auth(token))
    assert currencies.status_code == 200
    pref = client.get("/api/currency-pref", headers=auth(token))
    assert pref.status_code == 200


# ---------------------------------------------------------------------------
# 权限边界：两个新蓝图的路由未登录一律 401
# ---------------------------------------------------------------------------
def test_life_and_phase2_routes_require_auth(client):
    for method, path in [
        ("get", "/api/tags"),
        ("get", "/api/budgets"),
        ("get", "/api/home-cards"),
        ("get", "/api/goals"),
        ("get", "/api/accounts/net-worth"),
        ("get", "/api/subscriptions"),
        ("get", "/api/schedules"),
        ("get", "/api/currencies"),
    ]:
        resp = getattr(client, method)(path)
        assert resp.status_code == 401, (method, path, resp.status_code)
