"""v0.18+ 账小幽智能化增强回归：查询能力、新工具、批量确认、多步 Agent、日期锚点。"""

import datetime
import json
from unittest.mock import patch

import ai_service
import mascot_actions
import database as db
from conftest import auth, login, make_user


def _setup(client, email="mascot_smart@test.local"):
    user = make_user(email)
    token = login(client, email)
    db.set_current_user(user["id"])
    return user, token


def _add(amount=25.0, note="午饭", category="餐饮", day=None, rtype="expense", account=None):
    when = (day or datetime.date.today().isoformat()) + " 12:00"
    rid, error = db.add_record(
        amount, category, note, when,
        account=account or db.DEFAULT_ACCOUNT, record_type=rtype,
    )
    assert error is None, error
    return rid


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


# ---------------- 时间段解析与查询能力 ----------------

def test_period_range_aliases():
    today = datetime.date(2026, 12, 23)  # 周三
    assert mascot_actions._period_range("today", today)[:2] == ("2026-12-23", "2026-12-24")
    assert mascot_actions._period_range("yesterday", today)[:2] == ("2026-12-22", "2026-12-23")
    assert mascot_actions._period_range("this_week", today)[:2] == ("2026-12-21", "2026-12-28")
    assert mascot_actions._period_range("last_week", today)[:2] == ("2026-12-14", "2026-12-21")
    assert mascot_actions._period_range("last_month", today)[:2] == ("2026-11-01", "2026-12-01")
    assert mascot_actions._period_range("2026-11", today)[:2] == ("2026-11-01", "2026-12-01")
    assert mascot_actions._period_range("2026", today)[:2] == ("2026-01-01", "2027-01-01")
    assert mascot_actions._period_range("all", today)[:2] == ("", "")


def test_query_records_period_amount_sort_and_full_totals(client):
    user, _ = _setup(client, "mascot_smart_q1@test.local")
    last_month = (datetime.date.today().replace(day=1) - datetime.timedelta(days=1))
    # 上月 3 笔，本月 12 笔（用于验证 limit 截断时合计仍按全量算）
    _add(120.0, "上月外卖大餐", "餐饮", day=last_month.isoformat())
    _add(35.0, "上月外卖", "餐饮", day=last_month.isoformat())
    _add(50.0, "上月地铁", "交通", day=last_month.isoformat())
    for i in range(12):
        _add(10.0 + i, "本月午饭%d" % i, "餐饮")

    res = mascot_actions.execute(user["id"], "query_records", {"period": "last_month", "category": "餐饮"})
    assert res["ok"] is True, res
    data = res["data"]
    assert data["total_count"] == 2
    assert data["expense_total"] == 155.0
    # 默认按日期倒序
    assert data["records"][0]["date"] >= data["records"][1]["date"]

    res = mascot_actions.execute(user["id"], "query_records", {"period": "last_month", "min_amount": 100})
    assert res["data"]["total_count"] == 1
    assert res["data"]["records"][0]["amount"] == 120.0

    res = mascot_actions.execute(user["id"], "query_records", {"period": "last_month", "max_amount": 40})
    assert res["data"]["total_count"] == 1
    assert res["data"]["records"][0]["amount"] == 35.0

    res = mascot_actions.execute(user["id"], "query_records", {"limit": 5, "sort": "amount_desc"})
    data = res["data"]
    assert data["count"] == 5 and data["truncated"] is True
    assert data["total_count"] == 15
    assert data["expense_total"] == round(120 + 35 + 50 + sum(10 + i for i in range(12)), 2)
    assert data["records"][0]["amount"] == 120.0

    bad = mascot_actions.execute(user["id"], "query_records", {"period": "not-a-period"})
    assert bad["ok"] is False and "period" in bad["message"]
    bad = mascot_actions.execute(user["id"], "query_records", {"min_amount": 50, "max_amount": 10})
    assert bad["ok"] is False


def test_category_filter_includes_subcategories(client):
    user, _ = _setup(client, "mascot_smart_c1@test.local")
    last_month = (datetime.date.today().replace(day=1) - datetime.timedelta(days=1)).isoformat()
    _add(88.0, "上月外卖", "外卖", day=last_month)
    _add(20.0, "上月三餐", "三餐", day=last_month)
    _add(50.0, "上月地铁", "公交地铁", day=last_month)

    # 按一级分类「餐饮」筛选时，要包含子分类 外卖/三餐 的账单
    res = mascot_actions.execute(user["id"], "query_records", {"period": "last_month", "category": "餐饮"})
    assert res["ok"] is True
    assert res["data"]["total_count"] == 2 and res["data"]["expense_total"] == 108.0

    res = mascot_actions.execute(user["id"], "get_summary", {"period": "last_month", "category": "餐饮"})
    assert res["data"]["expense"] == 108.0 and res["data"]["counts"]["expense"] == 2

    res = mascot_actions.execute(user["id"], "query_records", {"period": "last_month", "category": "外卖"})
    assert res["data"]["total_count"] == 1 and res["data"]["records"][0]["amount"] == 88.0


