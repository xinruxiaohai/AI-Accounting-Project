"""投资/行情 + 分类/账户/回收站 回归测试（对应 invest_api / ledger_api 抽取）。

只验证 HTTP 契约：状态码、关键字段、校验口径、用户隔离与权限边界。
所有外部行情调用（invest_eastmoney）一律 monkeypatch，绝不触网；
所有数据都落在 conftest 指向的临时空库上，不碰生产 records.db。
"""

import invest_eastmoney
from conftest import auth, login, make_user


# ---------------------------------------------------------------------------
# 小工具
# ---------------------------------------------------------------------------
def _create_invest_account(client, token, name="天天基金", balance=1000):
    resp = client.post(
        "/api/accounts",
        json={
            "name": name,
            "group_name": "投资账户",
            "balance": balance,
            "type": "investment",
        },
        headers=auth(token),
    )
    assert resp.status_code == 201, resp.get_json()
    return resp.get_json()


def _account_balance(client, token, name):
    body = client.get("/api/accounts", headers=auth(token)).get_json()
    for item in body["accounts"]:
        if item["name"] == name:
            return item["balance"]
    raise AssertionError("account not found: %s" % name)


def _tree_ids(body):
    ids = set()
    for node in body["categories"]:
        ids.add(node["id"])
        ids.update(child["id"] for child in node.get("children", []))
    return ids


# ---------------------------------------------------------------------------
# 投资 / 行情（invest_api）
# ---------------------------------------------------------------------------
def test_invest_routes_require_auth(client):
    """投资簇全部路由未登录一律 401。"""
    cases = [
        ("get", "/api/invest/search?keyword=600519", None),
        ("get", "/api/invest/board?account=x", None),
        ("get", "/api/invest/overview", None),
        ("get", "/api/invest/kline?code=600519", None),
        ("get", "/api/invest/quote?code=600519", None),
        ("post", "/api/invest/quotes/sync", {"account": "x"}),
        ("get", "/api/invest/platforms?account=x", None),
        ("post", "/api/invest/platforms", {"account": "x", "name": "y"}),
        ("put", "/api/invest/platforms/1", {"name": "y"}),
        ("delete", "/api/invest/platforms/1", None),
        ("post", "/api/invest/holdings", {"account": "x", "name": "y"}),
        ("put", "/api/invest/holdings/1", {"name": "y"}),
        ("delete", "/api/invest/holdings/1", None),
        ("post", "/api/invest/dca-plans", {"holding_id": 1, "amount": 1}),
        ("put", "/api/invest/dca-plans/1", {"amount": 1}),
        ("delete", "/api/invest/dca-plans/1", None),
    ]
    for method, path, body in cases:
        if body is None:
            resp = getattr(client, method)(path)
        else:
            resp = getattr(client, method)(path, json=body)
        assert resp.status_code == 401, (method, path, resp.status_code, resp.get_json())


def test_invest_search_mocked_and_validated(client, monkeypatch):
    """搜索接口：外部调用被 mock，字段映射 / 降级提示 / 入参校验稳定。"""
    make_user("invest_search@test.local")
    token = login(client, "invest_search@test.local")

    calls = []

    def fake_search(keyword, limit=10):
        calls.append((keyword, limit))
        return (
            [
                {
                    "ticker": "600519",
                    "name": "贵州茅台",
                    "asset_type": "stock",
                    "price": 1500.0,
                    "source": "eastmoney",
                }
            ],
            False,
            None,
        )

    monkeypatch.setattr(invest_eastmoney, "search_with_fallback_info", fake_search)

    resp = client.get("/api/invest/search?keyword= 600519 &limit=999", headers=auth(token))
    assert resp.status_code == 200, resp.get_json()
    body = resp.get_json()
    assert body["total"] == 1
    assert body["fallback"] is False
    assert "notice" not in body
    item = body["items"][0]
    assert item["code"] == "600519"
    assert item["ticker"] == "600519"
    assert item["category"] == "股票"
    assert item["type"] == "stock"
    # 关键字去空白；limit 超上限回落到 10
    assert calls == [("600519", 10)]

    # 东财不可用 → 降级本地 Mock，必须带 fallback=True 与 notice
    def fake_fallback(keyword, limit=10):
        return (
            [
                {
                    "ticker": "005827",
                    "name": "易方达蓝筹精选混合",
                    "asset_type": "fund",
                    "price": 2.135,
                    "source": "mock",
                }
            ],
            True,
            "timeout",
        )

    monkeypatch.setattr(invest_eastmoney, "search_with_fallback_info", fake_fallback)
    degraded = client.get("/api/invest/search?keyword=易方达", headers=auth(token))
    assert degraded.status_code == 200
    body = degraded.get_json()
    assert body["fallback"] is True
    assert body["items"][0]["category"] == "基金"
    assert "notice" in body and body["notice"]

    # 入参校验
    assert client.get("/api/invest/search", headers=auth(token)).status_code == 400
    assert client.get("/api/invest/search?keyword=   ", headers=auth(token)).status_code == 400
    assert client.get(
        "/api/invest/search?keyword=" + "a" * 51, headers=auth(token)
    ).status_code == 400


def test_invest_kline_cache_and_degrade_mocked(client, monkeypatch):
    """K 线：正常结果命中缓存；上游异常降级 mock 且不缓存；非法入参 400。"""
    make_user("invest_kline@test.local")
    token = login(client, "invest_kline@test.local")

    calls = []

    def fake_kline(code, period="day", limit=None):
        calls.append((code, period, limit))
        return {
            "code": code,
            "period": period,
            "name": "测试标的",
            "source": "eastmoney",
            "points": [
                {"date": "2026-12-01", "open": 1.0, "close": 2.0, "low": 0.5, "high": 2.5, "volume": 100}
            ],
        }

    monkeypatch.setattr(invest_eastmoney, "fetch_kline", fake_kline)

    first = client.get(
        "/api/invest/kline?code=KLTEST01&period=week&limit=30", headers=auth(token)
    )
    assert first.status_code == 200, first.get_json()
    body = first.get_json()
    assert body["source"] == "eastmoney"
    assert body["degraded"] is False
    assert body["cached"] is False
    assert body["count"] == 1
    assert body["points"][0]["close"] == 2.0
    assert body["code"] == "KLTEST01"
    assert body["period"] == "week"

    # 第二次同 (code, period, limit) 命中进程内缓存，不再打上游
    second = client.get(
        "/api/invest/kline?code=kltest01&period=week&limit=30", headers=auth(token)
    )
    assert second.status_code == 200
    assert second.get_json()["cached"] is True
    assert len(calls) == 1

    # 上游异常 → 200 + mock 降级，不 500、不写坏缓存
    degrade_calls = []

    def broken_kline(code, period="day", limit=None):
        degrade_calls.append(code)
        raise RuntimeError("network down")

    monkeypatch.setattr(invest_eastmoney, "fetch_kline", broken_kline)
    down1 = client.get("/api/invest/kline?code=KLDOWN01", headers=auth(token))
    assert down1.status_code == 200, down1.get_json()
    body = down1.get_json()
    assert body["degraded"] is True
    assert body["source"] == "mock"
    assert body["cached"] is False
    assert body["count"] > 0
    assert body["points"]
    assert "notice" in body and body["notice"]
    down2 = client.get("/api/invest/kline?code=KLDOWN01", headers=auth(token))
    assert down2.status_code == 200
    assert down2.get_json()["degraded"] is True
    assert len(degrade_calls) == 2  # 降级结果不缓存

    # 非法入参
    for query in (
        "",
        "?code=",
        "?code=" + "A" * 21,
        "?code=600519&period=year",
        "?code=600519&limit=abc",
        "?code=600519&limit=0",
        "?code=600519&limit=-5",
    ):
        resp = client.get("/api/invest/kline" + query, headers=auth(token))
        assert resp.status_code == 400, (query, resp.status_code, resp.get_json())


