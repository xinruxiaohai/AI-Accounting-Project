"""v0.16.40–45 蓝图抽取回归：借贷 / 报销 / 定存 / 图标 / 通讯录。

只验证「抽出前后行为不变」的关键契约：状态码、错误文案、余额与字段联动、
inf/nan 拦截、权限边界（未登录 401）。全部跑在临时库上，不碰生产 records.db。
"""

import base64
import io

from conftest import auth, login, make_user


# ---------------------------------------------------------------------------
# 借贷（debts_api）
# ---------------------------------------------------------------------------
def test_debts_flow_and_repay_settle(client):
    make_user("debt@test.local")
    token = login(client, "debt@test.local")

    contact = client.post(
        "/api/contacts", json={"name": "张三", "identity": "室友"}, headers=auth(token)
    )
    assert contact.status_code == 201, contact.get_json()
    contact_id = contact.get_json()["id"]

    # 新建借出 100
    created = client.post(
        "/api/debts",
        json={"contact_id": contact_id, "amount": 100, "type": "lend", "account": "微信"},
        headers=auth(token),
    )
    assert created.status_code == 201, created.get_json()
    debt = created.get_json()
    debt_id = debt["id"]
    assert debt["status"] == "unpaid"

    # 列表 + 状态筛选 + 非法状态
    listed = client.get("/api/debts", headers=auth(token)).get_json()
    assert listed["count"] == 1
    assert client.get("/api/debts?status=paid", headers=auth(token)).get_json()["count"] == 0
    assert client.get("/api/debts?status=bogus", headers=auth(token)).status_code == 400

    # 部分还款 40：剩余 60，仍未结清
    repaid = client.post(
        "/api/debts/%d/repay" % debt_id,
        json={"amount": 40, "account": "微信"},
        headers=auth(token),
    )
    assert repaid.status_code == 200, repaid.get_json()
    body = repaid.get_json()
    assert body["debt"]["status"] == "unpaid"
    assert abs(body["debt"]["remaining"] - 60) < 0.01
    assert "已还 40.00" in body["message"]

    # 还款金额非数字 / 布尔 → 400
    assert client.post(
        "/api/debts/%d/repay" % debt_id, json={"amount": "abc"}, headers=auth(token)
    ).status_code == 400
    assert client.post(
        "/api/debts/%d/repay" % debt_id, json={"amount": True}, headers=auth(token)
    ).status_code == 400

    # 结清
    settled = client.post("/api/debts/%d/settle" % debt_id, json={}, headers=auth(token))
    assert settled.status_code == 200, settled.get_json()
    assert settled.get_json()["debt"]["status"] == "paid"

    # 删除 + 再删 404
    assert client.delete("/api/debts/%d" % debt_id, headers=auth(token)).status_code == 200
    assert client.delete("/api/debts/%d" % debt_id, headers=auth(token)).status_code == 404


def test_reimburse_record_flow(client):
    make_user("reimb@test.local")
    token = login(client, "reimb@test.local")

    contact = client.post(
        "/api/contacts", json={"name": "李四"}, headers=auth(token)
    ).get_json()
    record = client.post(
        "/api/records",
        json={"amount": 80, "category": "交通", "note": "出差打车", "account": "微信", "type": "expense"},
        headers=auth(token),
    )
    assert record.status_code == 201, record.get_json()
    record_id = record.get_json()["id"]

    # 先开启报销属性
    flag = client.put(
        "/api/records/%d/reimbursement" % record_id,
        json={
            "is_reimbursable": True,
            "contact_id": contact["id"],
            "total_reimbursement": 80,
            "reimbursed_amount": 0,
        },
        headers=auth(token),
    )
    assert flag.status_code == 200, flag.get_json()

    # 报销入账 30
    resp = client.post(
        "/api/records/%d/reimburse" % record_id,
        json={"amount": 30, "account": "微信"},
        headers=auth(token),
    )
    assert resp.status_code == 200, resp.get_json()
    body = resp.get_json()
    assert body["flow"]["type"] == "income"
    assert "报销入账" in body["flow"]["note"]

    # 超额报销 → 400
    too_much = client.post(
        "/api/records/%d/reimburse" % record_id,
        json={"amount": 999, "account": "微信"},
        headers=auth(token),
    )
    assert too_much.status_code == 400

    # 账目不存在 → 404
    missing = client.post(
        "/api/records/999999/reimburse", json={"amount": 1, "account": "微信"}, headers=auth(token)
    )
    assert missing.status_code == 404


# ---------------------------------------------------------------------------
# 定存（fixed_deposits_api）
# ---------------------------------------------------------------------------
def test_fixed_deposits_validation_and_crud(client):
    make_user("fd@test.local")
    token = login(client, "fd@test.local")

    base = {
        "principal": 10000,
        "annual_rate": 2.0,
        "term_months": 12,
        "start_date": "2026-01-01",
        "maturity_date": "2027-01-01",
    }

    # inf / nan / 负数 / 超上限 / 缺字段 全部 400，且绝不能落库
    for bad, keyword in [
        (dict(base, principal="1e400"), "有限数值"),
        (dict(base, principal="nan"), "有限数值"),
        (dict(base, principal=-1), "大于 0"),
        (dict(base, annual_rate=1000), "年利率"),
        (dict(base, term_months=0), "存期"),
        (dict(base, start_date=""), "起存日期"),
        ({k: v for k, v in base.items() if k != "maturity_date"}, "到期日期"),
    ]:
        resp = client.post("/api/fixed-deposits", json=bad, headers=auth(token))
        assert resp.status_code == 400, (bad, resp.get_json())
        assert keyword in resp.get_json()["error"], resp.get_json()

    # 正常新增
    created = client.post("/api/fixed-deposits", json=base, headers=auth(token))
    assert created.status_code == 201, created.get_json()
    deposit_id = created.get_json()["id"]

    # 列表 + 筛选
    listed = client.get("/api/fixed-deposits?status=active", headers=auth(token)).get_json()
    assert listed["count"] == 1
    assert client.get("/api/fixed-deposits?status=bogus", headers=auth(token)).status_code == 400

    # 编辑
    updated = client.put(
        "/api/fixed-deposits/%d" % deposit_id,
        json={"principal": 20000},
        headers=auth(token),
    )
    assert updated.status_code == 200, updated.get_json()
    assert abs(float(updated.get_json()["principal"]) - 20000) < 0.01

    # 删除 + 再删 404
    assert client.delete("/api/fixed-deposits/%d" % deposit_id, headers=auth(token)).status_code == 200
    assert client.delete("/api/fixed-deposits/%d" % deposit_id, headers=auth(token)).status_code == 404


