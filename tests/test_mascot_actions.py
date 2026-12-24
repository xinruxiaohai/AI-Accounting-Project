"""v0.18 账小幽动作工具层 + Agent 路由回归测试（全 mock/本地库，不触外网）。"""

import datetime
import json
from unittest.mock import patch

import mascot_actions
import database as db
from conftest import auth, login, make_user


def _setup(client, email="mascot_agent@test.local"):
    user = make_user(email)
    token = login(client, email)
    db.set_current_user(user["id"])
    return user, token


def _add_expense(amount=25.0, note="午饭", category="餐饮"):
    rid, error = db.add_record(
        amount, category, note,
        datetime.date.today().isoformat() + " 12:00",
        account=db.DEFAULT_ACCOUNT, record_type="expense",
    )
    assert error is None, error
    return rid


# ---------------- 工具层：只读与草稿 ----------------

def test_add_record_returns_draft_without_writing(client):
    user, _ = _setup(client)
    res = mascot_actions.execute(user["id"], "add_record", {
        "amount": 25, "type": "expense", "category": "餐饮", "note": "午饭",
    })
    assert res["ok"] is True
    assert res["draft"]["amount"] == 25.0
    assert res["draft"]["category"] == "餐饮"
    assert res["refresh"] is False
    assert db.list_records() == []


def test_query_records_and_summary(client):
    user, _ = _setup(client)
    _add_expense(25.0, "午饭", "餐饮")
    _add_expense(10.0, "地铁", "交通")

    res = mascot_actions.execute(user["id"], "query_records", {"keyword": "午饭"})
    assert res["ok"] is True
    assert res["data"]["count"] == 1
    assert res["data"]["records"][0]["amount"] == 25.0

    res = mascot_actions.execute(user["id"], "get_summary", {"period": "this_month"})
    assert res["ok"] is True
    assert res["data"]["expense"] == 35.0
    assert res["data"]["counts"]["expense"] == 2


def test_list_tools(client):
    user, _ = _setup(client)
    for name in (
        "list_accounts", "list_categories", "list_budgets", "list_debts",
        "list_contacts", "list_investments", "list_recurring",
        "list_reimbursements", "list_fixed_deposits", "list_invoices",
    ):
        res = mascot_actions.execute(user["id"], name, {})
        assert res["ok"] is True, (name, res)


# ---------------- 工具层：直接生效 ----------------

def test_create_account_and_set_budget_direct(client):
    user, _ = _setup(client)
    res = mascot_actions.execute(user["id"], "create_account", {"name": "招商银行", "balance": 1000})
    assert res["ok"] is True and res["refresh"] is True
    names = [a["name"] for a in db.list_accounts()]
    assert "招商银行" in names

    res = mascot_actions.execute(user["id"], "set_budget", {"amount": 3000})
    assert res["ok"] is True and res["refresh"] is True
    period = datetime.date.today().strftime("%Y-%m")
    budgets = db.list_budgets(user["id"], period)
    assert any(b["scope"] == "total" and b["amount"] == 3000.0 for b in budgets)


def test_theme_and_navigate_ui_actions(client):
    user, _ = _setup(client)
    res = mascot_actions.execute(user["id"], "set_theme", {"mode": "dark"})
    assert res["ok"] is True
    assert res["ui"] == {"type": "theme", "mode": "dark"}

    res = mascot_actions.execute(user["id"], "navigate", {"page": "账单"})
    assert res["ok"] is True
    assert res["ui"] == {"type": "navigate", "page": "bills"}

    res = mascot_actions.execute(user["id"], "navigate", {"page": "不存在"})
    assert res["ok"] is False


def test_create_contact_and_debt(client):
    user, _ = _setup(client)
    # 给默认账户留足余额，避免借出校验失败
    db.adjust_account_balance(db.DEFAULT_ACCOUNT, 500, generate_record=False)
    res = mascot_actions.execute(user["id"], "create_debt", {
        "contact": "张三", "amount": 100, "debt_type": "lend",
    })
    assert res["ok"] is True, res
    contacts = [c["name"] for c in db.list_contacts()]
    assert "张三" in contacts
    debts = db.list_debts()
    assert len(debts) == 1 and debts[0]["amount"] == 100.0


# ---------------- 工具层：需确认 ----------------

def test_delete_record_requires_confirm_then_executes(client):
    user, _ = _setup(client)
    rid = _add_expense(25.0, "待删除")

    pending = mascot_actions.execute(user["id"], "delete_record", {"record_id": rid})
    assert pending["ok"] is True
    assert pending["needs_confirm"]["tool"] == "delete_record"
    assert pending["needs_confirm"]["params"] == {"record_id": rid}
    assert db.get_record(rid) is not None  # 未确认不落库

    done = mascot_actions.execute(
        user["id"], "delete_record", pending["needs_confirm"]["params"], force=True
    )
    assert done["ok"] is True and done["refresh"] is True
    assert db.get_record(rid) is None


def test_unsupported_tool_rejected(client):
    user, _ = _setup(client)
    res = mascot_actions.execute(user["id"], "change_password", {"password": "x"})
    assert res["ok"] is False