def test_get_summary_period_category_and_range(client):
    user, _ = _setup(client, "mascot_smart_q2@test.local")
    last_month = datetime.date.today().replace(day=1) - datetime.timedelta(days=1)
    _add(80.0, "上月餐饮", "餐饮", day=last_month.isoformat())
    _add(20.0, "上月交通", "交通", day=last_month.isoformat())
    _add(30.0, "本月餐饮", "餐饮")

    res = mascot_actions.execute(user["id"], "get_summary", {"period": "last_month"})
    assert res["ok"] is True and res["data"]["expense"] == 100.0
    assert res["data"]["net"] == -100.0
    assert len(res["data"]["top_expense_categories"]) == 2

    res = mascot_actions.execute(user["id"], "get_summary", {"period": "last_month", "category": "餐饮"})
    assert res["data"]["expense"] == 80.0
    assert res["data"]["counts"]["expense"] == 1

    res = mascot_actions.execute(user["id"], "get_summary", {
        "start_date": last_month.isoformat(), "end_date": last_month.isoformat(),
    })
    assert res["data"]["expense"] == 100.0

    bad = mascot_actions.execute(user["id"], "get_summary", {"start_date": "2026-13-01"})
    assert bad["ok"] is False


# ---------------- 新工具：预算修改 / 周期账单 / 报销 / 批量修改 ----------------

def test_update_budget_confirm_then_force(client):
    user, _ = _setup(client, "mascot_smart_b1@test.local")
    assert mascot_actions.execute(user["id"], "set_budget", {"amount": 3000})["ok"] is True
    period = datetime.date.today().strftime("%Y-%m")
    budget = db.list_budgets(user["id"], period)[0]

    pending = mascot_actions.execute(user["id"], "update_budget", {"budget_id": budget["id"], "amount": 3500})
    assert pending["ok"] is True
    assert pending["needs_confirm"]["tool"] == "update_budget"
    assert pending["needs_confirm"]["params"] == {"budget_id": budget["id"], "amount": 3500.0}
    assert db.get_budget(user["id"], budget["id"])["amount"] == 3000.0

    done = mascot_actions.execute(
        user["id"], "update_budget", pending["needs_confirm"]["params"], force=True
    )
    assert done["ok"] is True and done["refresh"] is True
    assert db.get_budget(user["id"], budget["id"])["amount"] == 3500.0


def test_create_and_delete_recurring(client):
    user, _ = _setup(client, "mascot_smart_r1@test.local")
    res = mascot_actions.execute(user["id"], "create_recurring", {
        "name": "房租", "amount": 2500, "record_type": "expense",
        "day_of_month": 15, "category": "餐饮", "note": "每月房租",
    })
    assert res["ok"] is True and res["refresh"] is True, res
    templates = db.list_recurring_templates(user_id=user["id"])
    assert len(templates) == 1 and templates[0]["name"] == "房租"
    tid = templates[0]["id"]

    listed = mascot_actions.execute(user["id"], "list_recurring", {})
    assert listed["data"]["templates"][0]["id"] == tid

    pending = mascot_actions.execute(user["id"], "delete_recurring", {"template_id": tid})
    assert pending["ok"] is True and pending["needs_confirm"]["tool"] == "delete_recurring"
    assert len(db.list_recurring_templates(user_id=user["id"])) == 1

    done = mascot_actions.execute(
        user["id"], "delete_recurring", pending["needs_confirm"]["params"], force=True
    )
    assert done["ok"] is True
    assert db.list_recurring_templates(user_id=user["id"]) == []


def test_batch_update_records_confirm_then_force(client):
    user, _ = _setup(client, "mascot_smart_bt@test.local")
    r1 = _add(120.0, "外卖一", "餐饮")
    r2 = _add(150.0, "外卖二", "餐饮")
    r3 = _add(30.0, "外卖三", "餐饮")

    pending = mascot_actions.execute(user["id"], "batch_update_records", {
        "record_ids": [r1, r2], "category": "交通", "note": "超100外卖",
    })
    assert pending["ok"] is True
    assert pending["needs_confirm"]["tool"] == "batch_update_records"
    assert pending["needs_confirm"]["params"]["record_ids"] == [r1, r2]
    assert db.get_record(r1)["category"] == "餐饮"  # 未确认不改

    done = mascot_actions.execute(
        user["id"], "batch_update_records", pending["needs_confirm"]["params"], force=True
    )
    assert done["ok"] is True and done["data"]["count"] == 2
    assert db.get_record(r1)["category"] == "交通" and db.get_record(r1)["note"] == "超100外卖"
    assert db.get_record(r2)["category"] == "交通"
    assert db.get_record(r3)["category"] == "餐饮"

    bad = mascot_actions.execute(user["id"], "batch_update_records", {"record_ids": [], "category": "交通"})
    assert bad["ok"] is False
    bad = mascot_actions.execute(user["id"], "batch_update_records", {"record_ids": [99999], "category": "交通"})
    assert bad["ok"] is False
    bad = mascot_actions.execute(user["id"], "batch_update_records", {"record_ids": [r1], "category": "不存在的分类"})
    assert bad["ok"] is False and "找不到分类" in bad["message"]


