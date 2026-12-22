"""关于页版本检查：公开更新信息接口 /api/app-update 与 CORS 回归。"""

import app as app_module


CORS_HEADERS = (
    "Access-Control-Allow-Origin",
    "Access-Control-Allow-Methods",
    "Access-Control-Allow-Headers",
)


def test_app_update_is_public(client):
    resp = client.get("/api/app-update")
    assert resp.status_code == 200
    body = resp.get_json()
    assert body["version"] == app_module.detect_version()
    assert isinstance(body["notes"], str) and body["notes"].strip()
    assert isinstance(body["published_at"], str) and body["published_at"].strip()
    downloads = body["downloads"]
    assert downloads["downloads_page"] == "/static/downloads.html"
    assert downloads["windows_exe"].endswith(".exe")
    assert downloads["windows_zip"].endswith(".zip")
    assert downloads["android_preview"].endswith(".apk")
    for key in ("windows_exe", "windows_zip", "android_preview", "downloads_page"):
        assert downloads[key].startswith("/static/")


def test_version_keeps_legacy_shape(client):
    resp = client.get("/api/version")
    assert resp.status_code == 200
    body = resp.get_json()
    assert body["version"] == app_module.detect_version()
    assert "version" in body


def test_public_version_apis_have_cors(client):
    for path in ("/api/version", "/api/app-update"):
        resp = client.get(path)
        assert resp.status_code == 200
        assert resp.headers.get("Access-Control-Allow-Origin") == "*"
        assert "GET" in resp.headers.get("Access-Control-Allow-Methods", "")
        assert "OPTIONS" in resp.headers.get("Access-Control-Allow-Methods", "")
        assert "Content-Type" in resp.headers.get("Access-Control-Allow-Headers", "")
        assert "Authorization" in resp.headers.get("Access-Control-Allow-Headers", "")


def test_public_version_apis_options_preflight(client):
    for path in ("/api/version", "/api/app-update"):
        resp = client.options(
            path,
            headers={
                "Origin": "http://127.0.0.1:5000",
                "Access-Control-Request-Method": "GET",
            },
        )
        assert resp.status_code == 204
        assert resp.headers.get("Access-Control-Allow-Origin") == "*"
        assert "GET" in resp.headers.get("Access-Control-Allow-Methods", "")
        assert "OPTIONS" in resp.headers.get("Access-Control-Allow-Methods", "")
        assert "Authorization" in resp.headers.get("Access-Control-Allow-Headers", "")
        assert resp.get_data() == b""