def test_invest_quote_mocked_and_sync(client, monkeypatch):
    """批量报价：mock 外部调用（成功/异常/空结果）；同步只写 current_price。"""
    make_user("invest_quote@test.local")
    token = login(client, "invest_quote@test.local")

    def fake_quotes(codes):
        return [
            {"code": code, "name": "测试报价", "price": 12.34, "source": "eastmoney"}
            for code in codes
        ]

    monkeypatch.setattr(invest_eastmoney, "fetch_quote_batch", fake_quotes)

    # 去重 + 分隔符解析
    resp = client.get("/api/invest/quote?code=QT0001,QT0001;QT0002", headers=auth(token))
    assert resp.status_code == 200, resp.get_json()
    body = resp.get_json()
    assert body["requested"] == 2
    assert body["total"] == 2
    assert body["degraded"] is False
    assert [it["code"] for it in body["items"]] == ["QT0001", "QT0002"]

    # 非法入参：空 / 超过 20 个
    assert client.get("/api/invest/quote", headers=auth(token)).status_code == 400
    too_many = ",".join("Q%03d" % i for i in range(21))
    assert client.get(
        "/api/invest/quote?code=" + too_many, headers=auth(token)
    ).status_code == 400

    # 上游抛异常 → 降级本地参考价（用内置 mock 字典里的标的）
    def broken_quotes(codes):
        raise RuntimeError("upstream down")

    monkeypatch.setattr(invest_eastmoney, "fetch_quote_batch", broken_quotes)
    degraded = client.get("/api/invest/quote?code=005827", headers=auth(token))
    assert degraded.status_code == 200, degraded.get_json()
    body = degraded.get_json()
    assert body["degraded"] is True
    assert "notice" in body
    assert body["items"][0]["code"] == "005827"
    assert body["items"][0]["source"] == "mock"

    # 上游返回空 → 同样降级并带提示（换一个未命中报价缓存的标的）
    monkeypatch.setattr(invest_eastmoney, "fetch_quote_batch", lambda codes: [])
    empty = client.get("/api/invest/quote?code=161725", headers=auth(token))
    assert empty.status_code == 200
    assert empty.get_json()["degraded"] is True
    assert "未返回报价" in empty.get_json()["notice"]

    # ---- 行情同步：只改 current_price，份额/成本/余额不动 ----
    _create_invest_account(client, token, "天天基金", 1000)
    bought = client.post(
        "/api/invest/holdings",
        json={
            "account": "天天基金",
            "name": "易方达消费行业",
            "ticker": "110022",
            "asset_type": "fund",
            "shares": 100,
            "cost_price": 2.0,
        },
        headers=auth(token),
    )
    assert bought.status_code == 201, bought.get_json()
    assert bought.get_json()["balance"] == 800
    hid = bought.get_json()["holding"]["id"]

    def sync_quotes(codes):
        return [{"code": c, "name": "易方达消费行业", "price": 2.5, "source": "eastmoney"} for c in codes]

    monkeypatch.setattr(invest_eastmoney, "fetch_quote_batch", sync_quotes)
    synced = client.post(
        "/api/invest/quotes/sync", json={"account": "天天基金"}, headers=auth(token)
    )
    assert synced.status_code == 200, synced.get_json()
    body = synced.get_json()
    assert body["account"] == "天天基金"
    assert body["updated"] == 1
    assert body["degraded"] is False
    assert body["missing"] == 0

    board = client.get("/api/invest/board?account=天天基金", headers=auth(token))
    assert board.status_code == 200, board.get_json()
    board_body = board.get_json()
    holding = board_body["platforms"][0]["holdings"][0]
    assert holding["id"] == hid
    assert holding["current_price"] == 2.5
    assert holding["price_source"] == "market"
    assert holding["shares"] == 100
    assert holding["cost_total"] == 200
    assert holding["market_value"] == 250
    assert board_body["total_market_value"] == 250
    assert board_body["total_cost"] == 200
    # 余额不受行情同步影响
    assert _account_balance(client, token, "天天基金") == 800

    overview = client.get("/api/invest/overview", headers=auth(token))
    assert overview.status_code == 200, overview.get_json()
    ov = overview.get_json()
    assert ov["market_available"] is True
    assert ov["total_market_value"] == 250
    assert ov["total_cost"] == 200
    assert ov["total_pl"] == 50
    assert len(ov["holdings"]) == 1
    flat = ov["holdings"][0]
    assert flat["account"] == "天天基金"
    assert flat["ticker"] == "110022"
    assert flat["price_source"] == "market"
    assert flat["market_value"] == 250
    assert ov["accounts"][0]["holdings_count"] == 1


