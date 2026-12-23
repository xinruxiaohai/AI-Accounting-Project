"""语音转写接口回归（/api/asr/xunfei 与 /api/records/ai/asr）。

覆盖：鉴权边界、空/缺文件、超限、未配置降级、上游成功与失败，全部走
HTTP 200 JSON 契约（不写库、不触外网）。
"""

import io

from conftest import auth, login, make_user


def _post_audio(client, path, token, data=b"RIFF" + b"\x00" * 100, filename="voice.wav"):
    return client.post(
        path,
        data={"audio": (io.BytesIO(data), filename)},
        headers=auth(token),
        content_type="multipart/form-data",
    )


def test_asr_requires_auth(client):
    assert _post_audio(client, "/api/asr/xunfei", "").status_code == 401
    assert _post_audio(client, "/api/records/ai/asr", "").status_code == 401


def test_asr_xunfei_fallback_contract(client):
    make_user("voice@test.local")
    token = login(client, "voice@test.local")

    # 没带文件 / 空文件 / 超 2MB：一律 200 + web_speech 降级
    no_file = client.post("/api/asr/xunfei", headers=auth(token))
    assert no_file.status_code == 200
    assert no_file.get_json()["ok"] is False
    assert no_file.get_json()["fallback"] == "web_speech"

    empty = _post_audio(client, "/api/asr/xunfei", token, data=b"")
    assert empty.status_code == 200 and empty.get_json()["ok"] is False
    assert "空" in empty.get_json()["reason"]

    big = _post_audio(client, "/api/asr/xunfei", token, data=b"x" * (2 * 1024 * 1024 + 1))
    assert big.status_code == 200 and big.get_json()["ok"] is False
    assert "2MB" in big.get_json()["reason"]

    # 测试环境未配置讯飞：正常返回降级原因，绝不 500
    unconfigured = _post_audio(client, "/api/asr/xunfei", token)
    assert unconfigured.status_code == 200
    body = unconfigured.get_json()
    assert body["ok"] is False and body["fallback"] == "web_speech"
    assert "未配置" in body["reason"]

    baidu = _post_audio(client, "/api/records/ai/asr", token)
    assert baidu.status_code == 200 and baidu.get_json()["ok"] is False


def test_asr_xunfei_success_and_upstream_error(client, monkeypatch):
    import ai_service

    make_user("voice2@test.local")
    token = login(client, "voice2@test.local")

    monkeypatch.setattr(ai_service, "is_xunfei_configured", lambda: True)
    monkeypatch.setattr(
        ai_service, "transcribe_audio_xunfei", lambda raw: "昨天打车花了30元。"
    )
    ok = _post_audio(client, "/api/asr/xunfei", token)
    assert ok.status_code == 200
    assert ok.get_json() == {"ok": True, "text": "昨天打车花了30元。"}

    def boom(raw):
        raise ai_service.AIServiceError("讯飞识别失败，请重试")

    monkeypatch.setattr(ai_service, "transcribe_audio_xunfei", boom)
    failed = _post_audio(client, "/api/asr/xunfei", token)
    assert failed.status_code == 200
    body = failed.get_json()
    assert body["ok"] is False and body["fallback"] == "web_speech"
    assert "失败" in body["reason"]


def test_xunfei_request_uses_punctuation_numeric_and_fast_pacing(monkeypatch):
    """v0.18.4：讯飞首帧显式带 eos/ptt/nunum，音频帧 20ms 间隔（原 40ms）。"""
    import json
    import sys
    import types

    import ai_service

    monkeypatch.setenv("XUNFEI_APP_ID", "app-test")
    monkeypatch.setenv("XUNFEI_API_KEY", "key-test")
    monkeypatch.setenv("XUNFEI_API_SECRET", "secret-test")

    sent = []
    sleeps = []

    class FakeWS:
        def __init__(self):
            self.frames = [
                json.dumps(
                    {
                        "code": 0,
                        "data": {
                            "status": 1,
                            "result": {"ws": [{"cw": [{"w": "午饭"}]}]},
                        },
                    },
                    ensure_ascii=False,
                ),
                json.dumps(
                    {
                        "code": 0,
                        "data": {
                            "status": 2,
                            "result": {"ws": [{"cw": [{"w": "三十块五。"}]}]},
                        },
                    },
                    ensure_ascii=False,
                ),
            ]

        def send(self, payload):
            sent.append(json.loads(payload))

        def recv(self):
            return self.frames.pop(0)

        def close(self):
            pass

    fake_module = types.SimpleNamespace(
        create_connection=lambda url, timeout=None: FakeWS()
    )
    monkeypatch.setitem(sys.modules, "websocket", fake_module)
    monkeypatch.setattr(
        ai_service.time, "sleep", lambda seconds: sleeps.append(seconds)
    )

    wav = (
        b"RIFF"
        + b"\x00" * 4
        + b"WAVE"
        + b"\x00" * 24
        + b"data"
        + b"\x00" * 4
        + b"\x01\x00" * 6400
    )
    text = ai_service.transcribe_audio_xunfei(wav)

    assert text == "午饭三十块五。"
    business = sent[0]["business"]
    assert business["ptt"] == 1
    assert business["nunum"] == 1
    assert business["eos"] == 3000
    assert sent[-1] == {"data": {"status": 2}}
    assert sleeps and all(s == ai_service.XUNFEI_FRAME_INTERVAL for s in sleeps)
    assert ai_service.XUNFEI_FRAME_INTERVAL <= 0.02
