"""导入导出往返测试：CSV 解析 → confirm 入库 → /api/export 回读。"""

import io

from conftest import auth, login, make_user

CSV = (
    "交易时间,交易类型,交易对方,金额(元),支付方式,收/支,交易状态\n"
    "2026-12-18 12:30:00,商户消费,午餐小店,36.50,微信,支出,支付成功\n"
    "2026-12-19 09:00:00,转账,朋友还款,100.00,支付宝,收入,转入成功\n"
    "2026-12-19 10:00:00,商户消费,退款商家,50.00,微信,支出,已退款\n"
)


def test_import_parse_and_confirm_roundtrip(client):
    """上传 CSV → parse 预览（跳过退款行）→ confirm 入库 → 列表可见。"""
    make_user("import@test.local")
    token = login(client, "import@test.local")

    parsed = client.post(
        "/api/import/parse",
        data={"file": (io.BytesIO(CSV.encode("utf-8")), "bill.csv")},
        headers=auth(token),
        content_type="multipart/form-data",
    )
    assert parsed.status_code == 200, parsed.get_json()
    preview = parsed.get_json()
    assert preview["total"] == 2  # 退款行被跳过
    assert preview["skipped"] == 1
    assert preview["source"] == "wechat"
    assert any(item["amount"] == 36.5 for item in preview["items"])

    confirmed = client.post(
        "/api/import/confirm",
        json={"source": "wechat", "filename": "bill.csv", "items": preview["items"]},
        headers=auth(token),
    )
    assert confirmed.status_code == 200, confirmed.get_json()
    assert confirmed.get_json()["imported"] == 2

    records = client.get("/api/records", headers=auth(token)).get_json()
    assert records["count"] == 2
    assert all(r["source"] in ("import", "manual", "ai_text") for r in records["records"])


def test_export_has_bom_and_csv_header(client):
    """/api/export 输出带 BOM 的 CSV，Excel 打开不乱码。"""
    make_user("export@test.local")
    token = login(client, "export@test.local")
    client.post(
        "/api/records",
        json={"amount": 12.34, "category": "餐饮", "note": "导出测试", "account": "现金"},
        headers=auth(token),
    )
    resp = client.get("/api/export", headers=auth(token))
    assert resp.status_code == 200
    raw = resp.data
    assert raw.startswith(b"\xef\xbb\xbf")  # UTF-8 BOM
    text = raw.decode("utf-8-sig")
    assert "日期,类型,分类,账户" in text
    assert "导出测试" in text


def test_import_confirm_requires_items(client):
    make_user("import2@test.local")
    token = login(client, "import2@test.local")
    resp = client.post("/api/import/confirm", json={"items": []}, headers=auth(token))
    assert resp.status_code == 400