def test_reimburse_record_confirm_then_force(client):
    user, _ = _setup(client, "mascot_smart_rb@test.local")
    contact, error = db.create_contact("公司财务")
    assert error is None, error
    rid = _add(200.0, "出差打车", "交通")
    ok, error = db.set_record_reimbursement(
        rid, True, contact_id=contact["id"], total_reimbursement=200, reimbursed_amount=0
    )
    assert ok and error is None, error
    before = db.get_statistics(user_id=user["id"])["balance_total"]

    pending = mascot_actions.execute(user["id"], "reimburse_record", {"record_id": rid, "account": "现金"})
    assert pending["ok"] is True and pending["needs_confirm"]["tool"] == "reimburse_record"
    assert db.get_record(rid)["reimbursed_amount"] == 0

    done = mascot_actions.execute(
        user["id"], "reimburse_record", pending["needs_confirm"]["params"], force=True
    )
    assert done["ok"] is True and done["refresh"] is True, done
    assert db.get_record(rid)["reimbursed_amount"] == 200.0
    assert db.get_statistics(user_id=user["id"])["balance_total"] == round(before + 200.0, 2)

    # 未开启报销的账单不能报销
    plain = _add(10.0, "普通支出", "餐饮")
    res = mascot_actions.execute(user["id"], "reimburse_record", {"record_id": plain})
    assert res["ok"] is False


def test_tool_specs_cover_new_tools_and_confirm_set():
    names = {spec["function"]["name"] for spec in mascot_actions.TOOL_SPECS}
    for name in ("update_budget", "create_recurring", "delete_recurring", "reimburse_record", "batch_update_records"):
        assert name in names
    for name in ("update_budget", "delete_recurring", "reimburse_record", "batch_update_records"):
        assert name in mascot_actions.CONFIRM_TOOLS


# ---------------- 日期锚点与失败反馈 ----------------

def test_mascot_messages_injects_current_date():
    messages = ai_service._mascot_messages("上个月外卖花了多少")
    date_msgs = [
        m["content"] for m in messages
        if m["role"] == "system" and m["content"].startswith("【当前日期】")
    ]
    assert len(date_msgs) == 1
    today = datetime.date.today()
    assert today.isoformat() in date_msgs[0]
    assert today.strftime("%Y-%m") in date_msgs[0]
    assert ai_service._mascot_date_message(datetime.datetime(2026, 12, 23).date())["content"].count("2026-11") == 1


def test_record_candidate_excludes_recurring_and_operations():
    import app as app_module
    assert app_module._mascot_record_candidate("记一笔午餐 25") is True
    assert app_module._mascot_record_candidate("昨天打车花了 18 块") is True
    assert app_module._mascot_record_candidate("新建一个周期账单，每月15号交房租2500") is False
    assert app_module._mascot_record_candidate("把上个月房租2500改成2000") is False
    assert app_module._mascot_record_candidate("先查一下最近一笔，然后把它改成 30 块") is False
    assert app_module._mascot_record_candidate("把本月餐饮预算设为 1500") is False


def test_facts_include_account_list(client):
    import app as app_module
    user, _ = _setup(client, "mascot_smart_f1@test.local")
    mascot_actions.execute(user["id"], "create_account", {"name": "招商银行", "balance": 1000})
    facts = app_module._mascot_facts(str(user["id"]))
    assert facts is not None
    assert "账户（共" in facts and "招商银行" in facts


def test_tool_failure_result_has_hint():
    payload = mascot_actions.result_for_model({"ok": False, "message": "找不到编号 999 的账单"})
    assert payload["ok"] is False
    assert "hint" in payload and "重试" in payload["hint"]
    ok_payload = mascot_actions.result_for_model({"ok": True, "message": "好了"})
    assert "hint" not in ok_payload


def test_result_for_model_trims_records_but_keeps_totals():
    records = [
        {"id": i, "date": "2026-12-01 12:00", "type": "expense", "amount": 10.0,
         "category": "餐饮", "account": "现金", "to_account": "", "note": "午饭"}
        for i in range(30)
    ]
    payload = mascot_actions.result_for_model({
        "ok": True, "message": "找到 30 笔",
        "data": {
            "count": 30, "total_count": 30, "expense_total": 300.0, "income_total": 0.0,
            "truncated": False, "records": records,
        },
    })
    assert isinstance(payload["data"], dict)
    assert payload["data"]["total_count"] == 30
    assert payload["data"]["expense_total"] == 300.0
    assert payload["data"]["truncated"] is True
    assert 0 < len(payload["data"]["records"]) < 30
    assert payload["data"]["count"] == len(payload["data"]["records"])


# ---------------- Agent 多步 / 错误回传 ----------------

def test_stream_agent_multistep_query_then_update_confirm(client):
    user, token = _setup(client, "mascot_smart_a1@test.local")
    rid = _add(25.0, "午饭")
    first = {
        "content": "我先查一下最近一笔。",
        "tool_calls": [{"id": "c1", "name": "query_records", "arguments": json.dumps({"limit": 1})}],
        "model": "glm-4.5-flash",
    }
    second = {
        "content": "",
        "tool_calls": [{"id": "c2", "name": "update_record", "arguments": json.dumps({"record_id": rid, "amount": 30})}],
        "model": "glm-4.5-flash",
    }
    with patch("app.ai_service.is_configured", return_value=True), patch(
        "app.ai_service.mascot_agent_chat", side_effect=[first, second]
    ) as mocked:
        resp = client.post(
            "/api/mascot/stream",
            json={"message": "先查一下最近一笔，然后把它改成 30 块"},
            headers=auth(token),
        )
        raw = resp.data.decode("utf-8")
    assert resp.status_code == 200
    assert mocked.call_count == 2
    # 第二次调用时，模型能看到第一次查询结果里的 record id
    second_messages = mocked.call_args_list[1][0][0]
    tool_msgs = [m for m in second_messages if m.get("role") == "tool"]
    assert tool_msgs and str(rid) in tool_msgs[0]["content"]
    events = _sse_events(raw)
    confirm = dict(events)["confirm"]
    assert confirm["tool"] == "update_record"
    assert confirm["params"] == {"record_id": rid, "amount": 30.0}
    assert "确认" in dict(events)["done"]["full"]
    assert db.get_record(rid)["amount"] == 25.0  # 未确认不改