def test_action_endpoint_confirm_flow(client):
    user, token = _setup(client)
    rid = _add_expense(18.0, "接口删除")

    # 未登录 → 401
    resp = client.post("/api/mascot/action", json={"tool": "delete_record", "params": {"record_id": rid}})
    assert resp.status_code == 401

    # 非确认类工具 → 400
    resp = client.post(
        "/api/mascot/action",
        json={"tool": "add_record", "params": {"amount": 1}},
        headers=auth(token),
    )
    assert resp.status_code == 400

    # 确认类工具 → 200 且执行
    resp = client.post(
        "/api/mascot/action",
        json={"tool": "delete_record", "params": {"record_id": rid}},
        headers=auth(token),
    )
    assert resp.status_code == 200, resp.get_json()
    body = resp.get_json()
    assert body["ok"] is True and body["refresh"] is True
    assert db.get_record(rid) is None


# ---------------- Agent 路由（mock 模型工具调用） ----------------

def _sse_events(raw_text):
    events = []
    for block in raw_text.replace("\r\n", "\n").split("\n\n"):
        name = "message"
        data_lines = []
        for line in block.split("\n"):
            if line.startswith("event:"):
                name = line[6:].strip()
            elif line.startswith("data:"):
                data_lines.append(line[5:].strip())
        if data_lines:
            try:
                events.append((name, json.loads("\n".join(data_lines))))
            except ValueError:
                pass
    return events


def test_stream_agent_delete_record_emits_confirm(client):
    user, token = _setup(client, "mascot_s1@test.local")
    rid = _add_expense(30.0, "待确认删除")
    tool_call = {
        "content": "",
        "tool_calls": [{"id": "c1", "name": "delete_record", "arguments": json.dumps({"record_id": rid})}],
        "model": "glm-4.5-flash",
    }
    with patch("app.ai_service.is_configured", return_value=True), patch("app.ai_service.mascot_agent_chat", return_value=tool_call):
        resp = client.post(
            "/api/mascot/stream",
            json={"message": "帮我把这笔账删掉"},
            headers=auth(token),
        )
        raw = resp.data.decode("utf-8")
    assert resp.status_code == 200
    events = _sse_events(raw)
    names = [e[0] for e in events]
    assert "confirm" in names
    confirm = dict(events)["confirm"]
    assert confirm["tool"] == "delete_record"
    assert confirm["params"] == {"record_id": rid}
    assert db.get_record(rid) is not None  # 流式阶段不执行删除


def test_stream_agent_add_record_emits_draft(client):
    user, token = _setup(client, "mascot_s2@test.local")
    tool_call = {
        "content": "",
        "tool_calls": [{
            "id": "c1", "name": "add_record",
            "arguments": json.dumps({"amount": 12.5, "type": "expense", "category": "餐饮", "note": "早餐"}),
        }],
        "model": "glm-4.5-flash",
    }
    with patch("app.ai_service.is_configured", return_value=True), patch("app.ai_service.mascot_agent_chat", return_value=tool_call):
        resp = client.post(
            "/api/mascot/stream",
            json={"message": "记一笔早餐账"},
            headers=auth(token),
        )
        raw = resp.data.decode("utf-8")
    assert resp.status_code == 200
    events = _sse_events(raw)
    names = [e[0] for e in events]
    assert "draft" in names
    draft = dict(events)["draft"]
    assert draft["amount"] == 12.5
    assert draft["category"] == "餐饮"
    assert db.list_records() == []


def test_stream_agent_theme_tool_roundtrip(client):
    user, token = _setup(client, "mascot_s3@test.local")
    first = {
        "content": "",
        "tool_calls": [{"id": "c1", "name": "set_theme", "arguments": json.dumps({"mode": "dark"})}],
        "model": "glm-4.5-flash",
    }
    second = {"content": "已经切成深色模式啦", "tool_calls": [], "model": "glm-4.5-flash"}
    with patch("app.ai_service.is_configured", return_value=True), patch("app.ai_service.mascot_agent_chat", side_effect=[first, second]):
        resp = client.post(
            "/api/mascot/stream",
            json={"message": "切换成深色模式"},
            headers=auth(token),
        )
        raw = resp.data.decode("utf-8")
    assert resp.status_code == 200
    events = _sse_events(raw)
    names = [e[0] for e in events]
    assert "ui" in names
    ui = dict(events)["ui"]
    assert ui == {"type": "theme", "mode": "dark"}
    done = dict(events)["done"]
    assert "深色" in done["full"]


def test_legacy_chat_agent_returns_confirm(client):
    user, token = _setup(client, "mascot_s4@test.local")
    rid = _add_expense(9.0, "legacy删除")
    tool_call = {
        "content": "",
        "tool_calls": [{"id": "c1", "name": "delete_record", "arguments": json.dumps({"record_id": rid})}],
        "model": "glm-4.5-flash",
    }
    with patch("app.ai_service.is_configured", return_value=True), patch("app.ai_service.mascot_agent_chat", return_value=tool_call):
        resp = client.post(
            "/api/mascot/chat",
            json={"message": "删掉这笔账"},
            headers=auth(token),
        )
    assert resp.status_code == 200
    body = resp.get_json()
    assert body["confirm"]["tool"] == "delete_record"
    assert body["ui"] == []
    assert db.get_record(rid) is not None