def test_invest_platform_holding_dca_flow(client):
    """平台 / 持仓 / 定投计划 CRUD、加仓与清仓退款、平台删除保护。"""
    make_user("invest_flow@test.local")
    token = login(client, "invest_flow@test.local")
    _create_invest_account(client, token, "天天基金", 1000)

    # 新建投资账户自动补「默认」子平台
    platforms = client.get("/api/invest/platforms?account=天天基金", headers=auth(token))
    assert platforms.status_code == 200, platforms.get_json()
    body = platforms.get_json()
    assert body["count"] == 1
    assert body["platforms"][0]["name"] == "默认"
    assert body["account"] == "天天基金"

    # 平台校验
    assert client.get("/api/invest/platforms", headers=auth(token)).status_code == 400
    assert client.get(
        "/api/invest/platforms?account=不存在的账户", headers=auth(token)
    ).status_code == 404
    assert client.get("/api/invest/platforms?account=现金", headers=auth(token)).status_code == 400
    assert client.post(
        "/api/invest/platforms", json={"name": "无账户"}, headers=auth(token)
    ).status_code == 400
    assert client.post(
        "/api/invest/platforms", json={"account": "天天基金", "name": "  "}, headers=auth(token)
    ).status_code == 400
    assert client.post(
        "/api/invest/platforms", json={"account": "天天基金", "name": "x" * 21}, headers=auth(token)
    ).status_code == 400
    assert client.post(
        "/api/invest/platforms", json={"account": "现金", "name": "支付宝"}, headers=auth(token)
    ).status_code == 400
    assert client.post(
        "/api/invest/platforms", json={"account": "不存在账户", "name": "支付宝"}, headers=auth(token)
    ).status_code == 404

    created = client.post(
        "/api/invest/platforms", json={"account": "天天基金", "name": "支付宝"}, headers=auth(token)
    )
    assert created.status_code == 201, created.get_json()
    pid = created.get_json()["id"]
    assert created.get_json()["name"] == "支付宝"
    assert client.post(
        "/api/invest/platforms", json={"account": "天天基金", "name": "支付宝"}, headers=auth(token)
    ).status_code == 409

    # 平台改名
    renamed = client.put(
        "/api/invest/platforms/%d" % pid, json={"name": "蚂蚁财富"}, headers=auth(token)
    )
    assert renamed.status_code == 200, renamed.get_json()
    assert renamed.get_json()["name"] == "蚂蚁财富"
    assert client.put(
        "/api/invest/platforms/%d" % pid, json={"name": "默认"}, headers=auth(token)
    ).status_code == 409
    assert client.put(
        "/api/invest/platforms/%d" % pid, json={"name": ""}, headers=auth(token)
    ).status_code == 400
    assert client.put(
        "/api/invest/platforms/999999", json={"name": "无人"}, headers=auth(token)
    ).status_code == 404

    # 建仓校验
    assert client.post(
        "/api/invest/holdings", json={"name": "无账户", "amount": 10}, headers=auth(token)
    ).status_code == 400
    assert client.post(
        "/api/invest/holdings", json={"account": "天天基金", "amount": 10}, headers=auth(token)
    ).status_code == 400
    assert client.post(
        "/api/invest/holdings",
        json={"account": "不存在账户", "name": "基金", "amount": 10},
        headers=auth(token),
    ).status_code == 404
    assert client.post(
        "/api/invest/holdings",
        json={"account": "现金", "name": "基金", "amount": 10},
        headers=auth(token),
    ).status_code == 400
    assert client.post(
        "/api/invest/holdings",
        json={"account": "天天基金", "name": "基金", "shares": -5, "price": 1},
        headers=auth(token),
    ).status_code == 400
    assert client.post(
        "/api/invest/holdings",
        json={"account": "天天基金", "name": "基金", "shares": 0, "amount": 0},
        headers=auth(token),
    ).status_code == 400
    too_expensive = client.post(
        "/api/invest/holdings",
        json={"account": "天天基金", "name": "买不起", "amount": 999999},
        headers=auth(token),
    )
    assert too_expensive.status_code == 400
    assert "可用资金不足" in too_expensive.get_json()["error"]

    # 建仓：扣余额 50，写持仓，不写 records
    bought = client.post(
        "/api/invest/holdings",
        json={
            "account": "天天基金",
            "platform_id": pid,
            "name": "测试基金A",
            "ticker": "000001",
            "asset_type": "fund",
            "shares": 10,
            "cost_price": 5,
            "amount": 50,
        },
        headers=auth(token),
    )
    assert bought.status_code == 201, bought.get_json()
    payload = bought.get_json()
    hid = payload["holding"]["id"]
    assert payload["added"] is False
    assert payload["record"] is None
    assert payload["balance"] == 950
    assert payload["holding"]["platform_id"] == pid
    assert payload["holding"]["shares"] == 10
    assert payload["holding"]["cost_total"] == 50
    assert _account_balance(client, token, "天天基金") == 950
    assert client.get("/api/records", headers=auth(token)).get_json()["count"] == 0

    # 同平台同名再加仓：加权合并
    added = client.post(
        "/api/invest/holdings",
        json={
            "account": "天天基金",
            "platform_id": pid,
            "name": "测试基金A",
            "shares": 10,
            "cost_price": 6,
        },
        headers=auth(token),
    )
    assert added.status_code == 201, added.get_json()
    body = added.get_json()
    assert body["added"] is True
    assert body["holding"]["id"] == hid
    assert body["holding"]["shares"] == 20
    assert body["holding"]["cost_total"] == 110
    assert body["holding"]["cost_price"] == 5.5
    assert body["balance"] == 890

    # 改持仓元信息：份额/成本禁止修改
    for forbidden in (
        {"shares": 100},
        {"cost_price": 1},
        {"price": 1},
        {"cost_total": 1},
        {"amount": 1},
    ):
        resp = client.put(
            "/api/invest/holdings/%d" % hid, json=forbidden, headers=auth(token)
        )
        assert resp.status_code == 400, (forbidden, resp.get_json())
    assert client.put("/api/invest/holdings/%d" % hid, json={}, headers=auth(token)).status_code == 400
    assert client.put(
        "/api/invest/holdings/%d" % hid, json={"name": "  "}, headers=auth(token)
    ).status_code == 400
    assert client.put(
        "/api/invest/holdings/999999", json={"name": "无人"}, headers=auth(token)
    ).status_code == 404
    renamed_holding = client.put(
        "/api/invest/holdings/%d" % hid,
        json={"name": "测试基金B", "ticker": "000002"},
        headers=auth(token),
    )
    assert renamed_holding.status_code == 200, renamed_holding.get_json()
    assert renamed_holding.get_json()["name"] == "测试基金B"
    assert renamed_holding.get_json()["ticker"] == "000002"

    # 看板聚合
    board = client.get("/api/invest/board?account=天天基金", headers=auth(token))
    assert board.status_code == 200, board.get_json()
    bb = board.get_json()
    assert bb["account"]["name"] == "天天基金"
    assert bb["account"]["balance"] == 890
    assert bb["total_cost"] == 110
    assert bb["total_market_value"] == 110
    assert "day_pl" in bb
    platform_node = next(p for p in bb["platforms"] if p["id"] == pid)
    holding_node = platform_node["holdings"][0]
    assert holding_node["id"] == hid
    assert holding_node["dca_plans"] == []

    # 看板入参
    assert client.get("/api/invest/board", headers=auth(token)).status_code == 400
    assert client.get(
        "/api/invest/board?account=不存在账户", headers=auth(token)
    ).status_code == 404
    assert client.get("/api/invest/board?account=现金", headers=auth(token)).status_code == 400

    # ---- 定投计划 CRUD ----
    assert client.post(
        "/api/invest/dca-plans", json={"amount": 100}, headers=auth(token)
    ).status_code == 400
    assert client.post(
        "/api/invest/dca-plans", json={"holding_id": "abc", "amount": 100}, headers=auth(token)
    ).status_code == 400
    assert client.post(
        "/api/invest/dca-plans", json={"holding_id": hid}, headers=auth(token)
    ).status_code == 400
    assert client.post(
        "/api/invest/dca-plans", json={"holding_id": hid, "amount": 0}, headers=auth(token)
    ).status_code == 400
    assert client.post(
        "/api/invest/dca-plans", json={"holding_id": 999999, "amount": 100}, headers=auth(token)
    ).status_code == 404

    dca = client.post(
        "/api/invest/dca-plans",
        json={
            "holding_id": hid,
            "amount": 100,
            "frequency": "monthly",
            "next_date": "2026-12-01",
        },
        headers=auth(token),
    )
    assert dca.status_code == 201, dca.get_json()
    did = dca.get_json()["id"]
    assert dca.get_json()["amount"] == 100
    assert dca.get_json()["holding_id"] == hid

    # 看板带出定投计划
    board2 = client.get("/api/invest/board?account=天天基金", headers=auth(token)).get_json()
    platform_node = next(p for p in board2["platforms"] if p["id"] == pid)
    plans = platform_node["holdings"][0]["dca_plans"]
    assert len(plans) == 1 and plans[0]["id"] == did

    updated_dca = client.put(
        "/api/invest/dca-plans/%d" % did,
        json={"amount": 200, "status": "paused"},
        headers=auth(token),
    )
    assert updated_dca.status_code == 200, updated_dca.get_json()
    assert updated_dca.get_json()["amount"] == 200
    assert updated_dca.get_json()["status"] == "paused"
    assert client.put(
        "/api/invest/dca-plans/%d" % did, json={"amount": -5}, headers=auth(token)
    ).status_code == 400
    assert client.put(
        "/api/invest/dca-plans/999999", json={"amount": 5}, headers=auth(token)
    ).status_code == 404
    assert client.delete("/api/invest/dca-plans/%d" % did, headers=auth(token)).status_code == 200
    assert client.delete("/api/invest/dca-plans/%d" % did, headers=auth(token)).status_code == 404

    # 平台下还有持仓 → 拒绝删除
    blocked = client.delete("/api/invest/platforms/%d" % pid, headers=auth(token))
    assert blocked.status_code == 409
    assert "还有" in blocked.get_json()["error"]
    assert client.delete("/api/invest/platforms/999999", headers=auth(token)).status_code == 404

    # 清仓退款：余额回到 1000
    liquidated = client.delete("/api/invest/holdings/%d" % hid, headers=auth(token))
    assert liquidated.status_code == 200, liquidated.get_json()
    lb = liquidated.get_json()
    assert lb["deleted"] == hid
    assert lb["refunded"] == 110
    assert lb["balance"] == 1000
    assert _account_balance(client, token, "天天基金") == 1000
    assert client.delete("/api/invest/holdings/%d" % hid, headers=auth(token)).status_code == 404

    # 清仓后平台可删
    assert client.delete("/api/invest/platforms/%d" % pid, headers=auth(token)).status_code == 200
    assert client.delete("/api/invest/platforms/%d" % pid, headers=auth(token)).status_code == 404

    # 总览：持仓清空后归零
    ov = client.get("/api/invest/overview", headers=auth(token)).get_json()
    assert ov["total_market_value"] == 0
    assert ov["total_cost"] == 0
    assert ov["holdings"] == []
    assert ov["market_available"] is False
    assert ov["accounts"][0]["name"] == "天天基金"
    assert ov["accounts"][0]["holdings_count"] == 0


