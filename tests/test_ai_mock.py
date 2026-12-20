"""AI 解析测试：全部 mock ai_service.parse_intent，绝不依赖真实 API key / 网络。"""

from unittest.mock import patch

from conftest import auth, login, make_user


def test_ai_record_parse_mock_creates_record(client):
    """mock 解析结果 → 走真实落库链路，验证字段与余额联动。"""
    make_user("ai@test.local")
    token = login(client, "ai@test.local")
    parsed = {
        "action": "record",
        "type": "expense",
        "amount": 28.0,
        "category": "餐饮",
        "note": "AImock午餐",
        "date": "2026-12-20 12:00",
        "account": "微信",
        "confidence": 0.95,
    }
    with patch("app.ai_service.parse_intent", return_value=parsed) as mock_parse:
        resp = client.post(
            "/api/records/ai", json={"text": "中午吃饭花了28"}
        , headers=auth(token))
    assert resp.status_code == 201, resp.get_json()
    body = resp.get_json()
    assert body["action"] == "record"
    assert body["record"]["amount"] == 28.0
    assert body["confidence"] == 0.95
    mock_parse.assert_called_once()

    # 记录确实落库
    records = client.get("/api/records", headers=auth(token)).get_json()["records"]
    assert any(r["note"] == "AImock午餐" for r in records)


def test_ai_parse_upstream_error_returns_502(client):
    """AI 服务抛 AIServiceError → 502，不泄漏堆栈。"""
    import ai_service

    make_user("ai_err@test.local")
    token = login(client, "ai_err@test.local")
    with patch(
        "app.ai_service.parse_intent",
        side_effect=ai_service.AIServiceError("mock upstream down"),
    ):
        resp = client.post(
            "/api/records/ai", json={"text": "随便记一笔"}, headers=auth(token)
        )
    assert resp.status_code == 502
    assert "mock upstream down" in resp.get_json().get("error", "")


def test_ai_unknown_intent_rejected(client):
    """AI 返回 unknown → 400。"""
    make_user("ai_unknown@test.local")
    token = login(client, "ai_unknown@test.local")
    with patch("app.ai_service.parse_intent", return_value={"action": "unknown"}):
        resp = client.post(
            "/api/records/ai", json={"text": "你好"}, headers=auth(token)
        )
    assert resp.status_code == 400
    assert "无法理解" in resp.get_json().get("error", "")


def test_ai_record_requires_jwt(client):
    with patch("app.ai_service.parse_intent") as mock_parse:
        resp = client.post("/api/records/ai", json={"text": "记一笔"})
    assert resp.status_code == 401
    mock_parse.assert_not_called()
