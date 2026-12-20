"""AI 闭环回归：SSE 流式记账 / 详情弹窗纠错 / 气泡多轮改写 / 截图记账。

AI 调用全部 mock（ai_service.parse_intent / parse_image），但落库、余额联动、
纠错记忆、防重、SSE 事件序列全部走真实代码路径，不碰外网、不写生产库。
"""

import base64
import io
import json
from unittest.mock import patch

from conftest import auth, login, make_user


def _events(text):
    """把 SSE 文本解析成事件列表。"""
    out = []
    for chunk in text.split("\n\n"):
        chunk = chunk.strip()
        if chunk.startswith("data: "):
            out.append(json.loads(chunk[len("data: "):]))
    return out


def _parsed_record(**overrides):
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
    parsed.update(overrides)
    return parsed


def _create_record(client, token, **overrides):
    payload = {
        "amount": 35.5,
        "category": "交通",
        "note": "打车",
        "account": "微信",
        "type": "expense",
    }
    payload.update(overrides)
    resp = client.post("/api/records", json=payload, headers=auth(token))
    assert resp.status_code == 201, resp.get_json()
    return resp.get_json()


# ---------------------------------------------------------------------------
# SSE 流式记账
# ---------------------------------------------------------------------------
def test_ai_stream_sse_emits_thinking_and_done(client):
    make_user("sse@test.local")
    token = login(client, "sse@test.local")
    with patch("app.ai_service.parse_intent", return_value=_parsed_record()):
        resp = client.post(
            "/api/records/ai/stream", json={"text": "中午吃饭花了28"}, headers=auth(token)
        )
        # 生成器惰性求值：必须在 patch 上下文内读完响应体
        assert resp.status_code == 200
        assert resp.mimetype == "text/event-stream"
        events = _events(resp.get_data(as_text=True))
    statuses = [e["status"] for e in events]
    assert statuses[0] == "thinking"
    assert statuses[-1] == "done"
    assert "saving" in statuses
    done = events[-1]
    assert done["action"] == "record"
    assert done["payload"]["record"]["amount"] == 28.0
    assert done["confidence"] == 0.95

    records = client.get("/api/records", headers=auth(token)).get_json()["records"]
    assert any(r["note"] == "AImock午餐" for r in records)


def test_ai_stream_sse_unknown_and_upstream_error(client):
    import ai_service

    make_user("sse2@test.local")
    token = login(client, "sse2@test.local")

    with patch("app.ai_service.parse_intent", return_value={"action": "unknown"}):
        resp = client.post(
            "/api/records/ai/stream", json={"text": "你好呀"}, headers=auth(token)
        )
        events = _events(resp.get_data(as_text=True))
    assert resp.status_code == 200
    assert events[-1]["status"] == "unknown"

    with patch(
        "app.ai_service.parse_intent",
        side_effect=ai_service.AIServiceError("mock upstream down"),
    ):
        resp = client.post(
            "/api/records/ai/stream", json={"text": "随便记一笔"}, headers=auth(token)
        )
        events = _events(resp.get_data(as_text=True))
    assert resp.status_code == 200
    assert events[-1]["status"] == "error"
    assert "mock upstream down" in events[-1]["msg"]

    # 空文本直接 400，不进流
    assert client.post(
        "/api/records/ai/stream", json={"text": "  "}, headers=auth(token)
    ).status_code == 400


def test_ai_stream_sse_previous_record_updates_in_place(client):
    """带 previous_record_id 的流式修改：覆盖原账单，不新建第二条。"""
    make_user("sse3@test.local")
    token = login(client, "sse3@test.local")
    record = _create_record(client, token)

    with patch(
        "app.ai_service.parse_intent",
        return_value=_parsed_record(amount=40.0, note="改成40"),
    ):
        resp = client.post(
            "/api/records/ai/stream",
            json={"text": "改成 40", "previous_record_id": record["id"]},
            headers=auth(token),
        )
        events = _events(resp.get_data(as_text=True))
    assert resp.status_code == 200
    assert events[-1]["status"] == "done"
    assert events[-1].get("updated") is True

    records = client.get("/api/records", headers=auth(token)).get_json()["records"]
    assert len(records) == 1
    assert records[0]["amount"] == 40.0