def test_invest_isolation_and_sync_validation(client):
    """跨用户投资数据按不存在处理（404）；总览空态与同步入参校验。"""
    make_user("invest_a@test.local")
    make_user("invest_b@test.local")
    token_a = login(client, "invest_a@test.local")
    token_b = login(client, "invest_b@test.local")

    # B 无投资账户：总览返回全 0 + 空数组（不是 404 / 500）
    empty = client.get("/api/invest/overview", headers=auth(token_b))
    assert empty.status_code == 200
    eb = empty.get_json()
    assert eb["total_market_value"] == 0
    assert eb["total_cost"] == 0
    assert eb["total_pl"] == 0
    assert eb["day_pl"] == 0
    assert eb["market_available"] is False
    assert eb["accounts"] == []
    assert eb["holdings"] == []

    # A 建投资账户 + 平台 + 持仓 + 定投
    _create_invest_account(client, token_a, "A投资", 500)
    platform = client.post(
        "/api/invest/platforms", json={"account": "A投资", "name": "A平台"}, headers=auth(token_a)
    )
    assert platform.status_code == 201, platform.get_json()
    pid = platform.get_json()["id"]
    bought = client.post(
        "/api/invest/holdings",
        json={
            "account": "A投资",
            "platform_id": pid,
            "name": "隔离基金",
            "ticker": "000001",
            "shares": 100,
            "cost_price": 1,
        },
        headers=auth(token_a),
    )
    assert bought.status_code == 201, bought.get_json()
    hid = bought.get_json()["holding"]["id"]
    dca = client.post(
        "/api/invest/dca-plans",
        json={"holding_id": hid, "amount": 50, "next_date": "2026-12-10"},
        headers=auth(token_a),
    )
    assert dca.status_code == 201, dca.get_json()
    did = dca.get_json()["id"]

    # B 对 A 的所有资源：一律 404，不泄露存在性
    assert client.get("/api/invest/board?account=A投资", headers=auth(token_b)).status_code == 404
    assert client.get(
        "/api/invest/platforms?account=A投资", headers=auth(token_b)
    ).status_code == 404
    assert client.post(
        "/api/invest/platforms", json={"account": "A投资", "name": "越权平台"}, headers=auth(token_b)
    ).status_code == 404
    assert client.put(
        "/api/invest/platforms/%d" % pid, json={"name": "越权改名"}, headers=auth(token_b)
    ).status_code == 404
    assert client.delete("/api/invest/platforms/%d" % pid, headers=auth(token_b)).status_code == 404
    assert client.post(
        "/api/invest/holdings",
        json={"account": "A投资", "name": "越权持仓", "amount": 10},
        headers=auth(token_b),
    ).status_code == 404
    assert client.put(
        "/api/invest/holdings/%d" % hid, json={"name": "越权改名"}, headers=auth(token_b)
    ).status_code == 404
    assert client.delete("/api/invest/holdings/%d" % hid, headers=auth(token_b)).status_code == 404
    assert client.put(
        "/api/invest/dca-plans/%d" % did, json={"amount": 1}, headers=auth(token_b)
    ).status_code == 404
    assert client.delete("/api/invest/dca-plans/%d" % did, headers=auth(token_b)).status_code == 404

    # B 总览仍然为空，A 的数据原样保留
    assert client.get("/api/invest/overview", headers=auth(token_b)).get_json()["holdings"] == []
    board_a = client.get("/api/invest/board?account=A投资", headers=auth(token_a))
    assert board_a.status_code == 200
    a_platform = next(p for p in board_a.get_json()["platforms"] if p["id"] == pid)
    assert a_platform["holdings"][0]["name"] == "隔离基金"
    assert _account_balance(client, token_a, "A投资") == 400

    # ---- 行情同步入参校验（不触网：tickers 为空或在校验阶段就返回）----
    assert client.post(
        "/api/invest/quotes/sync", json=[], headers=auth(token_a)
    ).status_code == 400
    assert client.post(
        "/api/invest/quotes/sync", json={}, headers=auth(token_a)
    ).status_code == 400
    assert client.post(
        "/api/invest/quotes/sync", json={"account": "不存在账户"}, headers=auth(token_a)
    ).status_code == 404
    assert client.post(
        "/api/invest/quotes/sync", json={"account": "现金"}, headers=auth(token_a)
    ).status_code == 400

    # 空持仓投资账户：不请求行情，直接返回 updated=0 + 提示
    _create_invest_account(client, token_a, "空投资", 10)
    empty_sync = client.post(
        "/api/invest/quotes/sync", json={"account": "空投资"}, headers=auth(token_a)
    )
    assert empty_sync.status_code == 200, empty_sync.get_json()
    sb = empty_sync.get_json()
    assert sb["updated"] == 0
    assert sb["degraded"] is False
    assert sb["notice"]


