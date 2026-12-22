"""v0.17 连接池回归：复用、归还回滚、关闭后不可用、池上限。"""

import sqlite3

import pytest

import database as db


def _raw(conn):
    return object.__getattribute__(conn, "_conn")


def test_pool_reuses_same_connection():
    c1 = db.get_conn()
    raw1 = _raw(c1)
    c1.execute("SELECT 1").fetchone()
    c1.close()

    c2 = db.get_conn()
    try:
        assert _raw(c2) is raw1, "关闭后的连接应归还连接池并被下一次 get_conn 复用"
    finally:
        c2.close()


def test_close_rolls_back_uncommitted_changes():
    conn = db.get_conn()
    try:
        conn.execute(
            "INSERT INTO users (id, email, password_hash, phone, nickname, created_at) "
            "VALUES (999, 'pool-rollback@example.com', 'x', '', 'pool', '2026-01-01 00:00:00')"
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


def test_with_conn_commits_and_releases():
    conn = db.get_conn()
    try:
        with conn:
            conn.execute(
                "INSERT INTO users (id, email, password_hash, phone, nickname, created_at) "
                "VALUES (998, 'pool-commit@example.com', 'x', '', 'pool', '2026-01-01 00:00:00')"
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
    with pytest.raises(sqlite3.ProgrammingError):
        conn.execute("SELECT 1")
    # 重复 close 幂等，不抛错
    conn.close()


def test_pool_is_bounded():
    held = [db.get_conn() for _ in range(db._CONN_POOL_MAX + 4)]
    for conn in held:
        conn.close()
    assert len(db._CONN_POOL) <= db._CONN_POOL_MAX


def test_records_api_limit_param(client):
    """v0.17：/api/records?limit=N 透传 SQL 层 LIMIT；不传仍返回全部。"""
    from conftest import auth, login, make_user

    user = make_user("pool-limit@example.com")
    token = login(client, "pool-limit@example.com")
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