def test_stream_agent_tool_error_fed_back_to_model(client):
    user, token = _setup(client, "mascot_smart_a2@test.local")
    first = {
        "content": "",
        "tool_calls": [{"id": "c1", "name": "delete_record", "arguments": json.dumps({"record_id": 99999})}],
        "model": "glm-4.5-flash",
    }
    second = {"content": "没找到编号 99999 的账单，是不是记错编号了？", "tool_calls": [], "model": "glm-4.5-flash"}
    with patch("app.ai_service.is_configured", return_value=True), patch(
        "app.ai_service.mascot_agent_chat", side_effect=[first, second]
    ) as mocked:
        resp = client.post(
            "/api/mascot/stream",
            json={"message": "把编号 99999 的账单删掉"},
            headers=auth(token),
        )
        raw = resp.data.decode("utf-8")
    assert resp.status_code == 200
    assert mocked.call_count == 2
    tool_msg = [m for m in mocked.call_args_list[1][0][0] if m.get("role") == "tool"][0]
    payload = json.loads(tool_msg["content"])
    assert payload["ok"] is False
    assert "99999" in payload["message"]
    assert "hint" in payload
    events = _sse_events(raw)
    assert "confirm" not in [e[0] for e in events]
    assert "99999" in dict(events)["done"]["full"]


# ---------------- v0.18.1：日程工具 / 工具裁剪 / 分流 / 寒暄快回 ----------------

def test_schedule_tools_crud(client):
    user, _ = _setup(client, "mascot_smart_sched@test.local")
    res = mascot_actions.execute(user["id"], "create_schedule", {"title": "高数期末考试", "date": "2026-12-27"})
    assert res["ok"] is True and res["refresh"] is True
    sched = res["data"]["schedule"]
    sid = sched["id"]
    assert sched["time"] == "09:00" and sched["date"] == "2026-12-27"

    res = mascot_actions.execute(user["id"], "list_schedules", {"date": "2026-12-27"})
    assert res["ok"] is True
    assert "高数期末考试" in [x["title"] for x in res["data"]["schedules"]]

    res = mascot_actions.execute(user["id"], "update_schedule", {"schedule_id": sid, "time": "14:30"})
    assert res["ok"] is True and res["needs_confirm"]["tool"] == "update_schedule"
    res = mascot_actions.execute(user["id"], "update_schedule", {"schedule_id": sid, "time": "14:30"}, force=True)
    assert res["ok"] is True and res["data"]["schedule"]["time"] == "14:30"

    res = mascot_actions.execute(user["id"], "delete_schedule", {"schedule_id": sid})
    assert res["ok"] is True and res["needs_confirm"]["tool"] == "delete_schedule"
    res = mascot_actions.execute(user["id"], "delete_schedule", {"schedule_id": sid}, force=True)
    assert res["ok"] is True
    left = mascot_actions.execute(user["id"], "list_schedules", {"date": "2026-12-27"})
    assert "高数期末考试" not in [x["title"] for x in left["data"]["schedules"]]


def test_create_schedule_validation(client):
    user, _ = _setup(client, "mascot_smart_sched2@test.local")
    assert mascot_actions.execute(user["id"], "create_schedule", {"title": "x", "date": "2026-13-99"})["ok"] is False
    assert mascot_actions.execute(user["id"], "create_schedule", {"title": "x", "date": "2026-12-27", "time": "25:00"})["ok"] is False
    assert mascot_actions.execute(user["id"], "create_schedule", {"title": "", "date": "2026-12-27"})["ok"] is False


def test_select_tools_narrows_and_falls_back():
    sched = [t["function"]["name"] for t in mascot_actions.select_tools("帮我添加12月27日高数期末考的日程")]
    assert "create_schedule" in sched and "set_budget" not in sched
    budget = [t["function"]["name"] for t in mascot_actions.select_tools("把本月餐饮预算设为1500")]
    assert "set_budget" in budget and "create_schedule" not in budget
    delete = [t["function"]["name"] for t in mascot_actions.select_tools("把最近一笔删掉")]
    assert "delete_record" in delete and "create_schedule" not in delete
    # 没有命中任何业务组 → 返回全量，保证能力不缩水
    assert len(mascot_actions.select_tools("随便聊聊")) == len(mascot_actions.TOOL_SPECS)


def test_agent_routing_and_quick_smalltalk():
    import app as app_module

    assert app_module._mascot_needs_agent("帮我添加12月27日高数期末考的日程")
    assert app_module._mascot_needs_agent("把最近一笔删掉")
    # v0.18.3：简单时间段收支查询走确定性快路径（也是 Agent 入口），纯聊天仍不进 Agent
    assert app_module._mascot_needs_agent("本月支出多少")
    assert not app_module._mascot_needs_agent("今天过得怎么样")
    assert not app_module._mascot_needs_agent("给我讲个故事")
    assert app_module._mascot_quick_smalltalk("你好") and "账小幽" in app_module._mascot_quick_smalltalk("你好？")
    assert app_module._mascot_quick_smalltalk("谢谢") is not None
    assert app_module._mascot_quick_smalltalk("在吗？") is not None
    assert app_module._mascot_quick_smalltalk("本月支出多少") is None