# ---------------------------------------------------------------------------
# 分类 / 账户 / 回收站（ledger_api）
# ---------------------------------------------------------------------------
def test_category_crud_validation_and_disable_restore(client):
    """分类 CRUD、重名冲突、层级限制、停用/恢复联动与幂等模板补齐。"""
    make_user("catflow@test.local")
    token = login(client, "catflow@test.local")

    # 非法新建
    for body in (
        [],
        {},
        {"name": ""},
        {"name": "   "},
        {"name": 123},
        {"name": "x", "parent_id": "1"},
        {"name": "x", "parent_id": True},
        {"name": "x", "type": "bad"},
        {"name": "x", "parent_id": 999999},
    ):
        resp = client.post("/api/categories", json=body, headers=auth(token))
        assert resp.status_code == 400, (body, resp.status_code, resp.get_json())

    parent = client.post(
        "/api/categories", json={"name": "饮品", "type": "expense"}, headers=auth(token)
    )
    assert parent.status_code == 201, parent.get_json()
    pid = parent.get_json()["id"]
    assert parent.get_json()["type"] == "expense"
    assert client.post(
        "/api/categories", json={"name": "饮品"}, headers=auth(token)
    ).status_code == 409

    child = client.post(
        "/api/categories", json={"name": "咖啡", "parent_id": pid}, headers=auth(token)
    )
    assert child.status_code == 201, child.get_json()
    cid = child.get_json()["id"]
    assert client.post(
        "/api/categories", json={"name": "咖啡", "parent_id": pid}, headers=auth(token)
    ).status_code == 409
    # 最多两级
    assert client.post(
        "/api/categories", json={"name": "拿铁", "parent_id": cid}, headers=auth(token)
    ).status_code == 400

    income = client.post(
        "/api/categories", json={"name": "副业收入", "type": "income"}, headers=auth(token)
    )
    assert income.status_code == 201
    assert income.get_json()["type"] == "income"

    # 树结构：父级带 children
    tree = client.get("/api/categories", headers=auth(token)).get_json()
    node = next(n for n in tree["categories"] if n["id"] == pid)
    assert [c["id"] for c in node["children"]] == [cid]
    assert pid in _tree_ids(tree) and cid in _tree_ids(tree)

    # 重命名
    renamed = client.put(
        "/api/categories/%d" % cid, json={"name": "咖啡奶茶"}, headers=auth(token)
    )
    assert renamed.status_code == 200, renamed.get_json()
    assert renamed.get_json()["name"] == "咖啡奶茶"
    second_child = client.post(
        "/api/categories", json={"name": "茶饮", "parent_id": pid}, headers=auth(token)
    ).get_json()
    assert client.put(
        "/api/categories/%d" % cid, json={"name": "茶饮"}, headers=auth(token)
    ).status_code == 409
    assert client.put(
        "/api/categories/%d" % cid, json={"name": "  "}, headers=auth(token)
    ).status_code == 400
    assert client.put(
        "/api/categories/%d" % cid, json=[], headers=auth(token)
    ).status_code == 400
    assert client.put(
        "/api/categories/999999", json={"name": "无人"}, headers=auth(token)
    ).status_code == 404

    # 删除保护
    assert client.delete("/api/categories/%d" % pid, headers=auth(token)).status_code == 409
    assert client.delete("/api/categories/999999", headers=auth(token)).status_code == 404
    assert client.delete(
        "/api/categories/%d" % second_child["id"], headers=auth(token)
    ).status_code == 200
    assert client.delete(
        "/api/categories/%d" % second_child["id"], headers=auth(token)
    ).status_code == 404

    # 停用 / 恢复
    assert client.patch(
        "/api/categories/%d/disabled" % cid, json={"disabled": "false"}, headers=auth(token)
    ).status_code == 400
    assert client.patch(
        "/api/categories/%d/disabled" % cid, json={}, headers=auth(token)
    ).status_code == 400
    assert client.patch(
        "/api/categories/999999/disabled", json={"disabled": True}, headers=auth(token)
    ).status_code == 404

    disabled = client.patch(
        "/api/categories/%d/disabled" % pid, json={"disabled": True}, headers=auth(token)
    )
    assert disabled.status_code == 200, disabled.get_json()
    assert disabled.get_json()["disabled"] is True
    assert disabled.get_json()["category"]["is_disabled"] == 1

    # 默认树看不到父与子；include_disabled 全量可见且都标记停用
    assert pid not in _tree_ids(client.get("/api/categories", headers=auth(token)).get_json())
    assert cid not in _tree_ids(client.get("/api/categories", headers=auth(token)).get_json())
    all_body = client.get(
        "/api/categories?include_disabled=1", headers=auth(token)
    ).get_json()
    all_ids = _tree_ids(all_body)
    assert pid in all_ids and cid in all_ids
    p_node = next(n for n in all_body["categories"] if n["id"] == pid)
    assert p_node["is_disabled"] == 1
    assert p_node["children"][0]["is_disabled"] == 1

    # 父级仍停用时不能单独恢复子级
    restore_child = client.patch(
        "/api/categories/%d/disabled" % cid, json={"disabled": False}, headers=auth(token)
    )
    assert restore_child.status_code == 400
    assert "请先恢复上级分类" in restore_child.get_json()["error"]

    # 恢复父级（PUT 别名也可用）；子级仍保持停用，需显式恢复
    restore_parent = client.put(
        "/api/categories/%d/disabled" % pid, json={"disabled": False}, headers=auth(token)
    )
    assert restore_parent.status_code == 200, restore_parent.get_json()
    default_ids = _tree_ids(client.get("/api/categories", headers=auth(token)).get_json())
    assert pid in default_ids and cid not in default_ids
    restored_child = client.patch(
        "/api/categories/%d/disabled" % cid, json={"disabled": 0}, headers=auth(token)
    )
    assert restored_child.status_code == 200, restored_child.get_json()
    assert restored_child.get_json()["disabled"] is False
    assert cid in _tree_ids(client.get("/api/categories", headers=auth(token)).get_json())

    # 默认分类模板已由 make_user 补齐：幂等返回 added=0
    templates = client.post("/api/categories/ensure-templates", headers=auth(token))
    assert templates.status_code == 200, templates.get_json()
    assert templates.get_json()["added"] == 0
    assert isinstance(templates.get_json()["categories"], list)