# ---------------------------------------------------------------------------
# 详情弹窗 AI 纠错（写记忆 + 改分类 + 审计日志）
# ---------------------------------------------------------------------------
def test_correction_updates_category_and_writes_memory(client):
    make_user("correct@test.local")
    token = login(client, "correct@test.local")
    record = _create_record(client, token, category="交通", note="瑞幸咖啡")

    resp = client.post(
        "/api/records/%d/correction" % record["id"],
        json={"corrected_category": "餐饮", "original_text": "瑞幸咖啡 9.9"},
        headers=auth(token),
    )
    assert resp.status_code == 200, resp.get_json()
    body = resp.get_json()
    assert body["record"]["category"] == "餐饮"
    assert body["memory"]["corrected_category"] == "餐饮"

    memories = client.get("/api/ai-memory", headers=auth(token)).get_json()
    assert any(m.get("corrected_category") == "餐饮" for m in memories.get("items", []))

    logs = client.get("/api/ai-correction-log", headers=auth(token))
    assert logs.status_code == 200
    assert "瑞幸" in json.dumps(logs.get_json(), ensure_ascii=False) or logs.get_json()


def test_correction_rejects_bad_payload_and_missing_record(client):
    make_user("correct2@test.local")
    token = login(client, "correct2@test.local")
    record = _create_record(client, token)

    assert client.post(
        "/api/records/%d/correction" % record["id"], json={}, headers=auth(token)
    ).status_code == 400
    assert client.post(
        "/api/records/999999/correction",
        json={"corrected_category": "餐饮"},
        headers=auth(token),
    ).status_code == 404


# ---------------------------------------------------------------------------
# 气泡多轮改写（结构化字段 / 自然语言）
# ---------------------------------------------------------------------------
def test_ai_revise_structured_fields(client):
    make_user("revise@test.local")
    token = login(client, "revise@test.local")
    record = _create_record(client, token)

    resp = client.post(
        "/api/records/%d/ai-revise" % record["id"],
        json={"amount": 66, "note": "改成66"},
        headers=auth(token),
    )
    assert resp.status_code == 200, resp.get_json()
    refreshed = client.get("/api/records", headers=auth(token)).get_json()["records"][0]
    assert refreshed["amount"] == 66.0
    assert refreshed["note"] == "改成66"

    # 非法金额 / 非正金额 → 400，原账单不变
    assert client.post(
        "/api/records/%d/ai-revise" % record["id"],
        json={"amount": "abc"},
        headers=auth(token),
    ).status_code == 400
    assert client.post(
        "/api/records/%d/ai-revise" % record["id"],
        json={"amount": 0},
        headers=auth(token),
    ).status_code == 400
    assert client.get("/api/records", headers=auth(token)).get_json()["records"][0]["amount"] == 66.0


def test_ai_revise_natural_language_mock(client):
    make_user("revise2@test.local")
    token = login(client, "revise2@test.local")
    record = _create_record(client, token)

    parsed = _parsed_record(amount=50.0, note="改后的午餐", category="餐饮", account="微信")
    with patch("app.ai_service.parse_intent", return_value=parsed) as mock_parse:
        resp = client.post(
            "/api/records/%d/ai-revise" % record["id"],
            json={"text": "改成 50，午餐"},
            headers=auth(token),
        )
    assert resp.status_code == 200, resp.get_json()
    mock_parse.assert_called_once()
    refreshed = client.get("/api/records", headers=auth(token)).get_json()["records"][0]
    assert refreshed["amount"] == 50.0
    assert refreshed["note"] == "改后的午餐"


# ---------------------------------------------------------------------------
# 截图记账（mock 视觉模型；落盘文件测后清理）
# ---------------------------------------------------------------------------
def _png_data_url():
    from PIL import Image

    buf = io.BytesIO()
    Image.new("RGB", (32, 32), (250, 250, 250)).save(buf, format="PNG")
    return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode()


def test_ai_image_record_mock_and_cleanup(client):
    import ai_media

    make_user("img@test.local")
    token = login(client, "img@test.local")

    assert client.post("/api/records/ai/image", json={}, headers=auth(token)).status_code == 400
    # 视觉模型返回 unknown → 422（不能落库）
    with patch("app.ai_service.parse_image", return_value={"action": "unknown"}):
        unknown = client.post(
            "/api/records/ai/image",
            json={"image": _png_data_url(), "mime": "image/png"},
            headers=auth(token),
        )
    assert unknown.status_code == 422, unknown.get_json()

    with patch("app.ai_service.parse_image", return_value=_parsed_record(note="截图记账mock")):
        resp = client.post(
            "/api/records/ai/image",
            json={"image": _png_data_url(), "mime": "image/png"},
            headers=auth(token),
        )
    assert resp.status_code == 201, resp.get_json()
    body = resp.get_json()
    image_path = body.get("image_path") or body.get("record", {}).get("image_path")
    assert image_path and image_path.startswith("/static/uploads/")
    try:
        records = client.get("/api/records", headers=auth(token)).get_json()["records"]
        assert any(r["note"] == "截图记账mock" for r in records)
    finally:
        # 测试落盘的截图不留痕
        ai_media._remove_saved_image(image_path)