def test_stream_smalltalk_fast_path_skips_model(client):
    user, token = _setup(client, "mascot_smart_hello@test.local")
    with patch("app.ai_service.is_configured", return_value=True), patch(
        "app.ai_service.mascot_agent_chat", side_effect=AssertionError("should not call model")
    ), patch(
        "app.ai_service.mascot_chat_stream", side_effect=AssertionError("should not call model")
    ):
        resp = client.post("/api/mascot/stream", json={"message": "你好"}, headers=auth(token))
        raw = resp.data.decode("utf-8")
    assert resp.status_code == 200
    events = _sse_events(raw)
    assert dict(events)["done"]["full"].startswith("你好呀")
    assert "".join(p.get("text", "") for n, p in events if n == "delta").startswith("你好呀")


def test_stream_schedule_request_uses_narrowed_tools(client):
    user, token = _setup(client, "mascot_smart_sched3@test.local")
    future = datetime.date.today() + datetime.timedelta(days=35)
    # 「重复每年」不在确定性快路径里（快路径只处理一次性日程），确保这一轮真的走模型
    message = "帮我把%d月%d日的高数期末考加到日程里，重复每年" % (future.month, future.day)
    assert mascot_actions.quick_schedule(message) is None
    reply = {"content": "", "tool_calls": [{
        "id": "c1", "name": "create_schedule",
        "arguments": json.dumps({"title": "高数期末考试", "date": future.isoformat()}),
    }], "model": "glm-4.5-flash"}
    second = {"content": "已添加高数期末考试日程。", "tool_calls": [], "model": "glm-4.5-flash"}
    with patch("app.ai_service.is_configured", return_value=True), patch(
        "app.ai_service.mascot_agent_chat", side_effect=[reply, second]
    ) as mocked:
        resp = client.post(
            "/api/mascot/stream",
            json={"message": message},
            headers=auth(token),
        )
        raw = resp.data.decode("utf-8")
    assert resp.status_code == 200
    tools_sent = mocked.call_args_list[0][1].get("tools") or mocked.call_args_list[0][0][1]
    names = [t["function"]["name"] for t in tools_sent]
    assert "create_schedule" in names and "set_budget" not in names
    assert len(names) < len(mascot_actions.TOOL_SPECS)
    events = _sse_events(raw)
    assert dict(events)["done"]["refresh"] is True
    found = mascot_actions.execute(user["id"], "list_schedules", {"date": future.isoformat()})
    assert "高数期末考试" in [x["title"] for x in found["data"]["schedules"]]


# ---------------- v0.18.2：日程日期年份推断与兜底 ----------------

def test_date_anchor_has_year_inference_rule():
    msg = ai_service._mascot_date_message(datetime.date(2026, 12, 23))
    text = msg["content"]
    assert "2026-12-23" in text
    assert "今年 2026 年，明年 2027 年" in text
    assert "没说年份" in text and "明年" in text


def test_infer_future_schedule_date_shifts_past_month_day_to_next_year():
    today = datetime.date.today()
    past = today - datetime.timedelta(days=45)
    wrong_year = "%04d-%02d-%02d" % (today.year, past.month, past.day)
    fixed = mascot_actions._infer_future_schedule_date(wrong_year, "帮我设置%d月%d日放假的日程" % (past.month, past.day))
    expect_year = today.year + (1 if past < today.replace(month=1, day=1) or wrong_year < today.isoformat() else 0)
    assert fixed == "%04d-%02d-%02d" % (expect_year, past.month, past.day)
    assert fixed >= today.isoformat()


def test_infer_future_schedule_date_respects_explicit_year_and_future():
    today = datetime.date.today()
    future = (today + datetime.timedelta(days=10)).isoformat()
    assert mascot_actions._infer_future_schedule_date(future, "下个月十号开会") == future
    # 用户明确说了年份 / 去年，不能擅自改
    past_explicit = "2025-01-08"
    assert mascot_actions._infer_future_schedule_date(past_explicit, "帮我补一个2025年1月8日的日程") == past_explicit
    assert mascot_actions._infer_future_schedule_date(past_explicit, "补记去年1月8日的日程") == past_explicit
    # 非日期原样返回，交给正常校验报错
    assert mascot_actions._infer_future_schedule_date("明天", "明天开会") == "明天"


def test_create_schedule_tool_with_past_month_day_user_text_lands_next_year(client):
    user, _ = _setup(client, "mascot_sched_year@test.local")
    today = datetime.date.today()
    past = today - datetime.timedelta(days=45)
    wrong = "%04d-%02d-%02d" % (today.year, past.month, past.day)
    if wrong >= today.isoformat():
        return  # 极端边界（1 月初）跳过
    res = mascot_actions.execute(
        user["id"], "create_schedule",
        {"title": "放假", "date": wrong},
        user_text="帮我设置%d月%d日放假的日程" % (past.month, past.day),
    )
    assert res["ok"] is True
    sched = res["data"]["schedule"]
    assert sched["date"] == "%04d-%02d-%02d" % (today.year + 1, past.month, past.day)
    assert sched["date"] >= today.isoformat()
    # 明确写了年份时不纠正
    res2 = mascot_actions.execute(
        user["id"], "create_schedule",
        {"title": "去年的事", "date": wrong},
        user_text="补一个%d年%d月%d日的日程" % (today.year, past.month, past.day),
    )
    assert res2["ok"] is True and res2["data"]["schedule"]["date"] == wrong