def test_category_merge_validation_and_cross_user(client):
    """分类合并：校验顺序 / 错误状态码、合并结果与跨用户 404。"""
    make_user("catmerge@test.local")
    make_user("catmerge_b@test.local")
    token = login(client, "catmerge@test.local")
    token_b = login(client, "catmerge_b@test.local")

    src = client.post("/api/categories", json={"name": "合并源"}, headers=auth(token)).get_json()["id"]
    dst = client.post("/api/categories", json={"name": "合并目标"}, headers=auth(token)).get_json()["id"]
    inc = client.post(
        "/api/categories", json={"name": "收入目标", "type": "income"}, headers=auth(token)
    ).get_json()["id"]
    parent = client.post("/api/categories", json={"name": "父级分类"}, headers=auth(token)).get_json()["id"]
    child = client.post(
        "/api/categories", json={"name": "子级分类", "parent_id": parent}, headers=auth(token)
    ).get_json()["id"]

    # 入参校验
    assert client.post("/api/categories/%d/merge" % src, json=[], headers=auth(token)).status_code == 400
    assert client.post("/api/categories/%d/merge" % src, json={}, headers=auth(token)).status_code == 400
    assert client.post(
        "/api/categories/%d/merge" % src, json={"target_id": "x"}, headers=auth(token)
    ).status_code == 400
    assert client.post(
        "/api/categories/%d/merge" % src, json={"target_id": True}, headers=auth(token)
    ).status_code == 400

    # 业务校验
    same = client.post("/api/categories/%d/merge" % src, json={"target_id": src}, headers=auth(token))
    assert same.status_code == 400
    assert "不能合并到自己" in same.get_json()["error"]
    assert client.post(
        "/api/categories/%d/merge" % src, json={"target_id": 999999}, headers=auth(token)
    ).status_code == 404
    assert client.post(
        "/api/categories/999999/merge", json={"target_id": dst}, headers=auth(token)
    ).status_code == 404
    cross_type = client.post(
        "/api/categories/%d/merge" % src, json={"target_id": inc}, headers=auth(token)
    )
    assert cross_type.status_code == 400
    assert "不能互相合并" in cross_type.get_json()["error"]

    # 目标停用 → 400
    assert client.patch(
        "/api/categories/%d/disabled" % dst, json={"disabled": True}, headers=auth(token)
    ).status_code == 200
    target_disabled = client.post(
        "/api/categories/%d/merge" % src, json={"target_id": dst}, headers=auth(token)
    )
    assert target_disabled.status_code == 400
    assert "已停用" in target_disabled.get_json()["error"]
    assert client.patch(
        "/api/categories/%d/disabled" % dst, json={"disabled": False}, headers=auth(token)
    ).status_code == 200

    # 父级不能并到自己的子级
    parent_to_child = client.post(
        "/api/categories/%d/merge" % parent, json={"target_id": child}, headers=auth(token)
    )
    assert parent_to_child.status_code == 400
    assert "子分类" in parent_to_child.get_json()["error"]

    # 跨用户：B 看不到 A 的分类，按不存在 404
    assert client.post(
        "/api/categories/%d/merge" % src, json={"target_id": dst}, headers=auth(token_b)
    ).status_code == 404

    # 合法合并（PUT 别名）：源停用、账目迁移 0 条、树里默认不可见
    merged = client.put(
        "/api/categories/%d/merge" % src, json={"target_id": dst}, headers=auth(token)
    )
    assert merged.status_code == 200, merged.get_json()
    mb = merged.get_json()
    assert mb["ok"] is True
    assert mb["moved"] == 0
    assert mb["migrated_records"] == 0
    assert mb["source_id"] == src
    assert mb["target_id"] == dst
    assert src in mb["disabled_source_ids"]
    assert mb["source"]["is_disabled"] == 1
    assert src not in _tree_ids(client.get("/api/categories", headers=auth(token)).get_json())
    assert src in _tree_ids(
        client.get("/api/categories?include_disabled=1", headers=auth(token)).get_json()
    )