# ---------------------------------------------------------------------------
# 图标素材库（icons_api）
# ---------------------------------------------------------------------------
def _tiny_png_base64():
    from PIL import Image

    buf = io.BytesIO()
    Image.new("RGBA", (1, 1), (255, 0, 0, 255)).save(buf, format="PNG")
    return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode()


def test_icons_upload_validation_without_writing_disk(client):
    make_user("icon@test.local")
    token = login(client, "icon@test.local")

    assert client.get("/api/icons", headers=auth(token)).status_code == 200
    assert client.get("/api/icons?all=1", headers=auth(token)).status_code == 403

    # 没有图片 / 非图片 MIME / 1×1 过小 → 400；超大字符串 → 413（都不落盘）
    assert client.post("/api/icons", json={}, headers=auth(token)).status_code == 400
    bad_mime = client.post(
        "/api/icons", json={"name": "x", "image": "QUJD", "mime": "text/plain"}, headers=auth(token)
    )
    assert bad_mime.status_code == 400
    tiny = client.post(
        "/api/icons", json={"name": "tiny", "image": _tiny_png_base64()}, headers=auth(token)
    )
    assert tiny.status_code == 400
    assert "太小" in tiny.get_json()["error"]
    too_big = client.post(
        "/api/icons", json={"name": "big", "image": "A" * (2 * 1024 * 1024 + 1)}, headers=auth(token)
    )
    assert too_big.status_code == 413

    # 用户图标覆盖接口
    icons = client.get("/api/user-icons", headers=auth(token))
    assert icons.status_code == 200
    assert isinstance(icons.get_json()["icons"], dict)
    assert client.put(
        "/api/user-icons", json={"kind": "category", "name": "餐饮", "icon_id": "abc"}, headers=auth(token)
    ).status_code == 400
    assert client.put(
        "/api/user-icons", json={"kind": "category", "name": "", "icon_id": 1}, headers=auth(token)
    ).status_code == 400
    assert client.put(
        "/api/user-icons", json={"kind": "category", "name": "餐饮", "icon_id": 999999}, headers=auth(token)
    ).status_code == 404
    assert client.delete("/api/user-icons?kind=category", headers=auth(token)).status_code == 400
    assert client.delete("/api/user-icons?kind=category&name=餐饮", headers=auth(token)).status_code == 200


# ---------------------------------------------------------------------------
# 通讯录（contacts_api）
# ---------------------------------------------------------------------------
def test_contacts_crud_and_conflicts(client):
    make_user("contact@test.local")
    token = login(client, "contact@test.local")

    assert client.get("/api/contacts", headers=auth(token)).get_json()["count"] == 0
    assert client.post("/api/contacts", json={"name": "王五"}, headers=auth(token)).status_code == 201
    assert client.post("/api/contacts", json={"name": "王五"}, headers=auth(token)).status_code == 409
    assert client.post(
        "/api/contacts", json={"name": "赵六", "phone": 138}, headers=auth(token)
    ).status_code == 400

    listed = client.get("/api/contacts", headers=auth(token)).get_json()
    assert listed["count"] == 1
    contact_id = listed["contacts"][0]["id"]

    updated = client.put(
        "/api/contacts/%d" % contact_id, json={"identity": "同事"}, headers=auth(token)
    )
    assert updated.status_code == 200, updated.get_json()
    assert updated.get_json()["identity"] == "同事"
    assert client.put(
        "/api/contacts/%d" % contact_id, json={"wechat": 123}, headers=auth(token)
    ).status_code == 400
    assert client.put(
        "/api/contacts/999999", json={"name": "无人"}, headers=auth(token)
    ).status_code == 404

    assert client.delete("/api/contacts/%d" % contact_id, headers=auth(token)).status_code == 200
    assert client.delete("/api/contacts/%d" % contact_id, headers=auth(token)).status_code == 404


# ---------------------------------------------------------------------------
# 权限边界：新蓝图路由必须仍然要求登录（沿用 app.py 的 before_request）
# ---------------------------------------------------------------------------
def test_new_blueprint_routes_require_auth(client):
    for method, path in [
        ("get", "/api/debts"),
        ("post", "/api/debts"),
        ("get", "/api/fixed-deposits"),
        ("post", "/api/fixed-deposits"),
        ("get", "/api/icons"),
        ("get", "/api/user-icons"),
        ("get", "/api/contacts"),
        ("post", "/api/contacts"),
    ]:
        resp = getattr(client, method)(path, json={})
        assert resp.status_code == 401, (method, path, resp.status_code)