def test_stream_schedule_quick_path_skips_model_entirely(client):
    user, token = _setup(client, "mascot_sched_fast@test.local")
    future = datetime.date.today() + datetime.timedelta(days=30)
    with patch("app.ai_service.is_configured", return_value=True), patch(
        "app.ai_service.mascot_agent_chat"
    ) as mocked:
        resp = client.post(
            "/api/mascot/stream",
            json={"message": "帮我设置%d月%d日放假的日程" % (future.month, future.day)},
            headers=auth(token),
        )
        raw = resp.data.decode("utf-8")
    assert resp.status_code == 200
    # v0.18.3：确定性快路径直接落库，完全不调模型（0 延迟，日期/时间不会被模型说错）
    assert mocked.call_count == 0
    done = dict(_sse_events(raw))["done"]
    assert "放假" in done["full"] and future.isoformat() in done["full"]
    assert "09:00" in done["full"]
    assert done["refresh"] is True
    found = mascot_actions.execute(user["id"], "list_schedules", {"date": future.isoformat()})
    assert "放假" in [x["title"] for x in found["data"]["schedules"]]


def test_stream_schedule_create_short_circuits_second_model_round(client):
    user, token = _setup(client, "mascot_sched_fast2@test.local")
    future = datetime.date.today() + datetime.timedelta(days=31)
    reply = {"content": "", "tool_calls": [{
        "id": "c1", "name": "create_schedule",
        "arguments": json.dumps({"title": "放假", "date": future.isoformat()}),
    }], "model": "glm-4.5-flash"}
    with patch("app.ai_service.is_configured", return_value=True), patch(
        "app.ai_service.mascot_agent_chat", return_value=reply
    ) as mocked:
        resp = client.post(
            "/api/mascot/stream",
            json={"message": "帮我把%d月%d日的放假加到日程里，重复每年" % (future.month, future.day)},
            headers=auth(token),
        )
        raw = resp.data.decode("utf-8")
    assert resp.status_code == 200
    # 走模型的写操作成功 → 工具结果直接收尾，只调一次模型（不再等第二轮生成）
    assert mocked.call_count == 1
    done = dict(_sse_events(raw))["done"]
    assert "放假" in done["full"] and future.isoformat() in done["full"]
    assert done["refresh"] is True
    found = mascot_actions.execute(user["id"], "list_schedules", {"date": future.isoformat()})
    assert "放假" in [x["title"] for x in found["data"]["schedules"]]


# ---------------- v0.18.3：日程确定性快路径 + 口语金额归一 + 截图预处理 ----------------

def test_quick_schedule_parses_title_date_time():
    today = datetime.date(2026, 12, 23)  # 周三
    q = mascot_actions.quick_schedule("帮我设置1月8日放假的日程", today)
    assert q["tool"] == "create_schedule"
    assert q["args"] == {"title": "放假", "date": "2027-01-08", "time": "09:00", "repeat": "none"}

    q = mascot_actions.quick_schedule("1月8日放假提醒我", today)
    assert q["args"]["title"] == "放假" and q["args"]["date"] == "2027-01-08"

    q = mascot_actions.quick_schedule("明天下午3点开会", today)
    assert q["args"] == {"title": "开会", "date": "2026-12-24", "time": "15:00", "repeat": "none"}

    q = mascot_actions.quick_schedule("帮我添加一个12月27日高数期末考的日程", today)
    assert q["args"]["title"] == "高数期末考" and q["args"]["date"] == "2026-12-27"

    q = mascot_actions.quick_schedule("下周三下午两点牙科复诊", today)
    assert q["args"] == {"title": "牙科复诊", "date": "2026-12-30", "time": "14:00", "repeat": "none"}

    q = mascot_actions.quick_schedule("12月25日晚上7点半聚餐", today)
    assert q["args"]["time"] == "19:30" and q["args"]["title"] == "聚餐"

    q = mascot_actions.quick_schedule("提醒我明天下午两点半去牙科复诊", today)
    assert q["args"]["time"] == "14:30" and q["args"]["title"] == "去牙科复诊"


def test_quick_schedule_rejects_non_schedule_and_ambiguous():
    today = datetime.date(2026, 12, 23)
    for text in (
        "帮我记一下明天打车花了30",
        "删除1月8日的日程",
        "1月8日有什么日程",
        "明天下午3点买菜花了20",
        "每月15号交房租提醒我",
        "帮我查一下明天的日程",
        "明天要交房租吗",
        "设置个明天早上8点的闹钟",
    ):
        assert mascot_actions.quick_schedule(text, today) is None, text