def test_account_crud_adjust_merge_batch(client):
    """账户 CRUD、余额调平生成流水、合并、批量删除与各类非法入参。"""
    make_user("accflow@test.local")
    token = login(client, "accflow@test.local")

    listed = client.get("/api/accounts", headers=auth(token))
    assert listed.status_code == 200, listed.get_json()
    lb = listed.get_json()
    assert lb["count"] == 4
    assert {a["name"] for a in lb["accounts"]} == {"现金", "微信", "支付宝", "银行卡"}
    assert lb["group_names"] == ["资金账户", "储蓄账户", "投资账户"]
    assert len(lb["groups"]) == 3
    assert isinstance(lb["accounts"][0]["total"], (int, float))

    # 新建校验
    for body in (
        [],
        {},
        {"name": ""},
        {"name": "X", "group_name": "乱写"},
        {"name": "X", "balance": "10"},
        {"name": "X", "balance": True},
        {"name": "X", "type": "weird"},
        {"name": "X", "currency": "ZZZ"},
        {"name": "X", "account_kind": "bogus"},
        {"name": "X", "account_kind": "credit"},
    ):
        resp = client.post("/api/accounts", json=body, headers=auth(token))
        assert resp.status_code == 400, (body, resp.status_code, resp.get_json())
    assert client.post("/api/accounts", json={"name": "现金"}, headers=auth(token)).status_code == 409

    created = client.post(
        "/api/accounts",
        json={"name": "招行卡", "group_name": "储蓄账户", "balance": 100},
        headers=auth(token),
    )
    assert created.status_code == 201, created.get_json()
    assert created.get_json()["name"] == "招行卡"
    assert created.get_json()["balance"] == 100
    assert created.get_json()["group_name"] == "储蓄账户"
    assert created.get_json()["type"] == "normal"

    # 编辑校验
    assert client.put("/api/accounts/无此卡", json={"balance": 1}, headers=auth(token)).status_code == 404
    assert client.put("/api/accounts/招行卡", json={}, headers=auth(token)).status_code == 400
    assert client.put("/api/accounts/招行卡", json=[], headers=auth(token)).status_code == 400
    assert client.put("/api/accounts/招行卡", json={"balance": "abc"}, headers=auth(token)).status_code == 400
    assert client.put("/api/accounts/招行卡", json={"balance": True}, headers=auth(token)).status_code == 400
    assert client.put(
        "/api/accounts/招行卡", json={"group_name": "bad"}, headers=auth(token)
    ).status_code == 400
    assert client.put(
        "/api/accounts/招行卡", json={"type": "weird"}, headers=auth(token)
    ).status_code == 400

    updated = client.put(
        "/api/accounts/招行卡", json={"balance": 250.126}, headers=auth(token)
    )
    assert updated.status_code == 200, updated.get_json()
    assert updated.get_json()["balance"] == 250.13
    assert updated.get_json()["group_name"] == "储蓄账户"

    reg = client.put(
        "/api/accounts/招行卡", json={"group_name": "投资账户"}, headers=auth(token)
    )
    assert reg.status_code == 200, reg.get_json()
    assert reg.get_json()["group_name"] == "投资账户"

    assert client.put(
        "/api/accounts/招行卡", json={"new_name": "  "}, headers=auth(token)
    ).status_code == 400
    assert client.put(
        "/api/accounts/招行卡", json={"new_name": "现金"}, headers=auth(token)
    ).status_code == 409
    renamed = client.put(
        "/api/accounts/招行卡",
        json={"new_name": "招行储蓄卡", "balance": 300},
        headers=auth(token),
    )
    assert renamed.status_code == 200, renamed.get_json()
    assert renamed.get_json()["name"] == "招行储蓄卡"
    assert renamed.get_json()["balance"] == 300
    names = [a["name"] for a in client.get("/api/accounts", headers=auth(token)).get_json()["accounts"]]
    assert "招行储蓄卡" in names and "招行卡" not in names

    # 删除：有账目引用 → 409；无引用 → 200；再删 → 404
    client.post(
        "/api/records",
        json={"amount": 10, "category": "其他", "account": "招行储蓄卡", "type": "expense"},
        headers=auth(token),
    )
    blocked = client.delete("/api/accounts/招行储蓄卡", headers=auth(token))
    assert blocked.status_code == 409
    assert "还有" in blocked.get_json()["error"]
    assert client.delete("/api/accounts/无此卡", headers=auth(token)).status_code == 404
    client.post(
        "/api/accounts", json={"name": "临时账户", "balance": 1}, headers=auth(token)
    )
    assert client.delete("/api/accounts/临时账户", headers=auth(token)).status_code == 200
    assert client.delete("/api/accounts/临时账户", headers=auth(token)).status_code == 404

    # ---- 快捷调平：覆盖余额 + 差额流水 ----
    up = client.post(
        "/api/accounts/微信/adjust_balance", json={"balance": 100}, headers=auth(token)
    )
    assert up.status_code == 200, up.get_json()
    ub = up.get_json()
    assert ub["old_balance"] == 0
    assert ub["balance"] == 100
    assert ub["diff"] == 100
    assert ub["record_type"] == "income"
    assert ub["record_amount"] == 100
    assert ub["record_id"]
    assert ub["account_detail"]["balance"] == 100

    down = client.post(
        "/api/accounts/微信/adjust_balance",
        json={"balance": 40, "note": "手动调低"},
        headers=auth(token),
    )
    assert down.status_code == 200, down.get_json()
    db_body = down.get_json()
    assert db_body["diff"] == -60
    assert db_body["record_type"] == "expense"
    assert db_body["record_id"] != ub["record_id"]
    assert _account_balance(client, token, "微信") == 40

    records = client.get("/api/records", headers=auth(token)).get_json()
    # 招行支出 1 条 + 调高收入 1 条 + 调低支出 1 条
    assert records["count"] == 3
    by_id = {r["id"]: r for r in records["records"]}
    assert by_id[ub["record_id"]]["type"] == "income"
    assert by_id[ub["record_id"]]["amount"] == 100
    assert by_id[ub["record_id"]]["account"] == "微信"
    assert by_id[db_body["record_id"]]["type"] == "expense"
    assert by_id[db_body["record_id"]]["amount"] == 60
    assert by_id[db_body["record_id"]]["note"] == "手动调低"

    # generate_record=False：只改余额，不产生流水
    silent = client.post(
        "/api/accounts/微信/adjust_balance",
        json={"balance": 500, "generate_record": False},
        headers=auth(token),
    )
    assert silent.status_code == 200, silent.get_json()
    assert silent.get_json()["diff"] == 460
    assert silent.get_json()["record_id"] is None
    assert silent.get_json()["record_amount"] == 0.0
    assert _account_balance(client, token, "微信") == 500
    assert client.get("/api/records", headers=auth(token)).get_json()["count"] == 3

    # 非法调平入参
    for body in (
        [],
        {},
        {"balance": "x"},
        {"balance": True},
        {"balance": 100, "note": 123},
        {"balance": 100, "category_id": "abc"},
        {"balance": 100, "date": "2026/11/05"},
    ):
        resp = client.post("/api/accounts/微信/adjust_balance", json=body, headers=auth(token))
        assert resp.status_code == 400, (body, resp.status_code, resp.get_json())
    assert client.post(
        "/api/accounts/无此卡/adjust_balance", json={"balance": 1}, headers=auth(token)
    ).status_code == 404


