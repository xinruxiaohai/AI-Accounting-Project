"""核心回归测试：在临时 SQLite 副本上跑，绝不碰生产 records.db。

设计纪律（与仓库 HANDOFF 红线一致）：
  * 在 import app 之前把 ZHZ_SQLITE_PATH 指向 pytest 临时目录里的**全新空库**；
    database.py / sqlalchemy_db.py 都在模块级读这个环境变量，顺序错了就会写到主库。
  * ZHZ_MIGRATION_BACKUP_DIR 也指向临时目录：即使新库为空，init_db 的迁移检测
    也可能生成备份，绝不能让它落到项目目录或生产备份目录。
  * 清掉 DB_URI / DATABASE_URL：防止开发机环境变量把测试引到 MySQL。
  * 置空 ZHIPU_API_KEY / MAIL_* 等：AI 与邮件相关测试全部 mock，绝不触外网。
  * 进程级模块只 import 一次；每个测试函数通过 fixture 清理业务表，保证互不污染。
"""

import os
import sys
from pathlib import Path

import pytest

# ---------------------------------------------------------------------------
# 关键：环境变量必须在 import app 之前设置好
# ---------------------------------------------------------------------------
_REPO_ROOT = Path(__file__).resolve().parents[1]
if str(_REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(_REPO_ROOT))

# 用一个固定的会话级临时目录，pytest 退出后自动回收；不使用生产库副本。
import tempfile

_TMP_ROOT = Path(tempfile.mkdtemp(prefix="zhz-tests-"))
_TMP_DB = _TMP_ROOT / "records.db"
_TMP_BACKUP = _TMP_ROOT / "db-backup"
_TMP_BACKUP.mkdir(parents=True, exist_ok=True)

os.environ["ZHZ_SQLITE_PATH"] = str(_TMP_DB)
os.environ["ZHZ_MIGRATION_BACKUP_DIR"] = str(_TMP_BACKUP)
# 固定测试密钥（>= 32 字节），让 JWT 在测试进程里可预测、可复现。
os.environ["JWT_SECRET"] = "test-only-jwt-secret-please-do-not-use-" + "0" * 16
os.environ["ADMIN_EMAIL"] = "admin@test.local"
os.environ["ADMIN_INITIAL_PASSWORD"] = "Admin@2026test"

# 断开一切外部依赖：本地测试库 + mock AI，绝不依赖真实网络 / API key / 邮件。
os.environ.pop("DB_URI", None)
os.environ.pop("DATABASE_URL", None)
os.environ["ZHIPU_API_KEY"] = ""
os.environ["MAIL_SERVER"] = ""
os.environ["MAIL_USER"] = ""
os.environ["MAIL_PASSWORD"] = ""
os.environ["CLOUD_STORAGE_TYPE"] = "local"
os.environ["XUNFEI_APP_ID"] = ""
os.environ["XUNFEI_API_KEY"] = ""
os.environ["XUNFEI_API_SECRET"] = ""

# 现在才 import：此时 database.DB_PATH / sqlalchemy_db.SQLITE_PATH 已经指向临时库。
import app as app_module  # noqa: E402
import database as db  # noqa: E402
import security as security_module  # noqa: E402

app = app_module.app
app.config.update(TESTING=True, WTF_CSRF_ENABLED=False)

# 断言：所有连接都指向临时库（防止将来有人改了 env 名字导致测试写主库）。
assert Path(db.DB_PATH).resolve() == _TMP_DB.resolve(), (
    "测试库路径错误：%s（生产库是 %s）" % (db.DB_PATH, _REPO_ROOT / "records.db")
)


@pytest.fixture(scope="session")
def client():
    """整个测试会话共用一个 Flask test client（app 是模块级单例）。"""
    return app.test_client()


def _reset_db():
    """每个测试前清空业务数据，只保留 init_db 建好的表结构。"""
    conn = db.get_conn()
    try:
        with conn:
            for table in (
                "records", "accounts", "categories", "users", "import_history",
                "email_verifications", "sync_meta", "sync_state", "contacts",
                "debts", "notifications", "budgets", "invoices", "fixed_deposits",
                "feedback", "ai_memories", "ai_correction_log", "login_devices",
                "login_failures", "tags", "record_tags", "home_cards", "goals",
                "subscriptions", "schedules", "user_theme", "user_icons",
                "temp_notices", "tips", "help", "icons", "user_feedback",
            ):
                try:
                    conn.execute("DELETE FROM %s" % table)
                except Exception:
                    # 某些表在旧 schema / 本测试用不到，忽略即可
                    pass
            # 还原 1 号管理员（多用户测试之外的基础身份）
            conn.execute(
                "INSERT OR REPLACE INTO users (id, email, password_hash, phone, nickname, created_at) "
                "VALUES (1, ?, ?, '', 'admin', datetime('now','localtime'))",
                (
                    os.environ["ADMIN_EMAIL"],
                    security_module.generate_password_hash(
                        os.environ["ADMIN_INITIAL_PASSWORD"]
                    ),
                ),
            )
    finally:
        conn.close()
    db.set_current_user(1)


def make_user(email, password="Test@2026"):
    """造一个普通用户：create_user + 默认账户 + 默认分类，返回 (user_dict, token)。

    注册接口需要邮箱验证码（依赖 SMTP），测试里直接走数据层造用户，
    再走真实 /api/auth/login 拿到 JWT，验证登录链路本身。
    """
    user, error = db.create_user(
        email, security_module.generate_password_hash(password)
    )
    assert error is None, error
    db.seed_default_accounts_for(user["id"])
    db.ensure_category_templates(user["id"])
    return user


def login(client, email, password="Test@2026"):
    """走真实登录接口拿 token；断言返回结构与密码哈希不外泄。"""
    resp = client.post(
        "/api/auth/login", json={"email": email, "password": password}
    )
    assert resp.status_code == 200, resp.get_json()
    body = resp.get_json()
    assert "token" in body and "password_hash" not in body["user"]
    return body["token"]


def auth(token):
    """构造 Authorization 头。"""
    return {"Authorization": "Bearer " + token}


@pytest.fixture(autouse=True)
def _clean_db():
    """每个测试自动重置临时库，避免测试间互相污染。"""
    _reset_db()
    yield
    db.set_current_user(1)