def test_normalize_spoken_amounts_cases():
    assert ai_service.normalize_spoken_amounts("昨天打车花了三十块五") == "昨天打车花了30.5块"
    assert ai_service.normalize_spoken_amounts("午饭一百二十块") == "午饭120块"
    assert ai_service.normalize_spoken_amounts("奶茶两块八") == "奶茶2.8块"
    assert ai_service.normalize_spoken_amounts("工资1万块") == "工资10000块"
    assert ai_service.normalize_spoken_amounts("1万2千块") == "12000块"
    assert ai_service.normalize_spoken_amounts("30块5") == "30.5块"
    assert ai_service.normalize_spoken_amounts("午饭30块5") == "午饭30.5块"
    assert ai_service.normalize_spoken_amounts("午饭30块五") == "午饭30.5块"
    assert ai_service.normalize_spoken_amounts("12块5毛") == "12.5块"
    assert ai_service.normalize_spoken_amounts("买了两块蛋糕15元") == "买了2块蛋糕15元"
    assert ai_service.normalize_spoken_amounts("花了 30 元") == "花了 30元"
    assert ai_service.normalize_spoken_amounts("") == ""


def test_quick_query_spending_summary(client):
    user, token = _setup(client, "mascot_quickq@test.local")
    today = datetime.date.today()
    _add(30.0, note="外卖", category="餐饮", day=today.isoformat())
    _add(20.0, note="打车", category="交通", day=today.isoformat())
    q = mascot_actions.quick_query(user["id"], "今天花了多少")
    assert q is not None
    assert "2 笔" in q["reply"] and "50.00" in q["reply"]
    q2 = mascot_actions.quick_query(user["id"], "今天外卖花了多少")
    assert q2 is not None and "30.00" in q2["reply"]
    # 不命中（带分析诉求）交回模型
    assert mascot_actions.quick_query(user["id"], "上个月预算还剩多少") is None
    with patch("app.ai_service.is_configured", return_value=True), patch(
        "app.ai_service.mascot_agent_chat"
    ) as mocked:
        resp = client.post(
            "/api/mascot/stream",
            json={"message": "今天花了多少"},
            headers=auth(token),
        )
        raw = resp.data.decode("utf-8")
    assert resp.status_code == 200
    assert mocked.call_count == 0
    done = dict(_sse_events(raw))["done"]
    assert "50.00" in done["full"]


def test_prepare_vision_image_downscales_large_screenshot():
    import base64
    import io
    import os

    try:
        from PIL import Image
    except Exception:
        return
    # 用满屏随机噪声模拟「大体积截图」（PNG 很大、JPEG 更小），触发压缩+缩图路径
    image = Image.frombytes("RGB", (2400, 1080), os.urandom(2400 * 1080 * 3))
    buffer = io.BytesIO()
    image.save(buffer, format="PNG")
    raw = buffer.getvalue()
    b64 = base64.b64encode(raw).decode("ascii")
    out_b64, out_mime = ai_service._prepare_vision_image(raw, "image/png", b64)
    assert out_mime == "image/jpeg"
    out_raw = base64.b64decode(out_b64)
    assert len(out_raw) < len(raw)
    decoded = Image.open(io.BytesIO(out_raw))
    assert max(decoded.size) <= ai_service.VISION_INPUT_MAX_SIDE

    # 小图原样返回
    small = io.BytesIO()
    Image.new("RGB", (400, 300), (255, 255, 255)).save(small, format="PNG")
    small_raw = small.getvalue()
    small_b64 = base64.b64encode(small_raw).decode("ascii")
    same_b64, same_mime = ai_service._prepare_vision_image(small_raw, "image/png", small_b64)
    assert same_b64 == small_b64 and same_mime == "image/png"


def test_stream_schedule_past_date_without_year_lands_next_year(client):
    user, token = _setup(client, "mascot_sched_year2@test.local")
    today = datetime.date.today()
    past = today - datetime.timedelta(days=45)
    wrong = "%04d-%02d-%02d" % (today.year, past.month, past.day)
    if wrong >= today.isoformat():
        return
    reply = {"content": "", "tool_calls": [{
        "id": "c1", "name": "create_schedule",
        "arguments": json.dumps({"title": "放假", "date": wrong}),
    }], "model": "glm-4.5-flash"}
    with patch("app.ai_service.is_configured", return_value=True), patch(
        "app.ai_service.mascot_agent_chat", return_value=reply
    ):
        resp = client.post(
            "/api/mascot/stream",
            json={"message": "帮我设置%d月%d日放假的日程" % (past.month, past.day)},
            headers=auth(token),
        )
        raw = resp.data.decode("utf-8")
    assert resp.status_code == 200
    expect = "%04d-%02d-%02d" % (today.year + 1, past.month, past.day)
    done = dict(_sse_events(raw))["done"]
    assert expect in done["full"]
    found = mascot_actions.execute(user["id"], "list_schedules", {"date": expect})
    assert "放假" in [x["title"] for x in found["data"]["schedules"]]


def test_free_model_chain_prefers_newest_flash():
    """v0.18.4：默认文本模型优先 GLM-4.7-Flash（新一代免费），老免费模型只做降级兜底。"""
    import ai_service

    assert ai_service.TEXT_MODELS[0] == "glm-4.7-flash"
    assert "glm-4-flash" in ai_service.TEXT_MODELS
    assert ai_service.VISION_MODELS[0] == "glm-4.6v-flash"
    assert "glm-4v-flash" in ai_service.VISION_MODELS