def test_account_merge_batch_delete_and_cross_user(client):
    """账户合并 / 批量删除；以及分类/账户/回收站的跨用户隔离。"""
    make_user("accmix@test.local")
    make_user("accmix_b@test.local")
    token = login(client, "accmix@test.local")
    token_b = login(client, "accmix_b@test.local")

    # ---- 合并账户 ----
    client.post("/api/accounts", json={"name": "合并A", "balance": 100}, headers=auth(token))
    client.post("/api/accounts", json={"name": "合并B", "balance": 50}, headers=auth(token))
    assert client.post(
        "/api/accounts/merge", json={"source": "", "target": "合并B"}, headers=auth(token)
    ).status_code == 400
    assert client.post(
        "/api/accounts/merge", json={"source": "合并A", "target": ""}, headers=auth(token)
    ).status_code == 400
    assert client.post(
        "/api/accounts/merge", json={"source": "合并B", "target": "合并B"}, headers=auth(token)
    ).status_code == 400
    assert client.post(
        "/api/accounts/merge", json={"source": "不存在A", "target": "合并B"}, headers=auth(token)
    ).status_code == 404
    assert client.post(
        "/api/accounts/merge", json={"source": "合并A", "target": "不存在B"}, headers=auth(token)
    ).status_code == 404

    merged = client.post(
        "/api/accounts/merge", json={"source": "合并A", "target": "合并B"}, headers=auth(token)
    )
    assert merged.status_code == 200, merged.get_json()
    assert merged.get_json()["merged"] is True
    assert merged.get_json()["account"]["name"] == "合并B"
    assert merged.get_json()["account"]["balance"] == 150
    names = [a["name"] for a in client.get("/api/accounts", headers=auth(token)).get_json()["accounts"]]
    assert "合并A" not in names and "合并B" in names

    # ---- 批量删除账户 ----
    assert client.post(
        "/api/accounts/batch/delete", json={"names": []}, headers=auth(token)
    ).status_code == 400
    assert client.post(
        "/api/accounts/batch/delete", json={"names": "现金"}, headers=auth(token)
    ).status_code == 400
    assert client.post(
        "/api/accounts/batch/delete", json=[], headers=auth(token)
    ).status_code == 400

    client.post("/api/accounts", json={"name": "批删1", "balance": 1}, headers=auth(token))
    client.post("/api/accounts", json={"name": "批删2", "balance": 2}, headers=auth(token))
    # 给「现金」挂一条账目，验证批量删除时被跳过并回报原因
    client.post(
        "/api/records",
        json={"amount": 5, "category": "其他", "account": "现金", "type": "expense"},
        headers=auth(token),
    )
    batch = client.post(
        "/api/accounts/batch/delete",
        json={"names": ["批删1", "批删2", "不存在账户", "现金"]},
        headers=auth(token),
    )
    assert batch.status_code == 200, batch.get_json()
    bb = batch.get_json()
    assert bb["deleted"] == 2
    assert bb["names"] == ["批删1", "批删2"]
    failed = {item["name"]: item["error"] for item in bb["failed"]}
    assert "不存在账户" in failed and "不存在" in failed["不存在账户"]
    assert "现金" in failed and "还有" in failed["现金"]
    names_after = [
        a["name"] for a in client.get("/api/accounts", headers=auth(token)).get_json()["accounts"]
    ]
    assert "批删1" not in names_after and "批删2" not in names_after
    assert "现金" in names_after

    # ---- 跨用户隔离：分类 / 账户 / 回收站 ----
    cat = client.post(
        "/api/categories", json={"name": "A专属分类"}, headers=auth(token)
    ).get_json()["id"]
    client.post("/api/accounts", json={"name": "A专属卡", "balance": 10}, headers=auth(token))
    rec = client.post(
        "/api/records",
        json={"amount": 30, "category": "其他", "account": "微信", "type": "expense"},
        headers=auth(token),
    ).get_json()["id"]
    assert client.delete("/api/records/%d" % rec, headers=auth(token)).status_code == 200

    assert client.put(
        "/api/categories/%d" % cat, json={"name": "越权"}, headers=auth(token_b)
    ).status_code == 404
    assert client.delete("/api/categories/%d" % cat, headers=auth(token_b)).status_code == 404
    assert client.patch(
        "/api/categories/%d/disabled" % cat, json={"disabled": True}, headers=auth(token_b)
    ).status_code == 404
    assert client.post(
        "/api/categories/%d/merge" % cat, json={"target_id": 1}, headers=auth(token_b)
    ).status_code == 404
    assert client.put(
        "/api/accounts/A专属卡", json={"balance": 1}, headers=auth(token_b)
    ).status_code == 404
    assert client.delete("/api/accounts/A专属卡", headers=auth(token_b)).status_code == 404
    assert client.post(
        "/api/accounts/A专属卡/adjust_balance", json={"balance": 1}, headers=auth(token_b)
    ).status_code == 404
    assert client.post(
        "/api/accounts/merge",
        json={"source": "A专属卡", "target": "微信"},
        headers=auth(token_b),
    ).status_code == 404
    # 回收站
    assert client.get("/api/records/trash", headers=auth(token_b)).get_json()["count"] == 0
    assert client.put(
        "/api/records/%d/restore" % rec, headers=auth(token_b)
    ).status_code == 404
    assert client.delete(
        "/api/records/%d/purge" % rec, headers=auth(token_b)
    ).status_code == 404

    # A 的资源原样保留
    assert cat in _tree_ids(client.get("/api/categories", headers=auth(token)).get_json())
    assert _account_balance(client, token, "A专属卡") == 10
    assert any(
        r["id"] == rec
        for r in client.get("/api/records/trash", headers=auth(token)).get_json()["records"]
    )