# ---------------- 确定性快路径与"口头完成"纠正 ----------------

def test_quick_command_theme_and_navigate():
    assert mascot_actions.quick_command("切换成深色模式")["ui"] == {"type": "theme", "mode": "dark"}
    assert mascot_actions.quick_command("换成浅色主题")["ui"] == {"type": "theme", "mode": "light"}
    assert mascot_actions.quick_command("跟随系统")["ui"] == {"type": "theme", "mode": "system"}
    assert mascot_actions.quick_command("打开账单页")["ui"] == {"type": "navigate", "page": "bills"}
    assert mascot_actions.quick_command("去资产页")["ui"] == {"type": "navigate", "page": "assets"}
    # 问句 / 复合指令 / 普通聊天不命中
    assert mascot_actions.quick_command("怎么切换深色模式？") is None
    assert mascot_actions.quick_command("切换成深色模式然后记一笔午饭25") is None
    assert mascot_actions.quick_command("今天天气怎么样") is None


def test_stream_theme_quick_path_skips_model(client):
    user, token = _setup(client, "mascot_q1@test.local")
    with patch("app.ai_service.is_configured", return_value=True), patch(
        "app.ai_service.mascot_agent_chat", side_effect=AssertionError("quick path should not call model")
    ):
        resp = client.post(
            "/api/mascot/stream",
            json={"message": "切换成深色模式"},
            headers=auth(token),
        )
        raw = resp.data.decode("utf-8")
    assert resp.status_code == 200
    events = _sse_events(raw)
    assert dict(events)["ui"] == {"type": "theme", "mode": "dark"}
    assert "深色" in dict(events)["done"]["full"]


def test_stream_claim_without_tool_retries_and_executes(client):
    user, token = _setup(client, "mascot_q2@test.local")
    rid = _add_expense(11.0, "口头完成测试")
    fake_reply = {"content": "已经帮你删除了。", "tool_calls": [], "model": "glm-4.5-flash"}
    real_call = {
        "content": "",
        "tool_calls": [{"id": "c1", "name": "delete_record", "arguments": json.dumps({"record_id": rid})}],
        "model": "glm-4.5-flash",
    }
    with patch("app.ai_service.is_configured", return_value=True), patch(
        "app.ai_service.mascot_agent_chat", side_effect=[fake_reply, real_call]
    ) as mocked:
        resp = client.post(
            "/api/mascot/stream",
            json={"message": f"把编号 {rid} 的账单删掉"},
            headers=auth(token),
        )
        raw = resp.data.decode("utf-8")
    assert resp.status_code == 200
    assert mocked.call_count == 2  # 第一次口头完成 → 系统纠正 → 第二次补调工具
    events = _sse_events(raw)
    assert dict(events)["confirm"]["tool"] == "delete_record"
    assert db.get_record(rid) is not None


def test_stream_claim_without_tool_twice_never_lies(client):
    user, token = _setup(client, "mascot_q3@test.local")
    fake_reply = {"content": "已经帮你删除了。", "tool_calls": [], "model": "glm-4.5-flash"}
    with patch("app.ai_service.is_configured", return_value=True), patch(
        "app.ai_service.mascot_agent_chat", side_effect=[fake_reply, dict(fake_reply)]
    ) as mocked:
        resp = client.post(
            "/api/mascot/stream",
            json={"message": "把编号 999 的账单删掉"},
            headers=auth(token),
        )
        raw = resp.data.decode("utf-8")
    assert resp.status_code == 200
    assert mocked.call_count == 2
    events = _sse_events(raw)
    full = dict(events)["done"]["full"]
    assert "已经帮你删除" not in full
    assert "没能执行" in full


def test_query_records_amount_sort_defaults_to_expense(client):
    """v0.18.5：按金额排序且未传 type 时默认只看支出，转账/收入不混入。"""
    user, _ = _setup(client, "mascot_sort@test.local")
    today = datetime.date.today().isoformat() + " 12:00"
    rid, err = db.add_record(1000.0, "工资", "工资到账", today, account="现金", record_type="income")
    assert err is None, err
    rid, err = db.add_record(500.0, "转账", "转存", today, account="现金", record_type="transfer", to_account="微信")
    assert err is None, err
    _add_expense(25.0, "午饭", "餐饮")
    _add_expense(10.0, "地铁", "交通")

    res = mascot_actions.execute(user["id"], "query_records", {"sort": "amount_desc", "limit": 10})
    assert res["ok"] is True
    records = res["data"]["records"]
    assert [r["type"] for r in records] == ["expense", "expense"]
    assert [r["amount"] for r in records] == [25.0, 10.0]

    res = mascot_actions.execute(user["id"], "query_records", {"sort": "amount_desc", "type": "transfer"})
    assert res["ok"] is True
    assert [r["type"] for r in res["data"]["records"]] == ["transfer"]
    assert res["data"]["records"][0]["amount"] == 500.0