def test_quick_record_intent_hits_simple_bookkeeping():
    """v0.18.4：简单记账短句确定性解析（0 模型延迟），字段与模型口径一致。"""
    import ai_service

    now = datetime.datetime(2026, 12, 23, 20, 15)
    accounts = ["现金", "微信零钱", "支付宝余额"]
    r = ai_service.quick_record_intent("午饭三十块五", now, accounts)
    assert r["action"] == "record" and r["type"] == "expense"
    assert r["amount"] == 30.5 and r["category"] == "餐饮"
    assert r["note"] == "午饭" and r["date"] == "2026-12-23 20:15"

    r = ai_service.quick_record_intent("昨天打车花了30", now, accounts)
    assert r["amount"] == 30.0 and r["category"] == "交通"
    assert r["date"] == "2026-12-22 00:00" and r["note"] == "打车"

    r = ai_service.quick_record_intent("超市买东西花了128.5，用微信零钱", now, accounts)
    assert r["amount"] == 128.5 and r["category"] == "购物"
    assert r["account"] == "微信零钱" and r["note"] == "超市买东西"

    r = ai_service.quick_record_intent("这个月工资收入8000元", now, accounts)
    assert r["type"] == "income" and r["amount"] == 8000.0
    assert r["category"] == "工资薪酬"

    r = ai_service.quick_record_intent("今天中午吃面花了18", now, accounts)
    assert r["category"] == "餐饮" and r["date"] == "2026-12-23 12:00"
    assert r["note"] == "吃面"


def test_quick_record_intent_rejects_complex_sentences():
    """借贷/转账/投资/报销/问句/多金额一律不接，交回模型。"""
    import ai_service

    now = datetime.datetime(2026, 12, 23, 20, 15)
    for text in (
        "借给小王20元",
        "从微信转入5000到天天基金",
        "帮同事小明代买咖啡30",
        "买入1000元易方达蓝筹",
        "添加小王，他是亲戚，电话13800000000",
        "这个月支出多少",
        "吃饭花了68块，还买了瓶水3块",
        "午饭",
        "30元",
        "工资到账8000元吗？",
    ):
        assert ai_service.quick_record_intent(text, now, ["现金"]) is None, text


def test_parse_intent_uses_quick_path_without_model():
    """命中快路径时完全不调 _chat；复杂句仍走 _chat。"""
    import ai_service

    now = datetime.datetime(2026, 12, 23, 20, 15)
    with patch("ai_service._chat") as mocked:
        r = ai_service.parse_intent("午饭三十块五", now=now, accounts=["现金"])
        assert r["amount"] == 30.5 and r["category"] == "餐饮"
        assert mocked.call_count == 0

        with patch.object(
            ai_service, "quick_record_intent", return_value=None
        ):
            with patch(
                "ai_service._chat",
                return_value={"action": "unknown", "confidence": 20},
            ) as mocked2:
                ai_service.parse_intent("随便聊聊", now=now)
                assert mocked2.call_count == 1


def test_create_completion_caps_primary_timeout_and_falls_back(monkeypatch):
    """v0.18.4：首选模型超时上限 10s，超时/失败立刻换备用模型（备用仍用原 timeout）。"""
    import types

    import ai_service

    seen = []

    class FakeCompletions:
        def __init__(self, timeout):
            self.timeout = timeout

        def create(self, **kwargs):
            seen.append((kwargs["model"], self.timeout))
            if kwargs["model"] == "glm-4.7-flash":
                raise RuntimeError("Request timed out.")
            return "completion-ok"

    class FakeClient:
        def __init__(self, timeout):
            self.timeout = timeout
            self.chat = types.SimpleNamespace(
                completions=FakeCompletions(timeout)
            )

    monkeypatch.setattr(ai_service, "_client", lambda timeout=20.0, max_retries=2: FakeClient(timeout))
    completion, model = ai_service._create_completion(
        [{"role": "user", "content": "hi"}],
        models=["glm-4.7-flash", "glm-4-flash"],
        timeout=20.0,
        max_retries=0,
    )
    assert completion == "completion-ok" and model == "glm-4-flash"
    assert seen[0] == ("glm-4.7-flash", 10.0)
    assert seen[1] == ("glm-4-flash", 20.0)


def test_quick_record_intent_evening_takeout():
    """v0.18.5：「晚上」归一为 19:00，外卖归餐饮，摘要只留「外卖」。"""
    import ai_service

    now = datetime.datetime(2026, 12, 23, 20, 15)
    r = ai_service.quick_record_intent("晚上外卖30块", now, ["现金"])
    assert r is not None
    assert r["type"] == "expense" and r["amount"] == 30.0
    assert r["category"] == "餐饮"
    assert r["date"] == "2026-12-23 19:00"
    assert r["note"] == "外卖"


def test_quick_record_intent_rejects_debt_and_repay():
    """v0.18.5：借贷/还款句走快路径必须返回 None，交回模型按借贷/还款处理。"""
    import ai_service

    now = datetime.datetime(2026, 12, 23, 20, 15)
    assert ai_service.quick_record_intent("还信用卡1000元", now, ["现金"]) is None
    assert ai_service.quick_record_intent("向小李借了100元", now, ["现金"]) is None


def test_quick_record_intent_bonus_category():
    """v0.18.5：收入分类拆细——奖金类归「奖金津贴」，工资类仍「工资薪酬」。"""
    import ai_service

    now = datetime.datetime(2026, 12, 23, 20, 15)
    r = ai_service.quick_record_intent("奖金5000元", now, ["现金"])
    assert r is not None
    assert r["type"] == "income" and r["amount"] == 5000.0
    assert r["category"] == "奖金津贴"

    r = ai_service.quick_record_intent("这个月工资收入8000元", now, ["现金"])
    assert r["type"] == "income" and r["category"] == "工资薪酬"
