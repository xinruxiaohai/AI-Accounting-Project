"""v0.17 连接语义回归：每请求独立连接（测试期连接池已回退），事务语义不变。"""

import sqlite3

import database as db


def test_get_conn_returns_independent_connections():
    """每次 get_conn() 都是全新连接；关闭一条不影响另一条（正式版保持每请求独立连接）。"""
    c1 = db.get_conn()
    c2 = db.get_conn()
    try:
        assert c1 is not c2
        assert c1.execute("SELECT 1").fetchone()[0] == 1
        c1.close()
        # c1 关闭后 c2 仍可用，且不存在「连接被归还复用」的情况
        assert c2.execute("SELECT 1").fetchone()[0] == 1
        c3 = db.get_conn()
        try:
            assert c3 is not c2
        finally:
            c3.close()
    finally:
        c2.close()


def test_close_rolls_back_uncommitted_changes():
    conn = db.get_conn()
    try:
        conn.execute(
            "INSERT INTO users (id, email, password_hash, phone, nickname, created_at) "
            "VALUES (999, 'conn-rollback@example.com', 'x', '', 'conn', '2026-01-01 00:00:00')"
        )
        assert conn.in_transaction
    finally:
        conn.close()

    check = db.get_conn()
    try:
        row = check.execute("SELECT id FROM users WHERE id = 999").fetchone()
        assert row is None, "未 commit 的写入在 close() 后必须被回滚"
    finally:
        check.close()


def test_with_conn_commits():
    conn = db.get_conn()
    try:
        with conn:
            conn.execute(
                "INSERT INTO users (id, email, password_hash, phone, nickname, created_at) "
                "VALUES (998, 'conn-commit@example.com', 'x', '', 'conn', '2026-01-01 00:00:00')"
            )
    finally:
        conn.close()

    check = db.get_conn()
    try:
        row = check.execute("SELECT id FROM users WHERE id = 998").fetchone()
        assert row is not None and row["id"] == 998
        check.execute("DELETE FROM users WHERE id = 998")
        check.commit()
    finally:
        check.close()


def test_use_after_close_raises_programming_error():
    conn = db.get_conn()
    conn.close()
    raised = False
    try:
        conn.execute("SELECT 1")
    except sqlite3.ProgrammingError:
        raised = True
    assert raised, "关闭后的原生连接继续执行必须抛 ProgrammingError"


def test_records_api_limit_param(client):
    """v0.17：/api/records?limit=N 透传 SQL 层 LIMIT；不传仍返回全部。"""
    from conftest import auth, login, make_user

    user = make_user("conn-limit@example.com")
    token = login(client, "conn-limit@example.com")
    db.set_current_user(user["id"])
    for i in range(5):
        _, err = db.add_record(10 + i, "餐饮", "limit-%d" % i, "2026-12-0%d" % (i + 1), "现金", "expense")
        assert err is None, err

    full = client.get("/api/records", headers=auth(token)).get_json()
    assert full["count"] == 5
    limited = client.get("/api/records?limit=2", headers=auth(token)).get_json()
    assert limited["count"] == 2
    assert [r["note"] for r in limited["records"]] == ["limit-4", "limit-3"]
    bad = client.get("/api/records?limit=abc", headers=auth(token))
    assert bad.status_code == 400
    assert client.get("/api/records?limit=0", headers=auth(token)).get_json()["count"] == 5
    assert user["id"] > 0

def test_get_conn_applies_sqlite_pragmas():
    """原生连接仍套用 WAL / busy_timeout / Row 工厂，与 v0.16.61 起口径一致。"""
    conn = db.get_conn()
    try:
        assert conn.row_factory is sqlite3.Row
        assert str(conn.execute("PRAGMA journal_mode").fetchone()[0]).lower() == "wal"
        assert conn.execute("PRAGMA busy_timeout").fetchone()[0] == 5000
    finally:
        conn.close()
