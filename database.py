import contextvars
import datetime
import difflib
import hashlib
import json
import os
import re
import shutil
import sqlite3
import tempfile
import threading
import time
from pathlib import Path

import sqlalchemy_db

# 数据库文件固定在 database.py 同目录下，这样不管从哪个目录启动 app.py 都找得到。
# ZHZ_SQLITE_PATH 是 v0.14.1 加的 QA 隔离开关：设了以后所有 SQLite 读写都走副本，
# 自动化测试绝不碰主库（与「测试须隔离运行」的工作纪律一致）。
DB_PATH = Path(
    os.getenv("ZHZ_SQLITE_PATH") or (Path(__file__).resolve().parent / "records.db")
).resolve()

# v0.13.1：迁移前的 DB 备份目录。**必须放在项目目录之外**（HANDOFF 红线：测试产物不进项目目录）。
# v0.15.3：改为按平台取默认值 + 支持 ZHZ_MIGRATION_BACKUP_DIR 覆盖。
# 原来写死 Windows 绝对路径，Linux 云端每次启动都会在 /opt/zhihuizhang 下建一个
# 字面量目录，备份实际落不进去（等于云端一直没有迁移前备份）。
MIGRATION_BACKUP_DIR = Path(
    os.getenv("ZHZ_MIGRATION_BACKUP_DIR")
    or (
        "/opt/backups/db"
        if os.name == "posix"
        else str(Path(tempfile.gettempdir()) / "zhz-db-backup")
    )
)

# 本进程已做过的迁移备份文件路径（避免重复 init_db 时堆出一串同样的备份）
_MIGRATION_BACKUP_FILE = ""

# ---------------- 默认数据（缺了才补，不动已有数据） ----------------

# 两级分类种子：(一级分类, [二级分类...])
# v0.14.0：科学重构默认分类体系（替换 v0.13 及以前的「早餐/午餐/晚餐」「地铁/公交」等拍脑袋分组）。
# 「其他」必须保留：它是 DEFAULT_CATEGORY，脏分类清洗与老账单兜底都挂到它下面。
CATEGORY_SEEDS = [
    ("餐饮", ["三餐", "外卖", "零食饮料", "下馆子", "早餐", "夜宵", "水果生鲜"]),
    ("交通", ["公交地铁", "打车", "加油/停车", "过路费", "充电", "租车"]),
    ("购物", ["日用品", "衣服鞋包", "家居日用", "运动户外"]),
    ("居住", ["房租", "水电燃气", "物业", "房贷", "维修"]),
    ("娱乐", ["游戏", "电影", "演出展览", "密室桌游", "网吧"]),
    ("医疗", ["药品", "门诊挂号", "体检", "牙科", "眼科", "住院"]),
    ("教育", ["学费", "书籍", "培训课程", "考试报名", "文具"]),
    ("人情", ["红包", "送礼", "请客", "随礼"]),
    ("宠物", ["宠物食品", "宠物医疗", "宠物用品", "宠物美容", "宠物寄养"]),
    ("运动", ["健身", "运动装备", "场馆场地", "游泳", "球类"]),
    ("美容", ["护肤美妆", "理发", "医美", "美甲", "香水"]),
    ("数码", ["手机", "电脑", "影音配件", "平板", "耳机"]),
    ("汽车", ["保养维修", "洗车美容", "配件改装", "年检", "停车费", "车贷"]),
    ("通讯", ["话费", "宽带", "流量"]),
    ("订阅", ["会员订阅", "软件服务", "云存储", "音乐会员", "视频会员"]),
    ("旅行", ["机票酒店", "景点门票", "旅行团", "签证", "旅行装备"]),
    ("税费", ["个人所得税", "印花税", "其他税费", "增值税", "消费税"]),
    ("保险", ["意外保险", "车辆保险", "人寿保险", "健康保险", "家财险"]),
    ("母婴", ["奶粉辅食", "纸尿裤", "玩具早教", "产检", "月子中心", "儿童教育"]),
    ("办公", ["办公用品", "打印复印", "快递物流", "团建聚餐"]),
    ("家政", ["保洁", "搬家", "保姆月嫂", "家电维修"]),
    ("家装", ["装修", "家具", "家电", "建材"]),
    ("烟酒", ["香烟", "酒水", "茶叶"]),
    ("咖啡饮品", ["咖啡", "奶茶", "果汁饮品"]),
    ("金融", ["手续费", "利息支出", "还款", "投资亏损"]),
    ("捐赠", ["慈善捐赠", "公益"]),
    ("罚款", ["交通罚款", "违约金"]),
    ("收藏", ["潮玩手办", "邮票钱币", "艺术品"]),
    ("婚恋", ["婚礼", "彩礼", "婚戒"]),
    ("其他", []),
]

# v0.13 及以前由种子写进库、但 v0.14.0 新体系里已经不需要的默认分类名。
# 只在「没有任何账单引用」时才删除（有引用的保留，绝不为了好看丢真实数据）。
LEGACY_DEFAULT_CATEGORY_NAMES = frozenset(
    {
        "早餐",
        "午餐",
        "晚餐",
        "打车",
        "地铁",
        "公交",
        "加油",
        "服饰",
        "数码",
        "电影",
        "游戏",
        "旅游",
        "房租",
        "水电",
        "物业",
        # 旧收入分类（新体系用「工资薪酬」「退款/报销」「红包/礼金」）
        "工资",
        "红包",
        "利息",
        "退款",
    }
)

# 账户大类：只认这三种，前端用 <optgroup> 分组展示
ACCOUNT_GROUPS = ("资金账户", "储蓄账户", "投资账户")
DEFAULT_GROUP = "资金账户"

# 账户种子：(账户名, 大类)
# v0.14.0：按「资金 / 储蓄 / 投资」三层重排——资金账户放日常支付工具，
# 储蓄账户放银行卡，投资账户放证券/基金户，用户一眼能分清钱在哪一层。
ACCOUNT_SEEDS = [
    ("现金", "资金账户"),
    ("微信", "资金账户"),
    ("支付宝", "资金账户"),
    ("储蓄卡", "储蓄账户"),
    ("信用卡", "储蓄账户"),
    ("基金账户", "投资账户"),
    ("股票账户", "投资账户"),
]

DEFAULT_ACCOUNT = "现金"
DEFAULT_CATEGORY = "其他"

# 分类最多两级：一级 + 二级，二级下面不能再挂
MAX_CATEGORY_LEVEL = 2

# 账目类型：expense = 支出（余额减），income = 收入（余额加），
# transfer = 转账（转出账户减「金额 + 手续费」，转入账户加金额）
RECORD_TYPES = ("expense", "income", "transfer")
DEFAULT_TYPE = "expense"

# v0.16.21 账目来源白名单：manual=手动记账，ai_text/ai_voice/ai_shot=AI 文字/语音/截图。
# v0.16.24 新增 subscription=订阅自动扣款生成的账单（必须在白名单里，否则会被
# _normalize_record_source 静默打成 manual，审计时看不出这笔钱是谁扣的）。
# 前端据此决定是否显示「AI 纠错」按钮（manual / subscription 一律隐藏）；
# 与 ACCOUNT_TYPES 一样**不加 CHECK 约束**，避免「新库带约束 / 老库无约束」双形态。
RECORD_SOURCES = ("manual", "ai_text", "ai_voice", "ai_shot", "subscription")
DEFAULT_RECORD_SOURCE = "manual"


def _normalize_record_source(value):
    """来源白名单收口：任何非法 / 空值都落 manual，绝不把脏字符串写进库。"""
    return value if value in RECORD_SOURCES else DEFAULT_RECORD_SOURCE


def _normalize_exclude_flag(value):
    """exclude_from_stats 收口：只要不是显式真值就当 0（正常计入统计）。"""
    return 1 if value in (1, True, "1", "true", "True", "on") else 0

# 转账记录没有分类概念，category 固定存这个名字，列表里就显示成「转账」
TRANSFER_CATEGORY = "转账"

# 公式（比如 "15.5+20*2"）只做留存展示，不参与任何计算，长度限制防止存进一整段垃圾文本
MAX_FORMULA_LENGTH = 200

# ---------------- 投资体系（v0.13.3） ----------------

# 账户**功能类型**（与 group_name 的「展示分组」并存但不等价）：
#   normal      = 普通账户（走今天的流水列表）
#   investment  = 投资账户（资产页渲染投资看板，可建平台 / 持仓 / 定投）
# 列上加 NOT NULL DEFAULT 'normal'，取值由应用层白名单校验（设计 U2：不加 CHECK 约束，
# 否则「新库带 CHECK / 老库无 CHECK」会形成双形态，违反幂等迁移结构一致的纪律）。
ACCOUNT_TYPES = ("normal", "investment")
DEFAULT_ACCOUNT_TYPE = "normal"
INVESTMENT_ACCOUNT_TYPE = "investment"

# v0.16.24 账户类型（与上面「功能类型 type」正交，绝不复用同一列）：
#   normal            普通自有资金
#   credit            信贷账户：balance 存**负数欠款**，负余额自动复用现有负债逻辑
#   family            亲情账户：钱由赠卡方出，消耗只累加 used_this_month，不计净资产
ACCOUNT_KINDS = ("normal", "credit", "family")
DEFAULT_ACCOUNT_KIND = "normal"
FAMILY_DEFAULT_MONTHLY_LIMIT = 3000.0

# 持仓资产类型白名单；非法值一律回落 fund（不报错，避免 AI 乱吐词导致建仓失败）
# v0.13.3：补 `gold`（黄金）——黄金的计价单位（元/克、元/份）与基金份额差异大，
# 混在 fund 里会让看板的类型分布失真，用户也一直要求下拉里有「黄金」这一项。
INVEST_ASSET_TYPES = ("fund", "stock", "bond", "gold", "cash", "other")
DEFAULT_ASSET_TYPE = "fund"

# 投资平台默认名：每个投资账户至少有一个「默认」平台（迁移步 9 与 ensure_default_platform 补）
INVEST_PLATFORM_DEFAULT = "默认"

# 分类口径（设计 §8）：买入侧与清仓侧**不能共用同一个分类名**，因为
# uq_categories_user (user_id, COALESCE(parent_id,0), name) 不含 type，同名不同 type 会撞唯一约束。
# v0.13.3 决策 B 下 invest_buy **不写 records**，这两个常量只作为分类名留存与未来扩展用，
# 但常量必须保留：AI / 导入 / 未来的 CSV 都按它对齐名字，杜绝各处硬编码字符串。
INVEST_BUY_CATEGORY = "投资买入"
INVEST_REFUND_CATEGORY = "投资理财"

# 定投频率与状态白名单（本期只落库 + 展示，不自动生成任何账目，设计 §1.2 第 3 条）
DCA_FREQUENCIES = ("weekly", "biweekly", "monthly", "quarterly")
DCA_STATUSES = ("active", "paused")
DEFAULT_DCA_FREQUENCY = "monthly"
DEFAULT_DCA_STATUS = "active"

# 名称长度上限：平台名 20 字（设计 §3.7 #4），标的名 40 字
MAX_PLATFORM_NAME_LENGTH = 20
MAX_HOLDING_NAME_LENGTH = 40


class RecordError(Exception):
    """写账目时的业务校验失败（转账余额不足、转出转入账户相同等）。

    add_record / update_record 内部抛它，`with conn:` 会自动回滚整个事务，
    外层捕获后转成 400，保证「要么全成功、要么什么都没发生」。
    """


# ---------------- 原生 sqlite3 连接池（v0.17） ----------------
# 背景：每次 get_conn() 新建连接后，第一条真正访问数据库的语句要重新打开
# records.db、读 schema 与 WAL 索引，实测线上 Linux 约 1.4ms / Windows 约 4.4ms；
# 而一个 API 请求（访问密码检查 + JWT 回表 + 业务查询）通常要开 3~5 条连接，
# 光连接开销就占掉 5~20ms。改为「用完归还、下次复用」的连接池后，复用一次
# 只要 0.01ms 量级，业务 SQL 一行不用改。
# 约束：
#   * 只作用于原生 sqlite3 分支；MySQL / SQLAlchemy 分支仍走 sqlalchemy_db.get_conn()；
#   * 业务代码照旧 conn.close()，这里拦截为「回滚未提交事务 + 归还连接池」，
#     未提交事务仍会被丢弃（与过去直接关连接的行为一致）；
#   * 连接用 check_same_thread=False 创建，但同一时刻只会被一个调用方租借，
#     跨线程复用是安全的（gunicorn gthread / Flask 线程池都适用）；
#   * 归还前校验连接所属 DB_PATH，切换数据库（测试/脚本）时自动丢弃旧连接。
_CONN_POOL = []
_CONN_POOL_LOCK = threading.Lock()
_CONN_POOL_MAX = 6


def _new_sqlite_conn():
    """新建一条原生 sqlite3 连接并套用 PRAGMA（只在连接池需要扩容时调用）。"""
    conn = sqlite3.connect(DB_PATH, timeout=5.0, check_same_thread=False)
    # 打开 row_factory 后，查询结果可以用 row["amount"] 按列名取，不用记下标
    conn.row_factory = sqlite3.Row
    # v0.16.61：SQLite 并发/卡顿优化（仅原生 sqlite3 分支；MySQL 走 sqlalchemy_db）。
    # WAL 让 4 个 gthread 线程「读不阻塞写、写不阻塞读」；synchronous=NORMAL
    # 在 WAL 下仍能保证进程崩溃不损坏库；busy_timeout 吸收瞬时写锁竞争；
    # temp_store=MEMORY / cache_size 让排序与聚合少落临时盘。全部幂等且失败不影响业务。
    try:
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA synchronous=NORMAL")
        conn.execute("PRAGMA busy_timeout=5000")
        conn.execute("PRAGMA temp_store=MEMORY")
        conn.execute("PRAGMA cache_size=-8000")
    except sqlite3.Error:
        pass
    return conn


def _close_raw_conn(conn):
    try:
        conn.close()
    except Exception:
        pass


class _PooledConnection:
    """v0.17：连接池租借凭据，接口与 sqlite3.Connection 保持一致。

    业务代码照旧 `conn = get_conn() … finally: conn.close()`：
    close() 回滚未提交事务后把连接还给池子，下个请求直接复用；
    其余属性 / 方法全部透传给底层连接，`with conn:` 的提交 / 回滚语义不变。
    已归还后再访问会像原生已关闭连接一样抛 ProgrammingError。
    """

    __slots__ = ("_conn", "_path", "_released")

    def __init__(self, conn, path):
        object.__setattr__(self, "_conn", conn)
        object.__setattr__(self, "_path", path)
        object.__setattr__(self, "_released", False)

    def __getattr__(self, name):
        if object.__getattribute__(self, "_released"):
            raise sqlite3.ProgrammingError("Cannot operate on a closed database.")
        return getattr(object.__getattribute__(self, "_conn"), name)

    def __setattr__(self, name, value):
        setattr(object.__getattribute__(self, "_conn"), name, value)

    def __enter__(self):
        if object.__getattribute__(self, "_released"):
            raise sqlite3.ProgrammingError("Cannot operate on a closed database.")
        # 与 sqlite3.Connection 一致：__enter__ 返回底层连接本身
        return object.__getattribute__(self, "_conn").__enter__()

    def __exit__(self, exc_type, exc_val, exc_tb):
        return object.__getattribute__(self, "_conn").__exit__(exc_type, exc_val, exc_tb)

    def close(self):
        if object.__getattribute__(self, "_released"):
            return
        object.__setattr__(self, "_released", True)
        _release_sqlite_conn(self)

    def __del__(self):
        # 兜底：调用方漏写 close() 时不能让底层连接一直占着
        try:
            if not object.__getattribute__(self, "_released"):
                object.__setattr__(self, "_released", True)
                _close_raw_conn(object.__getattribute__(self, "_conn"))
        except Exception:
            pass


def _release_sqlite_conn(wrapper):
    """归还连接：回滚未提交事务 → 路径一致且池未满则入池，否则真正关闭。"""
    raw = object.__getattribute__(wrapper, "_conn")
    try:
        if raw.in_transaction:
            raw.rollback()
    except Exception:
        _close_raw_conn(raw)
        return
    if object.__getattribute__(wrapper, "_path") != DB_PATH:
        _close_raw_conn(raw)
        return
    with _CONN_POOL_LOCK:
        if len(_CONN_POOL) < _CONN_POOL_MAX:
            _CONN_POOL.append(wrapper)
            return
    _close_raw_conn(raw)


def _acquire_sqlite_conn():
    """从池里取一条空闲连接；池空则新建。"""
    with _CONN_POOL_LOCK:
        while _CONN_POOL:
            wrapper = _CONN_POOL.pop()
            if object.__getattribute__(wrapper, "_path") != DB_PATH:
                _close_raw_conn(object.__getattribute__(wrapper, "_conn"))
                continue
            object.__setattr__(wrapper, "_released", False)
            return wrapper
    return _PooledConnection(_new_sqlite_conn(), DB_PATH)


def get_conn():
    """取一条数据库连接（原生 sqlite3 分支走进程内连接池，用完照旧 close()）。

    v0.14.1 商业化重构：连接层已交给 SQLAlchemy Engine 接管。
      * 配了 DB_URI（mysql+pymysql://…）→ 返回 SQLAlchemy 连接池驱动的
        sqlite3 语义连接（由 db_compat 完成 MySQL 方言翻译与 Row 模拟）；
      * 配了旧的 DB_ENGINE / DB_HOST → 返回 db_compat 的 MySQL 连接；
      * 两者都没配 → 返回原生 sqlite3 连接（v0.17 起由进程内连接池复用）。

    下面 6697 行业务 SQL 一条都不改：多用户隔离、平账/转账余额联动、分类迁移
    全部保持原样，这是「原有业务零破坏 + 表结构/外键/索引完全不变」红线的落点。
    """
    conn = sqlalchemy_db.get_conn()
    if conn is not None:
        return conn
    return _acquire_sqlite_conn()


# ---------------- 多用户（v0.12） ----------------

# 当前请求的用户 id。app.py 在 before_request 里按 JWT 调 set_current_user()，
# 数据库层所有「按用户隔离」的查询统一从这里取，避免把 user_id 一路透传到几十个函数签名。
_CURRENT_USER_ID = contextvars.ContextVar("current_user_id", default=1)

ADMIN_USER_ID = 1
ADMIN_EMAIL = os.getenv("ADMIN_EMAIL", "admin@example.com")
ADMIN_INITIAL_PASSWORD = os.getenv("ADMIN_INITIAL_PASSWORD", "Admin@2026!")
DEFAULT_USER_ID_START = 10
USER_ID_RESERVED_MAX = 9


def set_current_user(user_id):
    """设置本请求的用户 id。

    F2 修复（v0.13.1）：**只有 None / 非法值才兜底成 1 号管理员，0 必须保持 0**。
    原写法 `int(user_id or ADMIN_USER_ID)` 里 `0 or 1` 求值为 1，导致公开路径
    （注册 / 登录 / 游客看通知）调 set_current_user(0) 后实际以管理员身份查库。
    因此这里禁止使用真值判断，只判断 `is None`。
    """
    if user_id is None:
        _CURRENT_USER_ID.set(ADMIN_USER_ID)
        return
    try:
        _CURRENT_USER_ID.set(int(user_id))
    except (TypeError, ValueError):
        _CURRENT_USER_ID.set(ADMIN_USER_ID)


def current_user_id():
    """取当前上下文的用户 id。

    同样遵循 F2：0 是「未登录 / 不属于任何用户」的合法取值，
    绝不因为 `0 or 1 == 1` 被兜底成管理员。只有 None / 非法值才回落 1 号。
    """
    value = _CURRENT_USER_ID.get()
    if value is None:
        return ADMIN_USER_ID
    try:
        return int(value)
    except (TypeError, ValueError):
        return ADMIN_USER_ID


def _uid():
    return current_user_id()


def _resolve_user_id(user_id=None):
    """把显式传入的 user_id 归一成整数；None 才回落到当前上下文 `_uid()`。

    F3：种子 / 迁移 / 注册补齐这类「不在请求上下文里」的调用必须显式传 user_id，
    因为 ContextVar 的 default=1，任何非请求上下文都会以 1 号管理员身份写入。
    只有对外的高层便利函数才允许走这里的回落。0 是合法值，不做真值兜底。
    """
    if user_id is None:
        return _uid()
    try:
        return int(user_id)
    except (TypeError, ValueError):
        return _uid()


def _row_to_user(row):
    return {
        "id": row["id"],
        "email": row["email"],
        "phone": row["phone"],
        "nickname": row["nickname"] if "nickname" in row.keys() else "",
        "avatar": (row["avatar"] if "avatar" in row.keys() else "") or "",
        "created_at": row["created_at"],
    }


def create_user(email, password_hash, phone="", nickname=""):
    """新建用户，返回 (用户字典, 错误信息)。id 由 AUTOINCREMENT 分配（管理员占 1~9）。

    nickname 是侧边栏展示用的昵称；不填就取邮箱 @ 前面的部分，保证永远有名字可显示。
    """
    email = (email or "").strip().lower()
    if not email or "@" not in email:
        return None, "邮箱格式不正确"
    conn = get_conn()
    try:
        with conn:
            exists = conn.execute(
                "SELECT id FROM users WHERE email = ?", (email,)
            ).fetchone()
            if exists is not None:
                return None, "该邮箱已注册"
            nickname = (nickname or "").strip() or email.split("@")[0]
            cursor = conn.execute(
                "INSERT INTO users (email, password_hash, phone, nickname, created_at) "
                "VALUES (?, ?, ?, ?, datetime('now','localtime'))",
                (email, password_hash, (phone or "").strip(), nickname[:30]),
            )
            new_id = cursor.lastrowid
        row = conn.execute(
            "SELECT id, email, phone, nickname, avatar, created_at FROM users WHERE id = ?",
            (new_id,),
        ).fetchone()
        return _row_to_user(row), None
    finally:
        conn.close()


def get_user_by_email(email):
    """按邮箱取用户（含 password_hash，只给登录校验用，绝不返回给前端）。"""
    email = (email or "").strip().lower()
    if not email:
        return None
    conn = get_conn()
    try:
        row = conn.execute(
            "SELECT id, email, password_hash, phone, nickname, avatar, created_at FROM users WHERE email = ?",
            (email,),
        ).fetchone()
        if row is None:
            return None
        user = _row_to_user(row)
        user["password_hash"] = row["password_hash"]
        return user
    finally:
        conn.close()


def get_user(user_id):
    """按 id 取用户（不含密码哈希）。"""
    conn = get_conn()
    try:
        row = conn.execute(
            "SELECT id, email, phone, nickname, avatar, created_at FROM users WHERE id = ?", (user_id,)
        ).fetchone()
        return _row_to_user(row) if row is not None else None
    finally:
        conn.close()


def seed_default_accounts_for(user_id):
    """新用户注册后给一套默认账户（现金 / 微信 / 支付宝 / 银行卡），余额都是 0。"""
    conn = get_conn()
    try:
        with conn:
            for index, name in enumerate(("现金", "微信", "支付宝", "银行卡")):
                conn.execute(
                    "INSERT OR IGNORE INTO accounts (user_id, name, balance, group_name, sort_order) "
                    "VALUES (?, ?, 0, ?, ?)",
                    (int(user_id), name, DEFAULT_GROUP, index),
                )
    finally:
        conn.close()


def list_users():
    """后台用户列表（不含密码）。

    v0.13.7：多带一个 `uid` 字段（就是 users.id 本身）与记录数，
    后台「用户管理」直接用 uid 定位用户，避免把昵称/邮箱当成主键看。
    """
    conn = get_conn()
    try:
        rows = conn.execute(
            "SELECT u.id, u.email, u.phone, u.nickname, u.avatar, u.created_at, "
            "       COALESCE(u.is_admin, 0) AS is_admin, "
            "       (SELECT COUNT(*) FROM records r "
            "         WHERE r.user_id = u.id AND r.deleted_at IS NULL) AS record_count "
            "  FROM users u ORDER BY u.id"
        ).fetchall()
        users = []
        for row in rows:
            user = _row_to_user(row)
            user["uid"] = row["id"]
            user["record_count"] = row["record_count"]
            # v0.14.2：用户管理表格要按 is_admin 决定显示「设为/移除管理员」
            user["is_admin"] = 1 if _row_int(row, "is_admin", 0) else 0
            users.append(user)
        return users
    finally:
        conn.close()

# ---------------- 登录安全与账号设置（v0.12.2） ----------------

LOGIN_MAX_FAILS = 5
LOGIN_LOCK_MINUTES = 15


def _login_lock_until(conn, email):
    """读该邮箱的锁定截止时间（已过期就顺手清掉），没有锁定返回 None。"""
    row = conn.execute(
        "SELECT fail_count, locked_until FROM login_attempts WHERE email = ?", (email,)
    ).fetchone()
    if row is None:
        return None
    locked_until = (row["locked_until"] or "").strip()
    if not locked_until:
        return None
    try:
        until = datetime.datetime.strptime(locked_until, "%Y-%m-%d %H:%M:%S")
    except ValueError:
        return None
    if until <= datetime.datetime.now():
        conn.execute(
            "UPDATE login_attempts SET fail_count = 0, locked_until = '' WHERE email = ?",
            (email,),
        )
        return None
    return until


def get_login_lock(email):
    """登录前查锁定状态：返回 (是否锁定, 解锁时间字符串, 剩余秒数)。"""
    email = (email or "").strip().lower()
    if not email:
        return False, "", 0
    conn = get_conn()
    try:
        with conn:
            until = _login_lock_until(conn, email)
            if until is None:
                return False, "", 0
            remaining = int((until - datetime.datetime.now()).total_seconds())
            return True, until.strftime("%Y-%m-%d %H:%M:%S"), max(0, remaining)
    finally:
        conn.close()


def record_login_failure(email):
    """记一次密码错误；连续 5 次锁定 15 分钟。返回 (失败次数, 锁定截止时间或 None)。"""
    email = (email or "").strip().lower()
    conn = get_conn()
    try:
        with conn:
            row = conn.execute(
                "SELECT fail_count FROM login_attempts WHERE email = ?", (email,)
            ).fetchone()
            count = (row["fail_count"] if row is not None else 0) + 1
            locked_until = ""
            if count >= LOGIN_MAX_FAILS:
                until = datetime.datetime.now() + datetime.timedelta(minutes=LOGIN_LOCK_MINUTES)
                locked_until = until.strftime("%Y-%m-%d %H:%M:%S")
                count = 0  # 锁定后重新计数，下轮从 0 开始
            conn.execute(
                "INSERT INTO login_attempts (email, fail_count, locked_until) "
                "VALUES (?, ?, ?) "
                "ON CONFLICT(email) DO UPDATE SET "
                "  fail_count = excluded.fail_count, locked_until = excluded.locked_until",
                (email, count, locked_until),
            )
            return count, (locked_until or None)
    finally:
        conn.close()


def clear_login_failures(email):
    """登录成功 / 改密成功后清空失败计数与锁定。"""
    email = (email or "").strip().lower()
    conn = get_conn()
    try:
        with conn:
            conn.execute(
                "UPDATE login_attempts SET fail_count = 0, locked_until = '' WHERE email = ?",
                (email,),
            )
    finally:
        conn.close()


def update_user_password(user_id, password_hash):
    """改密：只更新 password_hash，返回是否命中用户。"""
    conn = get_conn()
    try:
        with conn:
            cur = conn.execute(
                "UPDATE users SET password_hash = ? WHERE id = ?",
                (password_hash, int(user_id)),
            )
            return cur.rowcount > 0
    finally:
        conn.close()


def update_user_nickname(user_id, nickname):
    """更新昵称；空昵称回退成邮箱前缀。返回最新用户字典或 None。"""
    nickname = (nickname or "").strip()
    conn = get_conn()
    try:
        with conn:
            row = conn.execute("SELECT email FROM users WHERE id = ?", (user_id,)).fetchone()
            if row is None:
                return None
            if not nickname:
                nickname = str(row["email"]).split("@")[0]
            conn.execute(
                "UPDATE users SET nickname = ? WHERE id = ?", (nickname[:30], int(user_id))
            )
        return get_user(user_id)
    finally:
        conn.close()


def update_user_phone(user_id, phone):
    """v0.15：更新手机号；空串表示解绑。返回最新用户字典或 None。

    号码格式由接口层统一校验（app._normalize_phone），这里只做入库前的长度兜底，
    避免有人绕过接口直接写入超长字符串。
    """
    phone = (phone or "").strip()
    conn = get_conn()
    try:
        with conn:
            exists = conn.execute("SELECT id FROM users WHERE id = ?", (int(user_id),)).fetchone()
            if exists is None:
                return None
            conn.execute(
                "UPDATE users SET phone = ? WHERE id = ?", (phone[:20], int(user_id))
            )
        return get_user(user_id)
    finally:
        conn.close()


def update_user_avatar(user_id, avatar):
    """更新头像 URL；空串表示恢复成昵称首字母。返回最新用户字典或 None。"""
    avatar = (avatar or "").strip()
    conn = get_conn()
    try:
        with conn:
            exists = conn.execute("SELECT id FROM users WHERE id = ?", (int(user_id),)).fetchone()
            if exists is None:
                return None
            conn.execute("UPDATE users SET avatar = ? WHERE id = ?", (avatar[:500], int(user_id)))
        return get_user(user_id)
    finally:
        conn.close()


# ---------------- 账单导入（v0.12） ----------------

IMPORT_SOURCES = ("wechat", "alipay", "unknown")


def add_import_history(source, total, imported, duplicated, filename=""):
    """记一次导入，返回入库后的字典（id 等）。"""
    conn = get_conn()
    try:
        with conn:
            cursor = conn.execute(
                "INSERT INTO import_history "
                "       (user_id, source, filename, total, imported, duplicated, created_at) "
                "VALUES (?, ?, ?, ?, ?, ?, datetime('now','localtime'))",
                (
                    _uid(),
                    (source or "unknown")[:20],
                    (filename or "")[:200],
                    int(total or 0),
                    int(imported or 0),
                    int(duplicated or 0),
                ),
            )
            new_id = cursor.lastrowid
        row = conn.execute(
            "SELECT id, user_id, source, filename, total, imported, duplicated, created_at "
            "FROM import_history WHERE id = ?",
            (new_id,),
        ).fetchone()
        return dict(row)
    finally:
        conn.close()


def list_import_history(limit=50):
    """最近导入记录（当前用户），新的在前。"""
    try:
        limit = max(1, min(200, int(limit)))
    except (TypeError, ValueError):
        limit = 50
    conn = get_conn()
    try:
        rows = conn.execute(
            "SELECT id, user_id, source, filename, total, imported, duplicated, created_at "
            "FROM import_history WHERE user_id = ? ORDER BY id DESC LIMIT ?",
            (_uid(), limit),
        ).fetchall()
        return [dict(row) for row in rows]
    finally:
        conn.close()


def _balance_effects(record_type, account, to_account, amount, fee):
    """把一笔账换算成「哪些账户的余额要加减多少」。

    返回 [(账户名, 变化量), ...]：
    - expense  支出：本账户 -金额
    - income   收入：本账户 +金额
    - transfer 转账：转出账户 -(金额 + 手续费)，转入账户 +金额

    新增、编辑、删除都复用这一个函数，回滚时把它整体取反即可，
    不会出现「某处算支出、某处算转账」两套规则对不上的情况。
    """
    if record_type == "income":
        return [(account, amount)]
    if record_type == "transfer":
        return [(account, -(amount + fee)), (to_account, amount)]
    return [(account, -amount)]


def _reverse_effects(effects):
    """把余额影响整体取反，用于删除或编辑时撤销旧账。"""
    return [(name, -delta) for name, delta in effects]


def _apply_effects(conn, effects):
    """按 (账户, 变化量) 列表逐个改余额，全部在调用方的事务里完成。"""
    for name, delta in effects:
        # 转账里 to_account 可能是空串（异常数据保护），空账户名直接跳过
        if not name:
            continue
        _apply_balance(conn, name, delta)


def _debt_effects(debt_type, account, amount):
    """借贷对资金账户的影响：借出扣钱，借入加钱。"""
    return [(account, -amount if debt_type == "lend" else amount)]


def _debt_balance_problem(conn, account):
    """借贷必须落到一个真实存在的资金账户上，否则余额无处加减。"""
    row = conn.execute(
        "SELECT 1 FROM accounts WHERE name = ? AND user_id = ?", (account, _uid())
    ).fetchone()
    return None if row is not None else "账户「%s」不存在" % account


def _transfer_problem(conn, account, to_account, amount, fee):
    """转账的业务校验，没问题返回 None，有问题返回给用户看的中文原因。"""
    if not to_account:
        return "转账必须指定转入账户"
    if to_account == account:
        return "转出账户和转入账户不能相同"

    # 转账不像支出可以透支：两个账户必须真实存在，否则钱会转移到一个凭空冒出来的账户里
    for name in (account, to_account):
        row = conn.execute(
            "SELECT name FROM accounts WHERE name = ? AND user_id = ?", (name, _uid())
        ).fetchone()
        if row is None:
            return "账户不存在：%s" % name

    balance = conn.execute(
        "SELECT balance FROM accounts WHERE name = ? AND user_id = ?", (account, _uid())
    ).fetchone()["balance"]
    cost = amount + fee
    # 留 1e-9 的余量：0.1 + 0.2 这种浮点误差不该被判成「余额不足」
    if balance + 1e-9 < cost:
        return "转出账户余额不足：当前 %.2f，本次需要 %.2f" % (balance, cost)
    return None


def normalize_date(value):
    """把 date 统一成「YYYY-MM-DD HH:MM」，让老数据和新数据长得一样。

    - 老数据只有 10 位日期（2026-10-25）：补成 2026-10-25 00:00
    - 新数据可能带秒、也可能用 T 分隔（2026-10-26T14:30）：统一成空格 + 截到分钟
    注意这是「读时补全」，不回头改库里的老数据，所以升级零风险。
    """
    if not value:
        return ""
    text = str(value).strip().replace("T", " ")
    if len(text) <= 10:
        return text + " 00:00"
    return text[:16]  # 2026-10-26 14:30:59 → 2026-10-26 14:30


def _apply_balance(conn, account, delta):
    """在同一个事务里把某账户余额加减 delta。

    账户可能不在 accounts 表里（接口传了自定义账户名），所以先 INSERT OR IGNORE
    补一条 0 余额的记录，再 UPDATE —— 否则余额变更会静默丢失。
    """
    conn.execute(
        "INSERT OR IGNORE INTO accounts (user_id, name, balance, group_name) VALUES (?, ?, 0, ?)",
        (_uid(), account, DEFAULT_GROUP),
    )
    conn.execute(
        "UPDATE accounts SET balance = balance + ? WHERE name = ? AND user_id = ?",
        (delta, account, _uid()),
    )


def _row_to_category(row):
    """把 categories 的一行转成前端友好的字典。

    v0.13.1：新增字段一律可空兼容（icon_key/color 空串、is_disabled 0、disabled_at 空串），
    老前端不读这几个字段也不会坏。`is_disabled` 是「停用」的唯一判定列，必须带下去。
    """
    keys = row.keys()
    return {
        "id": row["id"],
        "user_id": row["user_id"] if "user_id" in keys else _uid(),
        "name": row["name"],
        "parent_id": row["parent_id"],
        "type": row["type"] if "type" in keys else "expense",
        "icon_key": (row["icon_key"] if "icon_key" in keys else "") or "",
        "color": (row["color"] if "color" in keys else "") or "",
        "is_disabled": int(row["is_disabled"] or 0) if "is_disabled" in keys else 0,
        "disabled_at": (row["disabled_at"] if "disabled_at" in keys else "") or "",
        "children": [],
    }


def _ensure_category(conn, name, parent_id=None, category_type="expense", user_id=None):
    """按 (user_id, 名字, 父级) 找分类，没有就插一条，返回 id。幂等，可反复调用。

    category_type: 'expense' / 'income'，决定该分类在记账弹窗里归哪个收支分组。
    user_id: F3 强制 —— 种子 / 注册补齐必须显式传，绝不能依赖 `_uid()`
             （ContextVar default=1，非请求上下文会把新用户的分类种到管理员名下）。

    D19：这里**绝不加 `is_disabled = 0`** —— 停用只影响「新增场景的选项可见性」，
    不影响「历史账单的引用写入」，否则编辑旧账单的回填会被后端打回。
    """
    uid = _resolve_user_id(user_id)
    if parent_id is None:
        row = conn.execute(
            "SELECT id FROM categories WHERE user_id = ? AND name = ? AND parent_id IS NULL",
            (uid, name),
        ).fetchone()
    else:
        row = conn.execute(
            "SELECT id FROM categories WHERE user_id = ? AND name = ? AND parent_id = ?",
            (uid, name, parent_id),
        ).fetchone()
    if row is not None:
        return row["id"]

    cat_type = "income" if category_type == "income" else "expense"
    cur = conn.execute(
        "INSERT INTO categories (user_id, name, parent_id, type) VALUES (?, ?, ?, ?)",
        (uid, name, parent_id, cat_type),
    )
    return cur.lastrowid


# 默认收入分类（一级，无二级）；已存在同名一级分类则跳过，幂等
# v0.14.0：「工资」「红包」「退款」升级为更明确的「工资薪酬」「红包/礼金」「退款/报销」，
# 并补「其他收入」兜底；旧名由 LEGACY_DEFAULT_CATEGORY_NAMES 在迁移时清理（无引用才删）。
INCOME_CATEGORY_SEEDS = (
    "工资薪酬",
    "兼职外快",
    "投资理财",
    "退款/报销",
    "红包/礼金",
    "奖金津贴",
    "租金收入",
    "经营所得",
    "稿费版权",
    "退税",
    "其他收入",
)


def _seed_categories(conn, user_id=None):
    """按 CATEGORY_SEEDS 给指定用户补齐默认支出分类，已有同名同级的直接跳过（补缺不覆盖）。"""
    uid = _resolve_user_id(user_id)
    for top_name, children in CATEGORY_SEEDS:
        top_id = _ensure_category(conn, top_name, None, "expense", uid)
        for child_name in children:
            _ensure_category(conn, child_name, top_id, "expense", uid)


def _seed_income_categories(conn, user_id=None):
    """给指定用户补齐默认收入分类；已存在同名一级分类则跳过（幂等，补缺不覆盖）。"""
    uid = _resolve_user_id(user_id)
    for name in INCOME_CATEGORY_SEEDS:
        _ensure_category(conn, name, None, "income", uid)


# ---------------- v0.14.0：默认分类体系迁移（脏数据清洗 + 科学重构） ----------------

# 迁移标记键：写在 schema_migrations 表里（v0.13.3 起复用的迁移标记表）。
# **只能跑一次**——跑过之后再启动不会重新补种，否则「用户删过的分类下次重启又冒出来」，
# 破坏 v0.13 起就承诺过的口径。
TAXONOMY_MIGRATION_KEY = "taxonomy_v0140"

# v0.15.3：默认分类从 8 组扩到 20 组。分类是「按用户存在库里」的，v0.14.0 的补种标记
# 已经用过一次，所以新分类对存量用户完全不可见（2026-11-18 终审的阻断项）。
# 这里**只补本轮新增的这批名字**——刻意不重跑全量补种，否则用户主动删掉的旧分类
# （娱乐 / 电影 / 游戏等）会在升级后被复活，违反 v0.13 起「删了就不再冒出来」的承诺。
TAXONOMY_V0153_MIGRATION_KEY = "taxonomy_v0153"
V0153_NEW_DEFAULT_CATEGORIES = frozenset(
    {
        "教育",
        "学费",
        "书籍",
        "培训课程",
        "宠物",
        "宠物食品",
        "宠物医疗",
        "宠物用品",
        "运动",
        "健身",
        "运动装备",
        "场馆场地",
        "美容",
        "护肤美妆",
        "理发",
        "医美",
        "数码",
        "手机",
        "电脑",
        "影音配件",
        "汽车",
        "保养维修",
        "洗车美容",
        "配件改装",
        "年检",
        "通讯",
        "话费",
        "宽带",
        "流量",
        "订阅",
        "会员订阅",
        "软件服务",
        "云存储",
        "旅行",
        "机票酒店",
        "景点门票",
        "旅行团",
        "税费",
        "个人所得税",
        "印花税",
        "其他税费",
        "保险",
        "意外保险",
        "车辆保险",
        "人寿保险",
        "母婴",
        "奶粉辅食",
        "纸尿裤",
        "玩具早教",
    }
)

# v0.16.33.2：分类体系再扩充（20 组 → 30 组 + 新增收入分类）。
# 只给存量用户补「本轮新增」的名字，不重跑全量补种，避免复活用户删过的旧分类。
TAXONOMY_V016331_MIGRATION_KEY = "taxonomy_v016331"
V016331_NEW_INCOME_CATEGORIES = frozenset(
    {
        "奖金津贴",
        "租金收入",
        "经营所得",
        "稿费版权",
        "退税",
    }
)
V016331_NEW_DEFAULT_CATEGORIES = frozenset(
    {
        # 新增一级分类
        "办公", "家政", "家装", "烟酒", "咖啡饮品", "金融", "捐赠", "罚款", "收藏", "婚恋",
        # 餐饮
        "早餐", "夜宵", "水果生鲜",
        # 交通
        "过路费", "充电", "租车",
        # 购物
        "家居日用", "运动户外",
        # 居住
        "房贷", "维修",
        # 娱乐
        "密室桌游", "网吧",
        # 医疗
        "牙科", "眼科", "住院",
        # 教育
        "考试报名", "文具",
        # 人情
        "请客", "随礼",
        # 宠物
        "宠物美容", "宠物寄养",
        # 运动
        "游泳", "球类",
        # 美容
        "美甲", "香水",
        # 数码
        "平板", "耳机",
        # 汽车
        "停车费", "车贷",
        # 订阅
        "音乐会员", "视频会员",
        # 旅行
        "签证", "旅行装备",
        # 税费
        "增值税", "消费税",
        # 保险
        "健康保险", "家财险",
        # 母婴
        "产检", "月子中心", "儿童教育",
        # 办公
        "办公用品", "打印复印", "快递物流", "团建聚餐",
        # 家政
        "保洁", "搬家", "保姆月嫂", "家电维修",
        # 家装
        "装修", "家具", "家电", "建材",
        # 烟酒
        "香烟", "酒水", "茶叶",
        # 咖啡饮品
        "咖啡", "奶茶", "果汁饮品",
        # 金融
        "手续费", "利息支出", "还款", "投资亏损",
        # 捐赠
        "慈善捐赠", "公益",
        # 罚款
        "交通罚款", "违约金",
        # 收藏
        "潮玩手办", "邮票钱币", "艺术品",
        # 婚恋
        "婚礼", "彩礼", "婚戒",
    }
) | V016331_NEW_INCOME_CATEGORIES


def _expense_category_map():
    """新体系里的支出分类位置：{名字: 父分类名}（一级分类父名是 None）。

    只比「名字」不够——旧版有个一级「红包」（income），新版「红包」是「人情」的二级子类，
    同名但不同位置，必须按 type + parent 一起判断是不是新体系里的那一颗。
    """
    mapping = {}
    for top_name, children in CATEGORY_SEEDS:
        mapping[top_name] = None
        for child in children:
            mapping[child] = top_name
    return mapping


def _default_category_names():
    """新体系里所有默认分类名（一级 + 二级），用来区分「默认模板」和「用户自定义」。"""
    return set(_expense_category_map()) | set(INCOME_CATEGORY_SEEDS)


def _is_in_new_taxonomy(row, rows_by_id):
    """这条分类是不是新体系里的默认节点（名字 + 类型 + 父分类三者都要对上）。"""
    name = str(row["name"] or "").strip()
    if row["type"] == "income":
        return name in INCOME_CATEGORY_SEEDS
    parent = rows_by_id.get(row["parent_id"])
    parent_name = str(parent["name"] or "").strip() if parent is not None else None
    return _expense_category_map().get(name, "__missing__") == parent_name


def _user_category_rows(conn, uid):
    return conn.execute(
        "SELECT id, name, parent_id, type FROM categories WHERE user_id = ? ORDER BY id",
        (uid,),
    ).fetchall()


def _category_record_count(conn, uid, category_id, name):
    """这条分类被多少条账单引用（按 id 优先，老数据只有文本时按名字兜底）。

    回收站里的账单也算引用：恢复一条「213」账单时分类必须还在，
    所以这里**不加 deleted_at IS NULL**。
    """
    row = conn.execute(
        "SELECT COUNT(*) AS n FROM records "
        " WHERE user_id = ? "
        "   AND (category_id = ? OR (category_id IS NULL AND category = ?))",
        (uid, category_id, name),
    ).fetchone()
    return row["n"]


def _move_records_to_category(conn, uid, from_id, from_name, to_id, to_name):
    """把某分类下的账单改挂到兜底分类（金额 / 备注 / 时间全部原样保留，只换分类）。

    回收站（软删除）里的账单同样要迁：不然它一恢复，又会带回「213」这种孤儿分类。
    """
    conn.execute(
        "UPDATE records SET category = ?, category_id = ? "
        " WHERE user_id = ? "
        "   AND (category_id = ? OR (category_id IS NULL AND category = ?))",
        (to_name, to_id, uid, from_id, from_name),
    )


def _cleanup_dirty_categories(conn):
    """v0.14.0：清掉历史遗留的脏分类（纯数字名、空名，例如「213」）。

    纪律：**绝不直接删账单**。先把它们名下的账单改挂到「其他 / 其他收入」，
    保留金额、备注、时间，再删分类行；整个过程按 user_id 隔离。
    返回删除掉的分类条数（重复调用返回 0，幂等）。
    """
    removed = 0
    user_ids = [row["user_id"] for row in conn.execute("SELECT DISTINCT user_id FROM categories")]
    for uid in user_ids:
        rows = _user_category_rows(conn, uid)
        dirty = [
            row
            for row in rows
            if not str(row["name"] or "").strip() or str(row["name"]).strip().isdigit()
        ]
        for row in dirty:
            is_income = row["type"] == "income"
            fallback_name = "其他收入" if is_income else DEFAULT_CATEGORY
            fallback_type = "income" if is_income else "expense"
            fallback_id = _ensure_category(conn, fallback_name, None, fallback_type, uid)
            _move_records_to_category(conn, uid, row["id"], row["name"], fallback_id, fallback_name)
            # 脏分类如果还挂着子分类，孩子同样先迁账再一起删（不留下孤儿分类）
            for child in rows:
                if child["parent_id"] != row["id"]:
                    continue
                _move_records_to_category(
                    conn, uid, child["id"], child["name"], fallback_id, fallback_name
                )
                conn.execute(
                    "DELETE FROM categories WHERE id = ? AND user_id = ?", (child["id"], uid)
                )
                removed += 1
            conn.execute("DELETE FROM categories WHERE id = ? AND user_id = ?", (row["id"], uid))
            removed += 1
    return removed


def _cleanup_legacy_default_categories(conn):
    """v0.14.0：删掉旧版默认模板里、新体系**位置已经对不上**且没有任何账单引用的分类。

    判断只看「名字」是不够的：旧版有个一级收入分类「红包」，新版「红包」是「人情」的
    二级子类——同名不同位置，必须按 type + parent 一起判断（`_is_in_new_taxonomy`）。
    有引用的（例如「早餐」还挂着 1 条真实账单）一律保留——宁可界面多一点，
    也不为了好看让历史账单变成孤儿。按 user_id 隔离，重复调用幂等。
    返回删除掉的分类条数。
    """
    removed = 0
    user_ids = [row["user_id"] for row in conn.execute("SELECT DISTINCT user_id FROM categories")]
    for uid in user_ids:
        rows = _user_category_rows(conn, uid)
        rows_by_id = {row["id"]: row for row in rows}
        for row in rows:
            name = str(row["name"] or "").strip()
            if name not in LEGACY_DEFAULT_CATEGORY_NAMES:
                continue
            if _is_in_new_taxonomy(row, rows_by_id):
                continue
            if _category_record_count(conn, uid, row["id"], name):
                continue
            children = [child for child in rows if child["parent_id"] == row["id"]]
            if any(_category_record_count(conn, uid, c["id"], c["name"]) for c in children):
                continue
            # 孩子已经落进新体系时不能连坐删除——那会让用户丢掉新分类
            if any(_is_in_new_taxonomy(c, rows_by_id) for c in children):
                continue
            for child in children:
                conn.execute(
                    "DELETE FROM categories WHERE id = ? AND user_id = ?", (child["id"], uid)
                )
            conn.execute("DELETE FROM categories WHERE id = ? AND user_id = ?", (row["id"], uid))
            removed += 1
    return removed


def _migrate_v0140_taxonomy(conn):
    """v0.14.0 一次性迁移：清洗脏分类 → 清理旧默认分类 → 给所有用户补种新默认分类与账户。

    为什么要用 schema_migrations 记标记：`_seed_categories` 是「补缺不覆盖」，
    如果每次启动都跑，用户主动删掉的默认分类会在重启后复活（v0.13 起明确不许）。
    迁移只跑一次，之后注册链路走 `ensure_category_templates` 给新用户补种。

    额外兜底：v0.14.0 开发期有一轮初始化把「基金账户 / 股票账户」写成了 normal，
    这里按名字一次性纠正成 investment（只跑一次，之后用户手动改的类型不再被覆盖）。
    """
    conn.execute(
        "CREATE TABLE IF NOT EXISTS schema_migrations ("
        "  name TEXT PRIMARY KEY, applied_at TEXT DEFAULT CURRENT_TIMESTAMP)"
    )
    done = conn.execute(
        "SELECT 1 FROM schema_migrations WHERE name = ?", (TAXONOMY_MIGRATION_KEY,)
    ).fetchone()
    if done is not None:
        return False
    dirty_removed = _cleanup_dirty_categories(conn)
    legacy_removed = _cleanup_legacy_default_categories(conn)
    user_ids = [row["id"] for row in conn.execute("SELECT id FROM users ORDER BY id")]
    for uid in user_ids:
        _seed_categories(conn, uid)
        _seed_income_categories(conn, uid)
        _seed_accounts(conn, uid)
    conn.execute(
        "UPDATE accounts SET type = ? WHERE group_name = ? AND type = ? AND name IN (?, ?)",
        (
            INVESTMENT_ACCOUNT_TYPE,
            "投资账户",
            DEFAULT_ACCOUNT_TYPE,
            "基金账户",
            "股票账户",
        ),
    )
    conn.execute(
        "INSERT OR REPLACE INTO schema_migrations (name) VALUES (?)",
        (TAXONOMY_MIGRATION_KEY,),
    )
    print(
        "[v0.14.0] 默认分类体系迁移完成：脏分类 %d 条、旧默认分类 %d 条"
        % (dirty_removed, legacy_removed),
        flush=True,
    )
    return True


def _migrate_v0153_new_categories(conn):
    """v0.15.3：给存量用户补「本轮新增的」默认分类，返回本次新增条数（幂等）。

    v0.14.0 的补种标记已经用过一次，`_seed_categories` 不会再给既有用户跑，
    于是 20 组新分类对存量用户完全不可见（2026-11-18 终审阻断项）。
    这里**只补 `V0153_NEW_DEFAULT_CATEGORIES` 里的名字**，理由见该常量的注释：
    全量重跑会把用户主动删掉的旧分类复活，破坏「删了就不再冒出来」的承诺。

    新插入的行 sort_order 按 id 回填，与既有分类「后建的排在后面」的习惯保持一致。
    """
    conn.execute(
        "CREATE TABLE IF NOT EXISTS schema_migrations ("
        "  name TEXT PRIMARY KEY, applied_at TEXT DEFAULT CURRENT_TIMESTAMP)"
    )
    done = conn.execute(
        "SELECT 1 FROM schema_migrations WHERE name = ?",
        (TAXONOMY_V0153_MIGRATION_KEY,),
    ).fetchone()
    if done is not None:
        return 0

    user_ids = [
        row["id"]
        for row in conn.execute(
            "SELECT DISTINCT user_id AS id FROM categories ORDER BY user_id"
        )
    ]
    added = 0
    for uid in user_ids:
        base = conn.execute(
            "SELECT COALESCE(MAX(id), 0) AS m FROM categories WHERE user_id = ?", (uid,)
        ).fetchone()["m"]
        for top_name, children in CATEGORY_SEEDS:
            if top_name not in V0153_NEW_DEFAULT_CATEGORIES:
                continue
            top_id = _ensure_category(conn, top_name, None, "expense", uid)
            for child_name in children:
                _ensure_category(conn, child_name, top_id, "expense", uid)
        fresh = conn.execute(
            "SELECT COUNT(*) AS n FROM categories WHERE user_id = ? AND id > ?",
            (uid, base),
        ).fetchone()["n"]
        if fresh:
            # 新行的 sort_order 默认 0 会排到最前面，按 id 回填让它们自然排到末尾
            conn.execute(
                "UPDATE categories SET sort_order = id WHERE user_id = ? AND id > ?",
                (uid, base),
            )
            added += fresh

    conn.execute(
        "INSERT OR REPLACE INTO schema_migrations (name) VALUES (?)",
        (TAXONOMY_V0153_MIGRATION_KEY,),
    )
    if added:
        print("[v0.15.3] 存量用户补种新默认分类 %d 条" % added, flush=True)
    return added


def _migrate_v016331_new_categories(conn):
    """v0.16.33.2：给存量用户补「本轮新增的」默认分类（幂等，只补新增名）。

    与 v0.15.3 同一策略：不重跑全量补种，避免复活用户主动删掉的旧分类。
    新增项包含 10 个一级支出分类及其二级子类，以及 5 个收入分类。
    """
    conn.execute(
        "CREATE TABLE IF NOT EXISTS schema_migrations ("
        "  name TEXT PRIMARY KEY, applied_at TEXT DEFAULT CURRENT_TIMESTAMP)"
    )
    done = conn.execute(
        "SELECT 1 FROM schema_migrations WHERE name = ?",
        (TAXONOMY_V016331_MIGRATION_KEY,),
    ).fetchone()
    if done is not None:
        return 0

    user_ids = [
        row["id"]
        for row in conn.execute(
            "SELECT DISTINCT user_id AS id FROM categories ORDER BY user_id"
        )
    ]
    added = 0
    for uid in user_ids:
        base = conn.execute(
            "SELECT COALESCE(MAX(id), 0) AS m FROM categories WHERE user_id = ?", (uid,)
        ).fetchone()["m"]
        for top_name, children in CATEGORY_SEEDS:
            if top_name not in V016331_NEW_DEFAULT_CATEGORIES:
                continue
            top_id = _ensure_category(conn, top_name, None, "expense", uid)
            for child_name in children:
                if child_name not in V016331_NEW_DEFAULT_CATEGORIES:
                    continue
                _ensure_category(conn, child_name, top_id, "expense", uid)
        for name in INCOME_CATEGORY_SEEDS:
            if name in V016331_NEW_INCOME_CATEGORIES:
                _ensure_category(conn, name, None, "income", uid)
        fresh = conn.execute(
            "SELECT COUNT(*) AS n FROM categories WHERE user_id = ? AND id > ?",
            (uid, base),
        ).fetchone()["n"]
        if fresh:
            conn.execute(
                "UPDATE categories SET sort_order = id WHERE user_id = ? AND id > ?",
                (uid, base),
            )
            added += fresh

    conn.execute(
        "INSERT OR REPLACE INTO schema_migrations (name) VALUES (?)",
        (TAXONOMY_V016331_MIGRATION_KEY,),
    )
    if added:
        print("[v0.16.33.2] 存量用户补种新默认分类 %d 条" % added, flush=True)
    return added


def ensure_category_templates(user_id=None):
    """给指定用户补齐一整套默认分类模板，返回**本次新增的条数**（幂等，重复调用返回 0）。

    A5/A6：注册成功与前端登录后兜底都调它。「补缺不覆盖」——已存在的同名同级分类
    不会被覆盖也不会重复插入（第二次调用返回 0）。

    口径澄清：**这是「显式补齐」动作**（注册 / 用户手动点「同步默认分类」才会跑），
    `init_db()` 启动只给 1 号管理员补种，不会给既有用户补种，
    所以「用户删过的分类不会因为重启 App 而复活」这条保证成立。
    user_id 必须显式传（F3），注册链路不在请求上下文里。
    """
    uid = _resolve_user_id(user_id)
    conn = get_conn()
    try:
        with conn:
            before = conn.execute(
                "SELECT COUNT(*) AS n FROM categories WHERE user_id = ?", (uid,)
            ).fetchone()["n"]
            _seed_categories(conn, uid)
            _seed_income_categories(conn, uid)
            after = conn.execute(
                "SELECT COUNT(*) AS n FROM categories WHERE user_id = ?", (uid,)
            ).fetchone()["n"]
        return after - before
    finally:
        conn.close()


def _seed_accounts(conn, user_id=None):
    """按 ACCOUNT_SEEDS 补齐默认账户。INSERT OR IGNORE 不会覆盖已有余额。

    v0.14.0：支持指定用户（迁移要给所有用户补新默认账户），并按大类顺手写对
    `accounts.type`——「投资账户」下的基金账户 / 股票账户直接标成 investment，
    省得用户建完还要去资产页手动切类型。
    """
    uid = _resolve_user_id(user_id)
    for name, group_name in ACCOUNT_SEEDS:
        account_type = (
            INVESTMENT_ACCOUNT_TYPE if group_name == "投资账户" else DEFAULT_ACCOUNT_TYPE
        )
        conn.execute(
            "INSERT OR IGNORE INTO accounts (user_id, name, balance, group_name, type) "
            "VALUES (?, ?, 0, ?, ?)",
            (uid, name, group_name, account_type),
        )


def _seed_notifications(conn):
    """通知表为空时插一条上线通知，免得前台第一次点信封是空白页。"""
    count = conn.execute("SELECT COUNT(*) AS n FROM notifications").fetchone()["n"]
    if count:
        return
    conn.execute(
        "INSERT INTO notifications (title, content, image_url, publish_date) "
        "VALUES (?, ?, ?, ?)",
        (
            "v0.06.2-DEV 上线，全新三栏看板与暗黑模式！",
            "三栏 Dashboard、纯色日历热力图、账单详情弹窗、通知中心已经就位；"
            "点击右上角信封图标查看通知，月亮图标一键切换深色模式。",
            "",
            datetime.datetime.now().strftime("%Y-%m-%d %H:%M"),
        ),
    )


# v0.14.1：AI 记忆库默认纠错示例。
# 只做「缺哪条补哪条」的幂等插入，绝不覆盖或删除用户已有记忆；
# note 统一带【系统示例】前缀，方便管理员识别、且在 AI 取 few-shot 时排除，
# 这样列表丰满但不会把示例当成用户真实纠错习惯喂给模型。
DEFAULT_AI_MEMORIES = (
    ("中午点了一份外卖 35 元", "餐饮", "外卖", "【系统示例】外卖类商户统一归到「外卖」"),
    ("美团外卖 28 块", "餐饮美食", "外卖", "【系统示例】美团 / 饿了么一律判为外卖，不按商户名建分类"),
    ("打车去公司花了 23", "交通", "打车", "【系统示例】打车 / 出租 / 网约车归到「打车」"),
    ("滴滴快车 17.5", "出行", "打车", "【系统示例】平台名不是分类，按出行场景回标准分类"),
    ("地铁 4 元", "交通出行", "公共交通", "【系统示例】地铁 / 公交与打车分开记账"),
    ("午饭 15.5+20*2", "其他", "餐饮", "【系统示例】金额算式取实付合计，不取单个分项"),
    ("实付 39.9，优惠前 59", "购物", "购物", "【系统示例】金额只认「实付」，忽略划线价 / 优惠前"),
    ("微信零钱付款 18", "支付宝", "微信", "【系统示例】按支付渠道纠正账户，不猜品牌别名"),
)

SEED_MEMORY_MARK = "【系统示例】"


def _seed_ai_memory_defaults(conn):
    """幂等补齐默认 Few-Shot 纠错示例；按 original_text 判重，重复启动不会插入重复行。"""
    for original_text, raw, corrected, note in DEFAULT_AI_MEMORIES:
        exists = conn.execute(
            "SELECT 1 FROM ai_memory WHERE original_text = ? AND user_id = ? LIMIT 1",
            (original_text, ADMIN_USER_ID),
        ).fetchone()
        if exists:
            continue
        conn.execute(
            "INSERT INTO ai_memory (user_id, original_text, raw_category, corrected_category, note) "
            "VALUES (?, ?, ?, ?, ?)",
            (ADMIN_USER_ID, original_text, raw, corrected, note),
        )


def _backfill_category_ids(conn):
    """给老账目补 category_id（**逐用户进行**，杜绝把 A 用户的分类建到 1 号名下）。

    老库的 records 只存 category 文本（甚至是用户随手写的「卫浴」「二分」），
    对每个 user_id 分三步：
    1. 该用户账目里出现过、他名下分类表里没有的名字 → 补成一枚一级分类（不丢数据、不丢展示）
    2. 按「一级分类同名」回填 category_id
    3. 还剩下没填上的（名字只存在于二级分类），按任意同名分类回填
    """
    user_rows = conn.execute(
        "SELECT DISTINCT user_id FROM records WHERE user_id IS NOT NULL"
    ).fetchall()
    user_ids = [int(row["user_id"]) for row in user_rows]
    if not user_ids:
        user_ids = [ADMIN_USER_ID]

    for uid in user_ids:
        if uid <= 0:
            uid = ADMIN_USER_ID

        known = {
            row["name"]
            for row in conn.execute(
                "SELECT name FROM categories WHERE user_id = ?", (uid,)
            )
        }
        for row in conn.execute(
            "SELECT DISTINCT category FROM records "
            "WHERE user_id = ? AND category IS NOT NULL AND TRIM(category) <> ''",
            (uid,),
        ):
            name = str(row["category"]).strip()
            if name and name not in known:
                _ensure_category(conn, name, None, "expense", uid)
                known.add(name)

        conn.execute(
            """
            UPDATE records
               SET category_id = (
                       SELECT c.id FROM categories c
                        WHERE c.name = records.category AND c.parent_id IS NULL
                          AND c.user_id = records.user_id)
             WHERE category_id IS NULL AND user_id = ?
            """,
            (uid,),
        )
        conn.execute(
            """
            UPDATE records
               SET category_id = (
                       SELECT c.id FROM categories c
                        WHERE c.name = records.category AND c.user_id = records.user_id
                        ORDER BY c.parent_id IS NOT NULL, c.id
                        LIMIT 1)
             WHERE category_id IS NULL AND user_id = ?
            """,
            (uid,),
        )


def _ensure_user_schema(conn):
    """v0.12 多用户基建：users / import_history 建表、核心表补 user_id、老数据回填 1 号。

    迁移只做结构，不删任何数据：
    - 账户表若是 v0.11 的 name 单主键，重建成 (user_id, name) 复合主键，
      老账户全部归 1 号管理员，余额/分组/排序原样保留；
    - records / debts / contacts / categories / ai_memory / ai_correction_log /
      notifications / feedback 补 user_id 列，老数据回填 1；
    - 建 1 号超级管理员（邮箱与初始密码见常量），并把 users 的 sqlite_sequence
      钉在 9，保证普通注册从 id=10 开始，1-9 号永远留给系统账号。
    """
    from werkzeug.security import generate_password_hash

    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS users (
            id            INTEGER PRIMARY KEY AUTOINCREMENT,
            email         TEXT    NOT NULL UNIQUE,
            password_hash TEXT    NOT NULL,
            phone         TEXT    NOT NULL DEFAULT '',
            nickname      TEXT    NOT NULL DEFAULT '',
            avatar        TEXT    NOT NULL DEFAULT '',
            created_at    TEXT    NOT NULL DEFAULT ''
        )
        """
    )
    user_columns = [row["name"] for row in conn.execute("PRAGMA table_info(users)")]
    if "phone" not in user_columns:
        conn.execute("ALTER TABLE users ADD COLUMN phone TEXT NOT NULL DEFAULT ''")
    if "nickname" not in user_columns:
        # v0.12.2：老用户没昵称，回填成邮箱 @ 前面的部分，侧边栏永远有字可显示
        conn.execute("ALTER TABLE users ADD COLUMN nickname TEXT NOT NULL DEFAULT ''")
        conn.execute(
            "UPDATE users SET nickname = substr(email, 1, instr(email, '@') - 1) "
            "WHERE nickname = ''"
        )

    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS login_attempts (
            email        TEXT PRIMARY KEY,
            fail_count   INTEGER NOT NULL DEFAULT 0,
            locked_until TEXT    NOT NULL DEFAULT ''
        )
        """
    )
    if "created_at" not in user_columns:
        conn.execute("ALTER TABLE users ADD COLUMN created_at TEXT NOT NULL DEFAULT ''")
    if "avatar" not in user_columns:
        # v0.12.7：个人中心支持上传头像；空串表示继续用昵称首字母色块
        conn.execute("ALTER TABLE users ADD COLUMN avatar TEXT NOT NULL DEFAULT ''")

    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS import_history (
            id         INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id    INTEGER NOT NULL DEFAULT 1,
            source     TEXT    NOT NULL DEFAULT 'wechat',
            filename   TEXT    NOT NULL DEFAULT '',
            total      INTEGER NOT NULL DEFAULT 0,
            imported   INTEGER NOT NULL DEFAULT 0,
            duplicated INTEGER NOT NULL DEFAULT 0,
            created_at TEXT    NOT NULL DEFAULT ''
        )
        """
    )

    # 1) 账户表：老库是 name 单主键，多用户同名账户会撞车，必须重建成 (user_id, name)
    account_columns = [row["name"] for row in conn.execute("PRAGMA table_info(accounts)")]
    if "user_id" not in account_columns:
        conn.execute("ALTER TABLE accounts RENAME TO accounts_legacy_v0118")
        conn.execute(
            """
            CREATE TABLE accounts (
                user_id    INTEGER NOT NULL DEFAULT 1,
                name       TEXT    NOT NULL,
                balance    REAL    NOT NULL DEFAULT 0,
                group_name TEXT    NOT NULL DEFAULT '资金账户',
                sort_order INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (user_id, name)
            )
            """
        )
        conn.execute(
            "INSERT INTO accounts (user_id, name, balance, group_name, sort_order) "
            "SELECT 1, name, balance, group_name, sort_order FROM accounts_legacy_v0118"
        )
        conn.execute("DROP TABLE accounts_legacy_v0118")

    # 2) 其余核心表补 user_id：老数据全部归 1 号管理员
    core_tables = (
        "records",
        "debts",
        "contacts",
        "categories",
        "ai_memory",
        "ai_correction_log",
        "ai_feedback",
        "notifications",
        "feedback",
    )
    existing_tables = {
        row["name"] for row in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")
    }
    for table in core_tables:
        if table not in existing_tables:
            continue
        columns = [row["name"] for row in conn.execute("PRAGMA table_info(%s)" % table)]
        if "user_id" not in columns:
            conn.execute("ALTER TABLE %s ADD COLUMN user_id INTEGER NOT NULL DEFAULT 1" % table)
        conn.execute("UPDATE %s SET user_id = 1 WHERE user_id IS NULL OR user_id <= 0" % table)
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_%s_user ON %s (user_id)" % (table, table)
        )

    # 3) 借贷字段扩展（v0.12.3）：due_date / interest / image_path
    if "debts" in existing_tables:
        debt_columns = [row["name"] for row in conn.execute("PRAGMA table_info(debts)")]
        if "due_date" not in debt_columns:
            conn.execute("ALTER TABLE debts ADD COLUMN due_date TEXT NOT NULL DEFAULT ''")
        if "interest" not in debt_columns:
            conn.execute("ALTER TABLE debts ADD COLUMN interest REAL NOT NULL DEFAULT 0")
        if "image_path" not in debt_columns:
            conn.execute("ALTER TABLE debts ADD COLUMN image_path TEXT NOT NULL DEFAULT ''")
        # v0.13.8：已还金额，支持部分还款；remaining = amount - repaid
        if "repaid" not in debt_columns:
            conn.execute("ALTER TABLE debts ADD COLUMN repaid REAL NOT NULL DEFAULT 0")

    # 图标素材库（v0.12.3）：系统图标 user_id=0，用户上传挂自己的 id
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS icons (
            id         INTEGER PRIMARY KEY AUTOINCREMENT,
            name       TEXT    NOT NULL DEFAULT '',
            path       TEXT    NOT NULL,
            is_system  INTEGER NOT NULL DEFAULT 0,
            user_id    INTEGER NOT NULL DEFAULT 0,
            created_at TEXT    DEFAULT CURRENT_TIMESTAMP
        )
        """
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS user_icon_settings (
            user_id INTEGER NOT NULL,
            kind    TEXT    NOT NULL,
            name    TEXT    NOT NULL,
            icon_id INTEGER NOT NULL,
            PRIMARY KEY (user_id, kind, name)
        )
        """
    )

    # 4) 1 号超级管理员：只建一次，之后改密码走接口
    admin = conn.execute("SELECT id FROM users WHERE id = ?", (ADMIN_USER_ID,)).fetchone()
    if admin is None:
        conn.execute(
            "INSERT INTO users (id, email, password_hash, phone, created_at) "
            "VALUES (?, ?, ?, ?, ?)",
            (
                ADMIN_USER_ID,
                ADMIN_EMAIL,
                generate_password_hash(ADMIN_INITIAL_PASSWORD),
                "",
                datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
            ),
        )

    # 4) ID 预留：把 users 自增序列钉在 9，普通注册必然从 10 开始
    sequence = conn.execute(
        "SELECT seq FROM sqlite_sequence WHERE name = 'users'"
    ).fetchone()
    if sequence is None:
        conn.execute(
            "INSERT INTO sqlite_sequence (name, seq) VALUES ('users', ?)",
            (USER_ID_RESERVED_MAX,),
        )
    elif sequence["seq"] < USER_ID_RESERVED_MAX:
        conn.execute(
            "UPDATE sqlite_sequence SET seq = ? WHERE name = 'users'",
            (USER_ID_RESERVED_MAX,),
        )


def _backup_db():
    """迁移前把 records.db 复制一份到 temp 备份目录，返回备份文件的绝对路径。

    备份失败一律抛出，由 `_migrate_category_isolation` 中止迁移——宁可启动失败，
    也不允许在没备份的情况下改表结构。同一进程内只备份一次（迁移幂等，重复启动无需重复拷贝）。
    """
    global _MIGRATION_BACKUP_FILE
    if _MIGRATION_BACKUP_FILE and Path(_MIGRATION_BACKUP_FILE).exists():
        return _MIGRATION_BACKUP_FILE
    if not DB_PATH.exists():
        # 全新库：文件还没落盘，没有任何数据可丢
        return ""
    MIGRATION_BACKUP_DIR.mkdir(parents=True, exist_ok=True)
    stamp = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
    target = MIGRATION_BACKUP_DIR / ("records.db.bak-%s" % stamp)
    shutil.copy2(DB_PATH, target)
    _MIGRATION_BACKUP_FILE = str(target)
    return _MIGRATION_BACKUP_FILE


def _migrate_category_isolation(conn):
    """v0.13.1 分类隔离迁移（幂等，严格按 9 步顺序执行，顺序不可调换）。

    步 0 备份（失败即中止）→ 1 判表 → 2 补 user_id → 3 回填 user_id → 4 建索引
    → 5 补 type → 6 补 icon_key/color/is_disabled/disabled_at
    → 7 建 (user_id, parent, name) 唯一索引（失败即中止）
    → 8 删旧的 uq_categories（失败仅告警）→ 9 建 recurring_templates。

    **关键口径**：步 3 的回填必须在步 7 建唯一索引之前——SQLite 视 NULL 互不相等，
    顺序反了会让「同名 + NULL user_id」的行静默绕过唯一约束。
    调用点固定在 `init_db()` 里 `_ensure_user_schema()` 之后、第二段 DML 之前。
    """
    # 步 0：迁移前备份，失败即中止（不允许裸奔）
    try:
        backup_path = _backup_db()
    except Exception as exc:  # noqa: BLE001 - 备份失败必须整体中止
        raise RuntimeError(
            "[v0.13.1] 迁移前备份 records.db 失败，已中止分类隔离迁移：%s" % exc
        )
    if backup_path:
        print("[v0.13.1] 迁移前备份完成：%s" % backup_path, flush=True)

    # 步 1：categories 表不存在（全新库首启）→ 直接返回，后续 CREATE TABLE 已带齐新列
    table_exists = conn.execute(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'categories'"
    ).fetchone()
    if table_exists is None:
        return

    def _columns():
        return [row["name"] for row in conn.execute("PRAGMA table_info(categories)")]

    # 步 2：补 user_id（已有则跳过）
    if "user_id" not in _columns():
        conn.execute("ALTER TABLE categories ADD COLUMN user_id INTEGER NOT NULL DEFAULT 1")

    # 步 3：回填 user_id。必须在建唯一索引之前做
    conn.execute("UPDATE categories SET user_id = 1 WHERE user_id IS NULL OR user_id <= 0")

    # 步 4：user_id 查询索引
    conn.execute("CREATE INDEX IF NOT EXISTS idx_categories_user ON categories (user_id)")

    # 步 5：补 type（收支分组）+ 空值回填
    if "type" not in _columns():
        conn.execute(
            "ALTER TABLE categories ADD COLUMN type TEXT NOT NULL DEFAULT 'expense'"
        )
    conn.execute("UPDATE categories SET type = 'expense' WHERE type IS NULL OR type = ''")

    # 步 6：逐列补展示/停用字段，已存在则跳过
    extra_columns = (
        ("icon_key", "ALTER TABLE categories ADD COLUMN icon_key TEXT DEFAULT ''"),
        ("color", "ALTER TABLE categories ADD COLUMN color TEXT DEFAULT ''"),
        (
            "is_disabled",
            "ALTER TABLE categories ADD COLUMN is_disabled INTEGER NOT NULL DEFAULT 0",
        ),
        ("disabled_at", "ALTER TABLE categories ADD COLUMN disabled_at TEXT"),
    )
    for column_name, statement in extra_columns:
        if column_name not in _columns():
            conn.execute(statement)

    # 步 7：跨用户同名唯一索引。失败 = 库里有脏同名数据，必须人工处理，故中止
    try:
        conn.execute(
            "CREATE UNIQUE INDEX IF NOT EXISTS uq_categories_user "
            "ON categories (user_id, COALESCE(parent_id, 0), name)"
        )
    except sqlite3.Error as exc:
        raise RuntimeError(
            "[v0.13.1] 建立 uq_categories_user 失败（库内存在同一用户下的同名分类，"
            "需人工清理后重启）：%s" % exc
        )

    # 步 8：删掉旧的全局唯一索引。失败只告警——新索引已生效，不影响隔离语义
    try:
        conn.execute("DROP INDEX IF EXISTS uq_categories")
    except sqlite3.Error as exc:
        print("[v0.13.1] 警告：删除旧索引 uq_categories 失败（不影响隔离，可手工清理）：%s" % exc, flush=True)

    # 步 9：周期账单模板表（C3 的数据底座，本轮只建表）
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS recurring_templates (
            id             INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id        INTEGER NOT NULL DEFAULT 1,
            name           TEXT    NOT NULL DEFAULT '',
            record_type    TEXT    NOT NULL DEFAULT 'expense',
            amount         REAL    NOT NULL DEFAULT 0,
            category_id    INTEGER,
            account        TEXT    NOT NULL DEFAULT '',
            note           TEXT    NOT NULL DEFAULT '',
            day_of_month   INTEGER NOT NULL DEFAULT 1,
            last_posted_at TEXT    NOT NULL DEFAULT '',
            is_active      INTEGER NOT NULL DEFAULT 1,
            created_at     TEXT    DEFAULT CURRENT_TIMESTAMP
        )
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_recurring_user ON recurring_templates (user_id)"
    )


def _migrate_investment_schema(conn, accounts_need_type=False):
    """v0.13.3 投资体系迁移（幂等，严格按 10 步顺序执行，顺序不可调换）。

    步 0 备份（失败即中止）→ 1 判列补 `accounts.type` + 建迁移标记表
    → 2 **按标记位一次性回填 investment** → 3 净化非法 type → 4 明确不建 type 索引
    → 5 建 invest_platforms → 6 平台索引 + 唯一索引（失败即中止）
    → 7 建 holdings + 索引 + 唯一索引（失败即中止）→ 8 建 dca_plans + 索引
    → 9 给每个投资账户补「默认」子平台 → 10 打印日志。

    **步 2 为什么改用 `schema_migrations` 标记位**（v0.13.3 实测踩坑）：
    原实现是「只在刚补出 type 列的那一轮回填」，靠 `accounts_need_type` 标志位判断。
    但本机真实库是**先落了 type 列、后补迁移函数**的——列早就存在，标志位永远是 False，
    回填永远不执行，结果 10 个账户全是 normal，「投资账户」分组也挂不上看板。
    标记位方案可恢复：只要没打过 `invest_type_backfill_v0133` 标记就回填一次并打标记，
    打过之后**用户手动改过的 type 永不被覆盖**（幂等 + 可自愈，两者兼得）。

    **为什么独占一个 `with conn:` 块且挂在 `_migrate_category_isolation()` 之后、
    第二段 DML 之前**（设计 D4）：
    ① SQLite 的 DDL 会隐式提交当前事务，三张新表的 DDL 必须与其它 DML 分开提交；
    ② 挂在第二段 DML 之后会让「本段给投资账户补默认平台」时表还不存在；
    ③ 与 v0.13.1 的九步范式完全同构，审计时一眼能对上。

    `accounts_need_type` 由 `init_db()` 传入（第一段 DDL 里刚 ALTER 出来的那一轮为 True）；
    本函数内部若自己补了列也会置 True，保证「标志位只由真实补列动作驱动」。
    """
    # 步 0：迁移前备份，失败即中止（不允许裸奔改表）
    # 注意：`_backup_db()` 是进程级单例，v0.13.1 与本轮共用同一份 BASELINE 备份（设计 F8）。
    try:
        backup_path = _backup_db()
    except Exception as exc:  # noqa: BLE001 - 备份失败必须整体中止
        raise RuntimeError(
            "[v0.13.3] 迁移前备份 records.db 失败，已中止投资体系迁移：%s" % exc
        )
    if backup_path:
        print("[v0.13.3] 迁移前备份完成：%s" % backup_path, flush=True)

    # 步 1：accounts 没有 type 就补（带非空默认值，已有行自动填 'normal'，一行不丢）
    has_accounts = conn.execute(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'accounts'"
    ).fetchone()
    if has_accounts is not None:
        account_columns = [
            row["name"] for row in conn.execute("PRAGMA table_info(accounts)")
        ]
        if "type" not in account_columns:
            conn.execute(
                "ALTER TABLE accounts ADD COLUMN type TEXT NOT NULL DEFAULT 'normal'"
            )
            accounts_need_type = True

    # 步 1.5：迁移标记表。单行一个标记名，供后续各版迁移「一次性动作」复用
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS schema_migrations (
            name       TEXT PRIMARY KEY,
            applied_at TEXT DEFAULT CURRENT_TIMESTAMP
        )
        """
    )

    # 步 2：**按标记位一次性回填**——展示分组为「投资账户」的账户升级为投资账户。
    # 标记位兜住是硬性要求：回填只做一次，之后用户手动改的 type 永不被覆盖。
    marker = "invest_type_backfill_v0133"
    already_done = conn.execute(
        "SELECT name FROM schema_migrations WHERE name = ?", (marker,)
    ).fetchone()
    if already_done is None or accounts_need_type:
        conn.execute(
            "UPDATE accounts SET type = ? WHERE group_name = ?",
            (INVESTMENT_ACCOUNT_TYPE, "投资账户"),
        )
        conn.execute(
            "INSERT OR REPLACE INTO schema_migrations (name) VALUES (?)", (marker,)
        )

    # 步 3：净化非法取值（每次执行成本极低，可重复）。无 CHECK 约束，靠这里兜底
    conn.execute(
        "UPDATE accounts SET type = ? WHERE type IS NULL OR type NOT IN (?, ?)",
        (DEFAULT_ACCOUNT_TYPE, DEFAULT_ACCOUNT_TYPE, INVESTMENT_ACCOUNT_TYPE),
    )

    # 步 4：明确**不建** type 索引——基数只有 2，且 (user_id, name) 已覆盖所有查询

    # 步 5：投资子平台（账户 → 平台 一对多）。
    # 注意列名叫 `account`（账户**名**）而不是 account_id：accounts 主键是 (user_id, name)
    # 没有单列 id，全项目引用账户一律用名字（设计 U1 / F1）。
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS invest_platforms (
            id         INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id    INTEGER NOT NULL DEFAULT 1,
            account    TEXT    NOT NULL,
            name       TEXT    NOT NULL,
            sort_order INTEGER NOT NULL DEFAULT 0,
            created_at TEXT    DEFAULT CURRENT_TIMESTAMP
        )
        """
    )

    # 步 6：平台索引。唯一索引失败 = 库里有同名脏数据，必须人工处理，故中止
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_ip_user ON invest_platforms (user_id)"
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_ip_user_account "
        "ON invest_platforms (user_id, account)"
    )
    try:
        conn.execute(
            "CREATE UNIQUE INDEX IF NOT EXISTS uq_ip_user_account_name "
            "ON invest_platforms (user_id, account, name)"
        )
    except sqlite3.Error as exc:
        raise RuntimeError(
            "[v0.13.3] 建立 uq_ip_user_account_name 失败（同一投资账户下存在同名子平台，"
            "需人工清理后重启）：%s" % exc
        )

    # 步 7：持仓。current_price 恒存 0 表示「未接行情」，读取时由 _row_to_holding 回落 cost_price
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS holdings (
            id            INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id       INTEGER NOT NULL DEFAULT 1,
            platform_id   INTEGER NOT NULL REFERENCES invest_platforms(id),
            ticker        TEXT    NOT NULL DEFAULT '',
            name          TEXT    NOT NULL,
            asset_type    TEXT    NOT NULL DEFAULT 'fund',
            shares        REAL    NOT NULL DEFAULT 0,
            cost_price    REAL    NOT NULL DEFAULT 0,
            current_price REAL    NOT NULL DEFAULT 0,
            cost_total    REAL    NOT NULL DEFAULT 0,
            record_id     INTEGER,
            created_at    TEXT    DEFAULT CURRENT_TIMESTAMP,
            updated_at    TEXT    DEFAULT CURRENT_TIMESTAMP
        )
        """
    )
    conn.execute("CREATE INDEX IF NOT EXISTS idx_h_user ON holdings (user_id)")
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_h_user_platform ON holdings (user_id, platform_id)"
    )
    try:
        conn.execute(
            "CREATE UNIQUE INDEX IF NOT EXISTS uq_h_user_platform_name "
            "ON holdings (user_id, platform_id, name)"
        )
    except sqlite3.Error as exc:
        raise RuntimeError(
            "[v0.13.3] 建立 uq_h_user_platform_name 失败（同一平台下存在同名持仓，"
            "需人工清理后重启）：%s" % exc
        )

    # 步 8：定投计划。本期只落库 + 展示，不自动生成任何账目
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS dca_plans (
            id         INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id    INTEGER NOT NULL DEFAULT 1,
            holding_id INTEGER NOT NULL REFERENCES holdings(id),
            amount     REAL    NOT NULL DEFAULT 0,
            frequency  TEXT    NOT NULL DEFAULT 'monthly',
            next_date  TEXT    NOT NULL DEFAULT '',
            source_account TEXT NOT NULL DEFAULT '',
            status     TEXT    NOT NULL DEFAULT 'active',
            created_at TEXT    DEFAULT CURRENT_TIMESTAMP
        )
        """
    )
    conn.execute("CREATE INDEX IF NOT EXISTS idx_dca_user ON dca_plans (user_id)")
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_dca_user_holding "
        "ON dca_plans (user_id, holding_id)"
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_dca_user_next ON dca_plans (user_id, next_date)"
    )

    # 步 8.5（v0.13.3 补）：定投计划的**扣款来源账户**。
    # 15 位的旧库里 dca_plans 没有这一列，靠 PRAGMA 判存在后再 ALTER，幂等且可自愈。
    # 空串表示「就用投资账户自己的可用资金」，与买入不指定来源时的口径一致。
    dca_columns = [row["name"] for row in conn.execute("PRAGMA table_info(dca_plans)")]
    if "source_account" not in dca_columns:
        conn.execute(
            "ALTER TABLE dca_plans ADD COLUMN source_account TEXT NOT NULL DEFAULT ''"
        )

    # 步 9：给每个投资账户补一个「默认」子平台。
    # INSERT OR IGNORE + 唯一索引双保险：重复执行行数绝不增长（迁移幂等的核心验证点之一）
    conn.execute(
        "INSERT OR IGNORE INTO invest_platforms (user_id, account, name, sort_order) "
        "SELECT user_id, name, ?, 0 FROM accounts WHERE type = ?",
        (INVEST_PLATFORM_DEFAULT, INVESTMENT_ACCOUNT_TYPE),
    )

    # 步 10：一行日志，便于现场确认迁移跑过
    platform_count = conn.execute(
        "SELECT COUNT(*) AS c FROM invest_platforms"
    ).fetchone()["c"]
    print("[v0.13.3] 投资体系迁移完成：platforms=%d" % platform_count, flush=True)


# ---------------- 邮箱验证码（v0.13.4） ----------------

EMAIL_CODE_MAX_ATTEMPTS = 5


def _migrate_email_verification(conn):
    """v0.13.4 邮箱验证码迁移（幂等）：建 email_verifications 表 + 索引。

    验证码**只存哈希**（永不存明文，加盐哈希在 app.py 侧计算）、5 分钟过期、
    5 次尝试上限。expires_at / created_at 存 epoch 秒（REAL），便于与 time.time() 直接比较。
    """
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS email_verifications (
            id         INTEGER PRIMARY KEY AUTOINCREMENT,
            email      TEXT    NOT NULL,
            code_hash  TEXT    NOT NULL,
            purpose    TEXT    NOT NULL DEFAULT 'register',
            attempts   INTEGER NOT NULL DEFAULT 0,
            expires_at REAL    NOT NULL,
            created_at REAL    NOT NULL
        )
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_email_verifications_email_purpose "
        "ON email_verifications(email, purpose)"
    )


def _migrate_fixed_deposit(conn):
    """v0.16.3 定存（FixedDeposit）迁移（幂等）：建 fixed_deposits 表 + 索引。

    只 CREATE IF NOT EXISTS，绝不 ALTER / DROP 任何既有表。
    - annual_rate 存百分比数值（2.75 表示年化 2.75%）
    - interest 为预计利息 = 本金 × annual_rate/100 × term_months/12（四舍五入到分）
    - status: active（存续中）/ matured（已到期未取）/ withdrawn（已取出）
    - 关联资金账户用 account 名称字符串，与 records.account 口径一致，便于取出时生成流水

    双引擎：SQLite 用 TEXT ... DEFAULT ''（方言合法）；MySQL 8.0 的 TEXT/BLOB 不允许
    字面量默认值（ERROR 1101），所以 MySQL 分支把带默认值的字符串列降级成 VARCHAR，
    数值列用 DOUBLE/BIGINT，主键用 BIGINT AUTO_INCREMENT。两分支语义等价。
    MySQL 分支的索引要经 db_compat 处理（它会剥掉 CREATE INDEX 的 IF NOT EXISTS），
    重复启动可能撞 1061，故统一走 _phase2_exec_ddl 的「已存在即放行」策略。
    """
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS fixed_deposits (
            id            INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id       INTEGER NOT NULL,
            name          TEXT    NOT NULL DEFAULT '',
            principal     REAL    NOT NULL,
            annual_rate   REAL    NOT NULL,
            term_months   INTEGER NOT NULL,
            start_date    TEXT    NOT NULL,
            maturity_date TEXT    NOT NULL,
            account       TEXT    NOT NULL DEFAULT '',
            interest      REAL    NOT NULL DEFAULT 0,
            status        TEXT    NOT NULL DEFAULT 'active',
            remark        TEXT    NOT NULL DEFAULT '',
            created_at    TEXT    NOT NULL DEFAULT (datetime('now','localtime'))
        )
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_fixed_deposits_user_status "
        "ON fixed_deposits(user_id, status)"
    )


def _migrate_fixed_deposit_mysql(conn):
    """MySQL 分支建 fixed_deposits：同样的表，换成 MySQL 合法方言。

    与 SQLite 版的唯一差别是类型映射：
      * 带 DEFAULT '' 的字符串列 TEXT → VARCHAR（MySQL 的 TEXT 不允许字面量默认值）
      * REAL → DOUBLE，INTEGER → BIGINT / INT（保持与 translate() 的映射一致）
      * created_at 不能再用 datetime('now','localtime') 做列默认值（translate 会变成
        表达式默认值，MySQL 5.7 不支持），因此改成 VARCHAR(32) + DEFAULT ''；真实时间由
        create_fixed_deposit 在 Python 侧显式写入（与 create_invoice 同口径），
        所以两引擎落库值一致，不会留空串。
    只用 CREATE IF NOT EXISTS，绝不 ALTER / DROP。
    """
    # 注意主键的书写顺序：必须是 `PRIMARY KEY AUTO_INCREMENT`。db_compat 的保留字规则
    # 会把「key 后面跟 , ) = ...」的 key 反引号化成 `key`，若写成 `AUTO_INCREMENT
    # PRIMARY KEY,` 会被改写成 `AUTO_INCREMENT PRIMARY `key`` 从而变成非法 DDL。
    _phase2_exec_ddl(
        conn,
        "CREATE TABLE IF NOT EXISTS fixed_deposits ("
        "  id            BIGINT       NOT NULL PRIMARY KEY AUTO_INCREMENT,"
        "  user_id       BIGINT       NOT NULL,"
        "  name          VARCHAR(255) NOT NULL DEFAULT '',"
        "  principal     DOUBLE       NOT NULL,"
        "  annual_rate   DOUBLE       NOT NULL,"
        "  term_months   INT          NOT NULL,"
        "  start_date    VARCHAR(32)  NOT NULL,"
        "  maturity_date VARCHAR(32)  NOT NULL,"
        "  account       VARCHAR(255) NOT NULL DEFAULT '',"
        "  interest      DOUBLE       NOT NULL DEFAULT 0,"
        "  status        VARCHAR(16)  NOT NULL DEFAULT 'active',"
        "  remark        VARCHAR(255) NOT NULL DEFAULT '',"
        "  created_at    VARCHAR(32)  NOT NULL DEFAULT ''"
        ")",
    )
    _phase2_exec_ddl(
        conn,
        "CREATE INDEX IF NOT EXISTS idx_fixed_deposits_user_status "
        "ON fixed_deposits(user_id, status)",
    )


FIXED_DEPOSIT_STATUSES = ("active", "matured", "withdrawn")


def _fixed_deposit_interest(principal, annual_rate, term_months):
    """预计利息 = 本金 × 年利率/100 × 存期月/12，四舍五入到分。"""
    try:
        return round(
            float(principal) * float(annual_rate) / 100.0 * float(term_months) / 12.0,
            2,
        )
    except (TypeError, ValueError):
        return 0.0


def _row_to_fixed_deposit(row):
    d = dict(row)
    d["principal"] = round(float(d.get("principal") or 0), 2)
    d["annual_rate"] = round(float(d.get("annual_rate") or 0), 4)
    d["interest"] = round(float(d.get("interest") or 0), 2)
    d["term_months"] = int(d.get("term_months") or 0)
    # days_left：距到期日天数（正=还差几天，负=已过几天，None=无到期日）
    d["days_left"] = None
    try:
        from datetime import date as _date

        mat = str(d.get("maturity_date") or "")[:10]
        if mat:
            y, m, dd = [int(x) for x in mat.split("-")]
            d["days_left"] = (_date(y, m, dd) - _date.today()).days
    except Exception:
        d["days_left"] = None
    return d


def list_fixed_deposits(status=None):
    conn = get_conn()
    try:
        sql = "SELECT * FROM fixed_deposits WHERE user_id = ?"
        params = [_uid()]
        if status:
            sql += " AND status = ?"
            params.append(status)
        sql += " ORDER BY start_date DESC, id DESC"
        return [_row_to_fixed_deposit(r) for r in conn.execute(sql, params).fetchall()]
    finally:
        conn.close()


def get_fixed_deposit(deposit_id):
    conn = get_conn()
    try:
        row = conn.execute(
            "SELECT * FROM fixed_deposits WHERE id = ? AND user_id = ?",
            (deposit_id, _uid()),
        ).fetchone()
        return _row_to_fixed_deposit(row) if row else None
    finally:
        conn.close()


def create_fixed_deposit(payload):
    conn = get_conn()
    try:
        principal = round(float(payload.get("principal") or 0), 2)
        annual_rate = float(payload.get("annual_rate") or 0)
        term_months = int(payload.get("term_months") or 0)
        interest = _fixed_deposit_interest(principal, annual_rate, term_months)
        status = payload.get("status")
        if status not in FIXED_DEPOSIT_STATUSES:
            status = "active"
        with conn:
            cur = conn.execute(
                """INSERT INTO fixed_deposits
                   (user_id, name, principal, annual_rate, term_months,
                    start_date, maturity_date, account, interest, status, remark,
                    created_at)
                   VALUES (?,?,?,?,?,?,?,?,?,?,?,?)""",
                (
                    _uid(),
                    # 一律先 str() 再 strip()：前端可能传 123 / {"a":1} 这类非字符串，
                    # 直接 .strip() 会抛 AttributeError 变成 500，而不是干净的 400。
                    str(payload.get("name") or "").strip(),
                    principal,
                    annual_rate,
                    term_months,
                    str(payload.get("start_date") or "").strip(),
                    str(payload.get("maturity_date") or "").strip(),
                    str(payload.get("account") or "").strip(),
                    interest,
                    status,
                    str(payload.get("remark") or "").strip(),
                    # created_at 显式写入：SQLite 靠列默认值 datetime('now','localtime')
                    # 也能有值，但 MySQL 分支的 created_at 只能是 VARCHAR(32) DEFAULT ''
                    # （TEXT 不接受字面量默认值），不显式写就会恒为空串。这里统一由
                    # Python 侧给同一格式，两个引擎落库结果一致（与发票 create_invoice 同口径）。
                    datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
                ),
            )
            new_id = cur.lastrowid
        return get_fixed_deposit(new_id)
    finally:
        conn.close()


def update_fixed_deposit(deposit_id, payload):
    current = get_fixed_deposit(deposit_id)
    if not current:
        return None
    conn = get_conn()
    try:
        principal = round(float(payload.get("principal", current["principal"]) or 0), 2)
        annual_rate = float(payload.get("annual_rate", current["annual_rate"]) or 0)
        term_months = int(payload.get("term_months", current["term_months"]) or 0)
        interest = _fixed_deposit_interest(principal, annual_rate, term_months)
        status = payload.get("status") or current["status"]
        if status not in FIXED_DEPOSIT_STATUSES:
            status = current["status"]
        with conn:
            conn.execute(
                """UPDATE fixed_deposits SET
                   name=?, principal=?, annual_rate=?, term_months=?,
                   start_date=?, maturity_date=?, account=?, interest=?, status=?, remark=?
                   WHERE id=? AND user_id=?""",
                (
                    # 同 create：非字符串入参先 str() 再 strip()，避免 AttributeError → 500
                    str(payload.get("name", current["name"]) or "").strip(),
                    principal,
                    annual_rate,
                    term_months,
                    str(payload.get("start_date", current["start_date"]) or "").strip(),
                    str(payload.get("maturity_date", current["maturity_date"]) or "").strip(),
                    str(payload.get("account", current["account"]) or "").strip(),
                    interest,
                    status,
                    str(payload.get("remark", current["remark"]) or "").strip(),
                    deposit_id,
                    _uid(),
                ),
            )
        return get_fixed_deposit(deposit_id)
    finally:
        conn.close()


def delete_fixed_deposit(deposit_id):
    conn = get_conn()
    try:
        with conn:
            cur = conn.execute(
                "DELETE FROM fixed_deposits WHERE id = ? AND user_id = ?",
                (deposit_id, _uid()),
            )
        return cur.rowcount > 0
    finally:
        conn.close()


def _migrate_invoice(conn):
    """v0.16.4 发票（Invoice）迁移（幂等）：建 invoices 表 + 索引。

    只 CREATE IF NOT EXISTS，绝不 ALTER / DROP 任何既有表。
    - title       发票抬头 / 项目名
    - amount      发票金额（含税，正数）
    - invoice_no  发票号码（可空，手写票/小票常常没有）
    - tax_no      纳税人识别号（可空）
    - invoice_date 开票日期（YYYY-MM-DD）
    - category    费用类别，如「办公」「差旅」
    - account     关联资金账户名称（与 records.account 口径一致，仅作标记做参照）
    - status      active（在册）/ archived（已归档）
    - image_path  票据图片路径（可空，本版不落盘，仅留字段）
    """
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS invoices (
            id           INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id      INTEGER NOT NULL,
            title        TEXT    NOT NULL DEFAULT '',
            amount       REAL    NOT NULL DEFAULT 0,
            invoice_no   TEXT    NOT NULL DEFAULT '',
            tax_no       TEXT    NOT NULL DEFAULT '',
            invoice_date TEXT    NOT NULL DEFAULT '',
            category     TEXT    NOT NULL DEFAULT '',
            account      TEXT    NOT NULL DEFAULT '',
            status       TEXT    NOT NULL DEFAULT 'active',
            remark       TEXT    NOT NULL DEFAULT '',
            image_path   TEXT    NOT NULL DEFAULT '',
            created_at   TEXT    NOT NULL DEFAULT (datetime('now','localtime'))
        )
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_invoices_user_status "
        "ON invoices(user_id, status)"
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_invoices_user_date "
        "ON invoices(user_id, invoice_date)"
    )


def _migrate_invoice_mysql(conn):
    """MySQL 分支建 invoices：同一张表，换成 MySQL 合法方言。

    SQLite 版 DDL 直接翻译给 MySQL 会出两类错，必须单独写变体：
      * `TEXT NOT NULL DEFAULT ''` → MySQL 8.0 报 1101（TEXT/BLOB 不允许字面量默认值），
        因此所有带 DEFAULT '' 的字符串列改用 VARCHAR；
      * `INTEGER PRIMARY KEY AUTOINCREMENT` → REAL/AUTOINCREMENT 虽然 db_compat 会翻译，
        但列默认值 `datetime('now','localtime')` 会被翻成表达式默认值，MySQL 5.7 不支持，
        所以 created_at 改成 VARCHAR + DEFAULT ''，实际写入时由 create_invoice 显式给值，
        两个引擎落库的时间格式完全一致。
    只用 CREATE IF NOT EXISTS，绝不 ALTER / DROP。

    主键书写顺序有坑：必须写 `PRIMARY KEY AUTO_INCREMENT`。db_compat 的 _KEY_COLUMN
    规则会把「后面紧跟 , ) = ASC DESC IS LIKE」的 key 反引号化成 `key`，若写成
    `AUTO_INCREMENT PRIMARY KEY,` 会被改写成 `AUTO_INCREMENT PRIMARY `key`,`，
    整条 DDL 变非法（定存那边已踩过这个坑，这里保持一致写法）。
    """
    _phase2_exec_ddl(
        conn,
        "CREATE TABLE IF NOT EXISTS invoices ("
        "  id           BIGINT       NOT NULL PRIMARY KEY AUTO_INCREMENT,"
        "  user_id      BIGINT       NOT NULL,"
        "  title        VARCHAR(255) NOT NULL DEFAULT '',"
        "  amount       DOUBLE       NOT NULL DEFAULT 0,"
        "  invoice_no   VARCHAR(255) NOT NULL DEFAULT '',"
        "  tax_no       VARCHAR(255) NOT NULL DEFAULT '',"
        "  invoice_date VARCHAR(32)  NOT NULL DEFAULT '',"
        "  category     VARCHAR(255) NOT NULL DEFAULT '',"
        "  account      VARCHAR(255) NOT NULL DEFAULT '',"
        "  status       VARCHAR(16)  NOT NULL DEFAULT 'active',"
        "  remark       VARCHAR(255) NOT NULL DEFAULT '',"
        "  image_path   VARCHAR(512) NOT NULL DEFAULT '',"
        "  created_at   VARCHAR(32)  NOT NULL DEFAULT ''"
        ")",
    )
    # MySQL 不支持 CREATE INDEX IF NOT EXISTS（db_compat 会把 IF NOT EXISTS 剥掉），
    # 重复启动会撞 1061，因此统一走 _phase2_exec_ddl 只吞「已存在/重名」类错误。
    _phase2_exec_ddl(
        conn,
        "CREATE INDEX IF NOT EXISTS idx_invoices_user_status "
        "ON invoices(user_id, status)",
    )
    _phase2_exec_ddl(
        conn,
        "CREATE INDEX IF NOT EXISTS idx_invoices_user_date "
        "ON invoices(user_id, invoice_date)",
    )


INVOICE_STATUSES = ("active", "archived")


def _row_to_invoice(row):
    d = dict(row)
    d["amount"] = round(float(d.get("amount") or 0), 2)
    d["invoice_date"] = str(d.get("invoice_date") or "")
    d["month"] = d["invoice_date"][:7]
    d["status"] = d.get("status") or "active"
    return d


def list_invoices(status=None):
    conn = get_conn()
    try:
        sql = "SELECT * FROM invoices WHERE user_id = ?"
        params = [_uid()]
        if status:
            sql += " AND status = ?"
            params.append(status)
        sql += " ORDER BY invoice_date DESC, id DESC"
        return [_row_to_invoice(r) for r in conn.execute(sql, params).fetchall()]
    finally:
        conn.close()


def get_invoice(invoice_id):
    conn = get_conn()
    try:
        row = conn.execute(
            "SELECT * FROM invoices WHERE id = ? AND user_id = ?",
            (invoice_id, _uid()),
        ).fetchone()
        return _row_to_invoice(row) if row else None
    finally:
        conn.close()


def create_invoice(payload):
    conn = get_conn()
    try:
        amount = round(float(payload.get("amount") or 0), 2)
        status = payload.get("status")
        if status not in INVOICE_STATUSES:
            status = "active"
        with conn:
            cur = conn.execute(
                """INSERT INTO invoices
                   (user_id, title, amount, invoice_no, tax_no, invoice_date,
                    category, account, status, remark, image_path, created_at)
                   VALUES (?,?,?,?,?,?,?,?,?,?,?,?)""",
                (
                    _uid(),
                    # 非字符串入参先 str() 再 strip()，避免 int/dict 传进来触发
                    # AttributeError 变成 500（与定存 create_fixed_deposit 同一口径）
                    str(payload.get("title") or "").strip(),
                    amount,
                    str(payload.get("invoice_no") or "").strip(),
                    str(payload.get("tax_no") or "").strip(),
                    str(payload.get("invoice_date") or "").strip(),
                    str(payload.get("category") or "").strip(),
                    str(payload.get("account") or "").strip(),
                    status,
                    str(payload.get("remark") or "").strip(),
                    str(payload.get("image_path") or "").strip(),
                    # 显式给 created_at：SQLite 靠列默认值 datetime('now','localtime')，
                    # 而 MySQL 变体的 created_at 只能是 VARCHAR DEFAULT ''，两边都显式写
                    # 同一个格式，才能保证跨引擎落库结果一致（否则 MySQL 侧恒为空串）。
                    datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
                ),
            )
            new_id = cur.lastrowid
        return get_invoice(new_id)
    finally:
        conn.close()


def update_invoice(invoice_id, payload):
    current = get_invoice(invoice_id)
    if not current:
        return None
    conn = get_conn()
    try:
        amount = round(float(payload.get("amount", current["amount"]) or 0), 2)
        status = payload.get("status") or current["status"]
        if status not in INVOICE_STATUSES:
            status = current["status"]
        with conn:
            conn.execute(
                """UPDATE invoices SET
                   title=?, amount=?, invoice_no=?, tax_no=?, invoice_date=?,
                   category=?, account=?, status=?, remark=?, image_path=?
                   WHERE id=? AND user_id=?""",
                (
                    # 同 create：非字符串入参先 str() 再 strip()，避免 AttributeError → 500
                    str(payload.get("title", current["title"]) or "").strip(),
                    amount,
                    str(payload.get("invoice_no", current["invoice_no"]) or "").strip(),
                    str(payload.get("tax_no", current["tax_no"]) or "").strip(),
                    str(payload.get("invoice_date", current["invoice_date"]) or "").strip(),
                    str(payload.get("category", current["category"]) or "").strip(),
                    str(payload.get("account", current["account"]) or "").strip(),
                    status,
                    str(payload.get("remark", current["remark"]) or "").strip(),
                    str(payload.get("image_path", current["image_path"]) or "").strip(),
                    invoice_id,
                    _uid(),
                ),
            )
        return get_invoice(invoice_id)
    finally:
        conn.close()


def delete_invoice(invoice_id):
    conn = get_conn()
    try:
        with conn:
            cur = conn.execute(
                "DELETE FROM invoices WHERE id = ? AND user_id = ?",
                (invoice_id, _uid()),
            )
        return cur.rowcount > 0
    finally:
        conn.close()


def save_email_code(email, code_hash, purpose, ttl_seconds):
    """写 / 覆盖一条验证码（同一 email+purpose 只保留最新一条），返回 created_at（epoch 秒）。"""
    now = time.time()
    conn = get_conn()
    try:
        with conn:
            conn.execute(
                "DELETE FROM email_verifications WHERE email = ? AND purpose = ?",
                (email, purpose),
            )
            conn.execute(
                "INSERT INTO email_verifications "
                "(email, code_hash, purpose, attempts, expires_at, created_at) "
                "VALUES (?, ?, ?, 0, ?, ?)",
                (email, code_hash, purpose, now + ttl_seconds, now),
            )
    finally:
        conn.close()
    return now


def get_email_code(email, purpose):
    """取该 email+purpose 的最新验证码记录，无则 None。"""
    conn = get_conn()
    try:
        row = conn.execute(
            "SELECT id, email, code_hash, purpose, attempts, expires_at, created_at "
            "  FROM email_verifications WHERE email = ? AND purpose = ? "
            " ORDER BY id DESC LIMIT 1",
            (email, purpose),
        ).fetchone()
        return dict(row) if row else None
    finally:
        conn.close()


def email_code_recent(email, purpose, interval_seconds):
    """最近 interval_seconds 秒内是否已发过验证码（防刷）。"""
    row = get_email_code(email, purpose)
    if row is None:
        return False
    return (time.time() - row["created_at"]) < interval_seconds


def register_email_code_attempt(email, purpose):
    """验证失败时记一次尝试；达到上限则删除记录（作废，须重新发码）。返回本次累计次数。"""
    conn = get_conn()
    try:
        with conn:
            row = conn.execute(
                "SELECT id, attempts FROM email_verifications "
                " WHERE email = ? AND purpose = ? ORDER BY id DESC LIMIT 1",
                (email, purpose),
            ).fetchone()
            if row is None:
                return 0
            attempts = row["attempts"] + 1
            if attempts >= EMAIL_CODE_MAX_ATTEMPTS:
                conn.execute(
                    "DELETE FROM email_verifications WHERE id = ?", (row["id"],)
                )
            else:
                conn.execute(
                    "UPDATE email_verifications SET attempts = ? WHERE id = ?",
                    (attempts, row["id"]),
                )
            return attempts
    finally:
        conn.close()


def consume_email_code(email, purpose):
    """验证成功 / 作废时删除记录（标记失效）。"""
    conn = get_conn()
    try:
        with conn:
            conn.execute(
                "DELETE FROM email_verifications WHERE email = ? AND purpose = ?",
                (email, purpose),
            )
    finally:
        conn.close()


def _ensure_feedback_ticket_schema(conn):
    """v0.14.1 工单系统：给 user_feedback 幂等补两列。

    只 ADD COLUMN，不改任何既有列的类型 / 默认值，不动任何外键与索引。
    PRAGMA table_info 在 MySQL 下由 db_compat 翻译成 information_schema 查询，
    所以这套迁移在双引擎上都能跑；重复执行不会报错。

    为什么是 user_feedback 而不是 feedback：项目里根本没有叫 feedback 的表，
    真正承载「用户提交问题单 + 后台查看」的是 user_feedback（/api/user-feedback
    与 /api/admin/feedback 用的就是它）；ai_feedback 是 AI 解析纠错样本，语义不同。
    """
    columns = [
        row["name"] for row in conn.execute("PRAGMA table_info(user_feedback)")
    ]
    if "status" not in columns:
        conn.execute(
            "ALTER TABLE user_feedback "
            "ADD COLUMN status VARCHAR(20) DEFAULT 'pending'"
        )
        # 老行在 SQLite 里会拿到默认值；MySQL 侧显式兜一次，杜绝 NULL 状态
        conn.execute(
            "UPDATE user_feedback SET status = 'pending' "
            "WHERE status IS NULL OR status = ''"
        )
        print("[v0.14.1] user_feedback 已补列 status", flush=True)
    if "admin_reply" not in columns:
        # 不加 DEFAULT：MySQL 8.0 的 TEXT 列不接受字面量默认值，读侧统一 COALESCE
        conn.execute("ALTER TABLE user_feedback ADD COLUMN admin_reply TEXT")
        print("[v0.14.1] user_feedback 已补列 admin_reply", flush=True)


# ---------------- v0.14.2：RBAC + 工单/问题日志扩容 ----------------

# 工单状态取值（应用层白名单校验，不用 CHECK 约束，避免新旧库结构不一致）
FEEDBACK_READ_STATUSES = (0, 1)          # 0 未读 / 1 已读
FEEDBACK_PROCESS_STATUSES = (0, 1, 2)    # 0 待处理 / 1 已解决 / 2 已忽略
ISSUE_LOG_STATUSES = (0, 1)              # 0 未解决 / 1 已解决
FEEDBACK_SENDER_TYPES = ("user", "admin")


def _ensure_record_fingerprint_schema(conn):
    """v0.15.2 截图去重：给 records 幂等补 `image_hash` / `trade_no` 两列。

    红线约束（HANDOFF「并行协作」+ 用户指令）：
      * 只允许幂等 ADD COLUMN，禁止 create_all / 外键 / 索引，不动任何既有列；
      * 旧记录留空串，**不做启动时全盘回填**（历史图没算过 sha256，回填就得读全盘文件）。

    MySQL 8.0 的 TEXT 不接受字面量默认值，所以线上分支退化成可空 TEXT + 显式回填 ''，
    读侧一律 COALESCE(col,'')，语义与 SQLite 的 NOT NULL DEFAULT '' 等价。
    """
    columns = [row["name"] for row in conn.execute("PRAGMA table_info(records)")]
    mysql = sqlalchemy_db.is_mysql_runtime()
    for column_name in ("image_hash", "trade_no"):
        if column_name in columns:
            continue
        if mysql:
            conn.execute("ALTER TABLE records ADD COLUMN %s TEXT" % column_name)
            conn.execute(
                "UPDATE records SET %s = '' WHERE %s IS NULL" % (column_name, column_name)
            )
        else:
            conn.execute(
                "ALTER TABLE records ADD COLUMN %s TEXT NOT NULL DEFAULT ''" % column_name
            )
        print("[v0.15.2] records 已补列 %s" % column_name, flush=True)


def _migrate_v01621_record_flags(conn):
    """v0.16.21 幂等补列：records.exclude_from_stats / records.source。

    只做 ALTER TABLE ADD COLUMN，绝不 CREATE/DROP/改既有表结构：
      * exclude_from_stats INTEGER —— 1 表示「不计入收支统计」，0 正常计入。
        **只影响统计查询，余额照算**：_balance_effects / _apply_balance 绝不过滤。
      * source TEXT —— 账目来源（manual / ai_text / ai_voice / ai_shot），
        供前端决定是否显示「AI 纠错」按钮；老数据一律 manual（保守降级）。

    SQLite：NOT NULL DEFAULT 一行搞定，已有行自动填默认值，零数据改动；
    MySQL：8.0 不接受 TEXT 字面量默认值，故补可空 VARCHAR 后显式回填，
          回填只写 NULL/空串的行，不动任何已有值。两引擎结果一致。
    重复执行时 PRAGMA 检测到列已存在直接跳过，天然幂等。
    """
    columns = [row["name"] for row in conn.execute("PRAGMA table_info(records)")]
    mysql = sqlalchemy_db.is_mysql_runtime()

    if "exclude_from_stats" not in columns:
        if mysql:
            conn.execute("ALTER TABLE records ADD COLUMN exclude_from_stats INTEGER")
            conn.execute(
                "UPDATE records SET exclude_from_stats = 0 "
                "WHERE exclude_from_stats IS NULL"
            )
        else:
            conn.execute(
                "ALTER TABLE records ADD COLUMN exclude_from_stats "
                "INTEGER NOT NULL DEFAULT 0"
            )
        print("[v0.16.21] records 已补列 exclude_from_stats", flush=True)

    if "source" not in columns:
        if mysql:
            conn.execute("ALTER TABLE records ADD COLUMN source VARCHAR(16)")
            conn.execute(
                "UPDATE records SET source = 'manual' "
                "WHERE source IS NULL OR source = ''"
            )
        else:
            conn.execute(
                "ALTER TABLE records ADD COLUMN source "
                "TEXT NOT NULL DEFAULT 'manual'"
            )
        print("[v0.16.21] records 已补列 source", flush=True)


def _ensure_v0142_schema(conn):
    """v0.14.2 幂等扩容：只 ADD COLUMN + CREATE 全新表，绝不改任何既有表结构。

    * users.is_admin                       RBAC 管理员标记
    * user_feedback.read_status            0 未读 / 1 已读
    * user_feedback.process_status         0 待处理 / 1 已解决 / 2 已忽略
    * user_feedback.cc_email               0 关闭 / 1 开启（抄送开关）
    * feedback_replies                     工单对话流（新表）
    * issue_logs                           独立于工单的问题日志（新表）

    两张新表刻意**不加外键**：既有表一个字节不动，且 SQLite / MySQL 双引擎
    行为一致；关联完整性由应用层保证。TEXT 列不加 DEFAULT（MySQL 8.0 的
    TEXT 不接受字面量默认值），INSERT 一律显式给值。
    """
    def _columns(table):
        return [row["name"] for row in conn.execute("PRAGMA table_info(%s)" % table)]

    user_cols = _columns("users")
    if "is_admin" not in user_cols:
        conn.execute("ALTER TABLE users ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0")
        print("[v0.14.2] users 已补列 is_admin", flush=True)

    fb_cols = _columns("user_feedback")
    if "read_status" not in fb_cols:
        conn.execute(
            "ALTER TABLE user_feedback ADD COLUMN read_status INTEGER NOT NULL DEFAULT 0"
        )
        print("[v0.14.2] user_feedback 已补列 read_status", flush=True)
    if "process_status" not in fb_cols:
        conn.execute(
            "ALTER TABLE user_feedback ADD COLUMN process_status INTEGER NOT NULL DEFAULT 0"
        )
        print("[v0.14.2] user_feedback 已补列 process_status", flush=True)
    if "cc_email" not in fb_cols:
        conn.execute(
            "ALTER TABLE user_feedback ADD COLUMN cc_email INTEGER NOT NULL DEFAULT 0"
        )
        print("[v0.14.2] user_feedback 已补列 cc_email", flush=True)

    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS feedback_replies (
            id           INTEGER PRIMARY KEY AUTOINCREMENT,
            feedback_id  INTEGER NOT NULL,
            sender_type  VARCHAR(16) NOT NULL,
            sender_uid   INTEGER NOT NULL DEFAULT 0,
            content      TEXT NOT NULL,
            image_url    TEXT NOT NULL,
            created_at   TEXT NOT NULL DEFAULT ''
        )
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_feedback_replies_fid "
        "ON feedback_replies (feedback_id, created_at)"
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_feedback_replies_sender "
        "ON feedback_replies (sender_type, feedback_id)"
    )

    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS issue_logs (
            id           INTEGER PRIMARY KEY AUTOINCREMENT,
            feedback_id  INTEGER,
            user_uid     INTEGER NOT NULL DEFAULT 0,
            content      TEXT NOT NULL,
            status       INTEGER NOT NULL DEFAULT 0,
            created_at   TEXT NOT NULL DEFAULT ''
        )
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_issue_logs_created "
        "ON issue_logs (created_at)"
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_issue_logs_fid "
        "ON issue_logs (feedback_id)"
    )

    # v0.14.2：快捷语录（管理员回复话术库），全新独立表，不加外键
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS quick_replies (
            id         INTEGER PRIMARY KEY AUTOINCREMENT,
            content    TEXT NOT NULL,
            created_at TEXT NOT NULL DEFAULT ''
        )
        """
    )
    # 初始化 2 条默认语录：仅当表为空时插入，幂等不重复塞
    try:
        qr_count = conn.execute(
            "SELECT COUNT(*) AS c FROM quick_replies"
        ).fetchone()["c"]
    except Exception:  # noqa: BLE001 - 旧库可能还没有这张表，忽略后由 CREATE 兜底
        qr_count = 0
    if qr_count == 0:
        qr_now = _feedback_now()
        qr_defaults = [
            "您好，问题我们已经收到，正在排查，有进展会第一时间在这里回复您。",
            "麻烦补充一下出现问题的具体操作步骤和截图，我们尽快定位。",
        ]
        conn.executemany(
            "INSERT INTO quick_replies (content, created_at) VALUES (?, ?)",
            [(c0, qr_now) for c0 in qr_defaults],
        )

    # 防呆：1 号超管永远是管理员。即使有人绕过接口把库改了，重启也会自愈。
    conn.execute(
        "UPDATE users SET is_admin = 1 WHERE id = 1 AND COALESCE(is_admin, 0) <> 1"
    )


_MYSQL_REQUIRED_TABLES = (
    "users", "records", "accounts", "categories", "debts", "contacts",
    "notifications", "user_feedback", "admin_config", "app_settings",
    "ai_memory", "ai_feedback", "ai_correction_log", "system_tips",
    "icons", "user_icon_settings", "import_history", "login_attempts",
    "access_sessions", "email_verifications", "invest_platforms",
    "holdings", "dca_plans", "recurring_templates", "schema_migrations",
)


def _init_db_mysql_schema_guard():
    """MySQL 启动分支：只校验 + 幂等补列，**绝不生成 DDL**。

    「表结构 / 外键关系 / 索引完全不变」是防崩红线。database.init_db() 里那些
    CREATE TABLE 是 SQLite 方言（TEXT DEFAULT ''、AUTOINCREMENT、
    COALESCE() 函数索引……），直接翻译给 MySQL 会建出一张「差一点」的表：
    MySQL 8.0 的 TEXT 不允许字面量默认值、函数索引要双层括号，凭猜测改写
    等于拿线上账目赌。所以线上库必须先用经过核对的迁移脚本建好，本函数只负责：
      1. 校验核心表齐全，缺表立刻快速失败（fail fast，不静默降级成 SQLite）；
      2. 幂等补齐 v0.14.1 工单系统的两列；
      3. 打印 MySQL 版本，方便排障。
    """
    conn = get_conn()
    try:
        version = ""
        try:
            row = conn.execute("SELECT VERSION() AS v").fetchone()
            version = row["v"] if row else ""
        except Exception:  # noqa: BLE001 - 版本查询失败不影响主流程
            version = "unknown"
        print("[v0.14.1] MySQL 引擎已连接，版本：%s" % version, flush=True)

        rows = conn.execute(
            "SELECT name FROM sqlite_master WHERE type = 'table'"
        ).fetchall()
        existing = {row["name"] for row in rows}
        missing = [t for t in _MYSQL_REQUIRED_TABLES if t not in existing]
        if missing:
            raise RuntimeError(
                "MySQL 库缺少 %d 张表（%s）。为保证表结构/外键/索引与现有 SQLite 库"
                "完全一致，请先执行经过核对的建表与数据迁移脚本，再启动 Flask；"
                "本程序不会自动生成 MySQL DDL，也不会静默回退到 SQLite。"
                % (len(missing), ", ".join(missing))
            )
        print("[v0.14.1] MySQL 表结构校验通过：%d 张表齐全" % len(existing), flush=True)

        with conn:
            _ensure_feedback_ticket_schema(conn)
            # v0.14.2：只做幂等 ADD COLUMN 与「全新独立表」的 CREATE IF NOT EXISTS，
            # 不涉及任何既有表的重建，因此不违反「不自动改写线上 schema」的约束。
            _ensure_v0142_schema(conn)
            # v0.15：临时滚动通知也是全新独立表，同样只用 CREATE IF NOT EXISTS
            _ensure_temp_notice_schema(conn)
            # v0.15.2：截图去重指纹两列（同样只做幂等 ADD COLUMN）
            _ensure_record_fingerprint_schema(conn)
            # v0.16 Phase2：7 张全新独立表（标签/预算/分账/分期/退款/合并），
            # 只走 CREATE TABLE / INDEX IF NOT EXISTS，绝不 ALTER 既有表。
            ensure_phase2_tables(conn)
            # v0.16.3 定存：全新独立表 fixed_deposits。SQLite 版 DDL 的
            # TEXT NOT NULL DEFAULT '' 在 MySQL 8.0 会报 1101，因此走 MySQL 方言变体。
            _migrate_fixed_deposit_mysql(conn)
            # v0.16.4 发票：同样原因（TEXT DEFAULT '' / AUTOINCREMENT / 表达式列默认值），
            # invoices 也必须走 MySQL 方言变体，否则 MySQL 部署下建不出表、发票 4 个接口全 500。
            # 注意 invoices / fixed_deposits 都不在 _MYSQL_REQUIRED_TABLES 里（由本函数现建），
            # 所以漏挂时不会 fail-fast，只会静默缺表——改这里务必同步补上。
            _migrate_invoice_mysql(conn)
            # v0.16.21：records 两列只做幂等 ADD COLUMN（MySQL 退化可空 + 回填），
            # 既有表结构/索引零改动；必须排在发票之后、通知播报之前。
            _migrate_v01621_record_flags(conn)
            # v0.16.24：三张全新独立表（金价 / 订阅 / 日程），只 CREATE IF NOT EXISTS
            _migrate_v024_features_mysql(conn)
            # v0.16.24 账户类型：只 ADD COLUMN，既有 accounts 列零改动
            _migrate_v024_account_kinds(conn)
            # v0.16.27：accounts / records 各加 1 列 currency + 全局 exchange_rates 表
            _migrate_v027_currency(conn)
            # v0.16.53：AI 反馈 / 记忆 / 纠错日志补 user_id，历史数据归 1 号管理员
            _migrate_ai_isolation(conn)
            # v0.16.55：借贷归档 archived_at / 报销归档 reimbursement_archived
            _migrate_v01655_archive(conn)
            _boot_temp_notices(conn)
    finally:
        conn.close()


def init_db():
    """建表 + 兼容旧库升级。反复启动不会报错，旧库也不会丢数据。"""
    if sqlalchemy_db.is_mysql_runtime():
        _init_db_mysql_schema_guard()
        return
    conn = get_conn()
    # 这一轮是不是刚补的 sort_order 列：只有刚补时才按旧顺序回填，
    # 否则每次启动都会把用户拖拽出来的顺序重置回「按 id / rowid」
    categories_need_order = False
    accounts_need_order = False
    # v0.13.3：这一轮是不是刚给 accounts 补的 type 列——只有刚补时才回填
    # 「投资账户」分组的账户类型，否则每次启动都会把用户手动改过的类型重置回去
    accounts_need_type = False
    try:
        # 第一段：只做结构（DDL）。SQLite 的 DDL 会先提交已有事务，所以单独一段更清楚
        with conn:
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS records (
                    id       INTEGER PRIMARY KEY AUTOINCREMENT,
                    amount   REAL    NOT NULL,
                    category TEXT    NOT NULL,
                    note     TEXT    NOT NULL DEFAULT '',
                    date     TEXT    NOT NULL,
                    account  TEXT    NOT NULL DEFAULT '现金',
                    type     TEXT    NOT NULL DEFAULT 'expense',
                    formula  TEXT    NOT NULL DEFAULT '',
                    to_account TEXT  NOT NULL DEFAULT '',
                    fee      REAL    NOT NULL DEFAULT 0,
                    deleted_at TEXT,
                    is_reimbursable INTEGER NOT NULL DEFAULT 0,
                    reimbursement_contact_id INTEGER,
                    reimbursed_amount REAL NOT NULL DEFAULT 0,
                    total_reimbursement REAL NOT NULL DEFAULT 0,
                    reimbursement_archived INTEGER NOT NULL DEFAULT 0,
                    image_path TEXT NOT NULL DEFAULT '',
                    created_at TEXT NOT NULL DEFAULT ''
                )
                """
            )

            # 兼容 v0.01/v0.02 建的老表：那时没有 account 列。
            # ALTER TABLE ... ADD COLUMN 带非空默认值是安全操作，已有行自动填默认值，一行都不会丢
            columns = [row["name"] for row in conn.execute("PRAGMA table_info(records)")]
            if "account" not in columns:
                conn.execute(
                    "ALTER TABLE records ADD COLUMN account TEXT NOT NULL DEFAULT '现金'"
                )
            if "type" not in columns:
                conn.execute(
                    "ALTER TABLE records ADD COLUMN type TEXT NOT NULL DEFAULT 'expense'"
                )
            # v0.05 新增：账目指向分类表的外键。可空，老数据由下方回填
            if "category_id" not in columns:
                conn.execute("ALTER TABLE records ADD COLUMN category_id INTEGER")
            # v0.06 新增：公式留存、转账的转入账户与手续费
            if "formula" not in columns:
                conn.execute(
                    "ALTER TABLE records ADD COLUMN formula TEXT NOT NULL DEFAULT ''"
                )
            if "to_account" not in columns:
                conn.execute(
                    "ALTER TABLE records ADD COLUMN to_account TEXT NOT NULL DEFAULT ''"
                )
            if "fee" not in columns:
                conn.execute("ALTER TABLE records ADD COLUMN fee REAL NOT NULL DEFAULT 0")
            # v0.07 新增：软删除与报销。默认值让老数据保持「未删除、不报销、已报 0 元」
            if "deleted_at" not in columns:
                conn.execute("ALTER TABLE records ADD COLUMN deleted_at TEXT")
            if "is_reimbursable" not in columns:
                conn.execute(
                    "ALTER TABLE records ADD COLUMN is_reimbursable INTEGER NOT NULL DEFAULT 0"
                )
            if "reimbursement_contact_id" not in columns:
                conn.execute("ALTER TABLE records ADD COLUMN reimbursement_contact_id INTEGER")
            if "reimbursed_amount" not in columns:
                conn.execute(
                    "ALTER TABLE records ADD COLUMN reimbursed_amount REAL NOT NULL DEFAULT 0"
                )
            if "total_reimbursement" not in columns:
                conn.execute(
                    "ALTER TABLE records ADD COLUMN total_reimbursement REAL NOT NULL DEFAULT 0"
                )
            # v0.11 新增：截图记账的原图相对路径（空串表示没有截图）
            if "image_path" not in columns:
                conn.execute(
                    "ALTER TABLE records ADD COLUMN image_path TEXT NOT NULL DEFAULT ''"
                )
            # v0.11.4 新增：入库时间，10 分钟防重复检测靠它判断「最近刚记过没有」。
            # 老数据补空串，表示「时间未知」，不会被误判成刚才记的。
            if "created_at" not in columns:
                conn.execute(
                    "ALTER TABLE records ADD COLUMN created_at TEXT NOT NULL DEFAULT ''"
                )
            # v0.15.2 新增：截图去重指纹（L1 原图 sha256 / L2 交易单号），旧记录留空
            _ensure_record_fingerprint_schema(conn)
            conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_records_created ON records (created_at)"
            )
            # 账户表：name 主键，balance 当前余额，group_name 大类（资金/储蓄/投资）
            # sort_order 供「账户管理」里拖拽排序，新账户一律排到同组最后
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS accounts (
                    user_id    INTEGER NOT NULL DEFAULT 1,
                    name       TEXT NOT NULL,
                    balance    REAL NOT NULL DEFAULT 0,
                    group_name TEXT NOT NULL DEFAULT '资金账户',
                    sort_order INTEGER NOT NULL DEFAULT 0,
                    type       TEXT NOT NULL DEFAULT 'normal',
                    PRIMARY KEY (user_id, name)
                )
                """
            )
            account_columns = [
                row["name"] for row in conn.execute("PRAGMA table_info(accounts)")
            ]
            # v0.13.3 F6 双保险：type 直接写进 CREATE（新库一步到位），
            # 老库由下面的幂等 ALTER 补齐。只有「刚补列的那一次」才回填
            # group_name='投资账户' → type='investment'（accounts_need_type 标志控制）。
            if "type" not in account_columns:
                conn.execute(
                    "ALTER TABLE accounts ADD COLUMN type TEXT NOT NULL DEFAULT 'normal'"
                )
                accounts_need_type = True
            if "group_name" not in account_columns:
                # 老账户统一归到「资金账户」，用户之后可以在账户管理里改大类
                conn.execute(
                    "ALTER TABLE accounts ADD COLUMN group_name TEXT NOT NULL DEFAULT '资金账户'"
                )
            if "sort_order" not in account_columns:
                conn.execute(
                    "ALTER TABLE accounts ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0"
                )
                accounts_need_order = True

            # 分类表：parent_id 自关联实现两级分类。parent_id 为 NULL 即一级分类
            # F6 双保险：user_id / type 直接写进 CREATE（新库一步到位），
            # 老库仍由 _ensure_user_schema + _migrate_category_isolation 的幂等 ALTER 补齐
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS categories (
                    id         INTEGER PRIMARY KEY AUTOINCREMENT,
                    user_id    INTEGER NOT NULL DEFAULT 1,
                    name       TEXT    NOT NULL,
                    parent_id  INTEGER REFERENCES categories(id),
                    sort_order INTEGER NOT NULL DEFAULT 0,
                    type       TEXT    NOT NULL DEFAULT 'expense'
                )
                """
            )
            category_columns = [
                row["name"] for row in conn.execute("PRAGMA table_info(categories)")
            ]
            if "sort_order" not in category_columns:
                conn.execute(
                    "ALTER TABLE categories ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0"
                )
                categories_need_order = True
            if "type" not in category_columns:
                # v0.13.1：分类区分「支出 / 收入」，记账弹窗按收支严格过滤，互不串
                conn.execute(
                    "ALTER TABLE categories ADD COLUMN type TEXT NOT NULL DEFAULT 'expense'"
                )
            # 老分类无 type 一律按支出回填（历史账目几乎都是支出），幂等可重复执行
            conn.execute(
                "UPDATE categories SET type = 'expense' WHERE type IS NULL OR type = ''"
            )
            # v0.13.1：分类唯一性改由 `_migrate_category_isolation` 的
            # `uq_categories_user (user_id, COALESCE(parent_id,0), name)` 承担，
            # 这里**不再重建旧的全局 uq_categories**——跨用户同名是合法数据，
            # 每次启动重建它会直接撞 UNIQUE 约束导致 init_db 失败（App 起不来）。

            # 通知表（v0.06.2）：开发者发布，前台右上角信封图标里按发布倒序展示。
            # image_url 存 /static/uploads/xxx 这种站内相对路径，没有图就空串
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS notifications (
                    id           INTEGER PRIMARY KEY AUTOINCREMENT,
                    title        TEXT    NOT NULL,
                    content      TEXT    NOT NULL DEFAULT '',
                    image_url    TEXT    NOT NULL DEFAULT '',
                    publish_date TEXT    NOT NULL,
                    visible_at   TEXT    NOT NULL DEFAULT '',
                    status       TEXT    NOT NULL DEFAULT 'published'
                )
                """
            )
            # v0.11.1 新增：status 区分草稿与已发布。老表升级时补列，历史通知一律视为已发布
            notify_columns = [
                row["name"] for row in conn.execute("PRAGMA table_info(notifications)")
            ]
            if "status" not in notify_columns:
                conn.execute(
                    "ALTER TABLE notifications ADD COLUMN status TEXT NOT NULL DEFAULT 'published'"
                )
            # v0.11.7：visible_at = 生效时间，publish_date 只负责「展示时间」。
            # 老数据没有这一列：补列后把 publish_date 回填进去，历史通知立即可见
            if "visible_at" not in notify_columns:
                conn.execute(
                    "ALTER TABLE notifications ADD COLUMN visible_at TEXT NOT NULL DEFAULT ''"
                )
            conn.execute(
                "UPDATE notifications SET visible_at = publish_date "
                "WHERE visible_at IS NULL OR visible_at = ''"
            )
            # 前台只查 published，后台分开查草稿与已发布，状态索引避免全表扫
            conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_notifications_status "
                "ON notifications (status)"
            )

            # 站点级配置（v0.11.1）：目前只放访问密码（逗号分隔的加盐哈希）与验证超时分钟数。
            # 单行 key/value 结构，后续新配置直接加 key，不用再改表。
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS admin_config (
                    key   TEXT PRIMARY KEY,
                    value TEXT NOT NULL DEFAULT ''
                )
                """
            )
            # 访问会话（v0.11.1）：验证成功发一个随机 token，前端每次请求带上；
            # 服务端按 created_at + verify_timeout 判定是否过期，过期即要求重新输入密码。
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS access_sessions (
                    token      TEXT PRIMARY KEY,
                    created_at TEXT NOT NULL
                )
                """
            )

            # 通讯录（v0.07）：name 唯一，避免同一人建两遍导致借贷对不上账
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS contacts (
                    id       INTEGER PRIMARY KEY AUTOINCREMENT,
                    name     TEXT    NOT NULL UNIQUE,
                    identity TEXT    NOT NULL DEFAULT '',
                    phone    TEXT    NOT NULL DEFAULT '',
                    wechat   TEXT    NOT NULL DEFAULT ''
                )
                """
            )

            # 借贷（v0.07）：lend=我借出（对方欠我），borrow=我借入（我欠对方）
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS debts (
                    id         INTEGER PRIMARY KEY AUTOINCREMENT,
                    contact_id INTEGER NOT NULL REFERENCES contacts(id),
                    account    TEXT    NOT NULL DEFAULT '现金',
                    amount     REAL    NOT NULL,
                    type       TEXT    NOT NULL DEFAULT 'lend',
                    date       TEXT    NOT NULL,
                    status     TEXT    NOT NULL DEFAULT 'unpaid',
                    due_date   TEXT    NOT NULL DEFAULT '',
                    interest   REAL    NOT NULL DEFAULT 0,
                    image_path TEXT    NOT NULL DEFAULT '',
                    repaid     REAL    NOT NULL DEFAULT 0,
                    archived_at TEXT   NOT NULL DEFAULT ''
                )
                """
            )
            conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_debts_contact ON debts (contact_id)"
            )
            # 图标素材库（v0.12.3）：is_system=1 是内置图标（user_id=0），user_id>0 是用户上传
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS icons (
                    id         INTEGER PRIMARY KEY AUTOINCREMENT,
                    name       TEXT    NOT NULL DEFAULT '',
                    path       TEXT    NOT NULL,
                    is_system  INTEGER NOT NULL DEFAULT 0,
                    user_id    INTEGER NOT NULL DEFAULT 0,
                    created_at TEXT    DEFAULT CURRENT_TIMESTAMP
                )
                """
            )
            # 用户个性化：某个分类/账户用哪张图标
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS user_icon_settings (
                    user_id INTEGER NOT NULL,
                    kind    TEXT    NOT NULL,
                    name    TEXT    NOT NULL,
                    icon_id INTEGER NOT NULL,
                    PRIMARY KEY (user_id, kind, name)
                )
                """
            )
            # 软删除过滤是每条账单查询的必经条件，单独建索引
            conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_records_deleted ON records (deleted_at)"
            )

            # AI 反馈记忆库（v0.10）：AI 解析失败 / 用户纠正的原始文本与结构化结果都留档，
            # 后台「AI 反馈与记忆」Tab 里逐条看，标成 processed 表示这条已经消化进 Prompt 迭代。
            # parsed_json / corrected_json 存 JSON 字符串（TEXT），status 只认 pending / processed。
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS ai_feedback (
                    id             INTEGER PRIMARY KEY AUTOINCREMENT,
                    user_id        INTEGER NOT NULL DEFAULT 1,
                    raw_text       TEXT    NOT NULL,
                    parsed_json    TEXT,
                    corrected_json TEXT,
                    source         TEXT,
                    status         TEXT    DEFAULT 'pending',
                    created_at     TEXT    DEFAULT CURRENT_TIMESTAMP,
                    updated_at     TEXT
                )
                """
            )
            # 后台默认按状态筛选 + 按时间倒序，状态索引让这个查询不必全表扫
            conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_ai_feedback_status "
                "ON ai_feedback (status)"
            )

            # AI 纠错记忆库（v0.11.4）：用户人工纠正分类后留一条，
            # 下次解析前取最近 3 条注入 Prompt，让模型「记住」这位用户的叫法。
            # 和 ai_feedback 分开存：feedback 是待消化的原始反馈，memory 是已经确认的纠错结论。
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS ai_memory (
                    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
                    user_id            INTEGER NOT NULL DEFAULT 1,
                    original_text      TEXT    NOT NULL,
                    raw_category       TEXT,
                    corrected_category TEXT    NOT NULL,
                    note               TEXT,
                    created_at         TEXT    DEFAULT CURRENT_TIMESTAMP
                )
                """
            )

            # AI 纠错审计日志（v0.11.5）：气泡里多轮纠错、详情页改分类都留一条，
            # 后台「AI 纠错与反馈中心」右栏据此展示「改前 → 改后」对比。
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS ai_correction_log (
                    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
                    user_id            INTEGER NOT NULL DEFAULT 1,
                    record_id          INTEGER,
                    source             TEXT    NOT NULL DEFAULT 'bubble',
                    original_text      TEXT,
                    before_json        TEXT,
                    after_json         TEXT,
                    confidence         INTEGER,
                    auto_corrected_msg TEXT,
                    created_at         TEXT    DEFAULT CURRENT_TIMESTAMP
                )
                """
            )

            # v0.14.0：后台「提示文案管理」的文案库。toast() 优先取这里 is_active=1 的
            # 随机文案，接口不可用时才回退前端内置的颜文字保底文案。
            # type 走应用层白名单（success / error / info / warn），不加 CHECK，
            # 保持「新库 / 老库」结构一致。
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS system_tips (
                    id         INTEGER PRIMARY KEY AUTOINCREMENT,
                    type       TEXT    NOT NULL DEFAULT 'success',
                    content    TEXT    NOT NULL,
                    location   TEXT    NOT NULL DEFAULT '',
                    is_active  INTEGER NOT NULL DEFAULT 1,
                    created_at TEXT    NOT NULL DEFAULT ''
                )
                """
            )
            conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_system_tips_type ON system_tips (type, is_active)"
            )
            # v0.14.0：老库的 system_tips 没有 location 列（场景位置标签），
            # 新库建表时已直接带上，这里 PRAGMA 幂等检查，缺了才补，已有行自动填空串。
            tip_columns = [
                row["name"] for row in conn.execute("PRAGMA table_info(system_tips)")
            ]
            if "location" not in tip_columns:
                conn.execute(
                    "ALTER TABLE system_tips ADD COLUMN location TEXT NOT NULL DEFAULT ''"
                )
            conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_system_tips_location "
                "ON system_tips (location, is_active)"
            )

            # v0.14.0：设置弹窗「帮助与反馈」提交的用户反馈。
            # 与 v0.10 的 ai_feedback 分开存：ai_feedback 是 AI 解析纠错样本，
            # 这张表是用户找客服的问题单，后台「用户反馈」Tab 直接读它。
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS user_feedback (
                    id                INTEGER PRIMARY KEY AUTOINCREMENT,
                    user_id           INTEGER NOT NULL,
                    email             TEXT    NOT NULL DEFAULT '',
                    nickname          TEXT    NOT NULL DEFAULT '',
                    issue_description TEXT    NOT NULL DEFAULT '',
                    occur_date        TEXT    NOT NULL DEFAULT '',
                    image_path        TEXT    NOT NULL DEFAULT '',
                    contact_type      TEXT    NOT NULL DEFAULT '',
                    contact_info      TEXT    NOT NULL DEFAULT '',
                    created_at        TEXT    NOT NULL DEFAULT ''
                )
                """
            )
            conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_user_feedback_user "
                "ON user_feedback (user_id, created_at)"
            )
            conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_user_feedback_created "
                "ON user_feedback (created_at)"
            )

            # v0.14.0：帮助内容配置（FAQ / 快捷键 / 联系方式 / 反馈占位文案）。
            # 单行 key/value 配置表，缺 key 时由 _seed_help_settings 灌默认值，
            # 管理员在后台改过之后就算键已存在也不会被默认值覆盖。
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS app_settings (
                    key   TEXT PRIMARY KEY,
                    value TEXT NOT NULL DEFAULT ''
                )
                """
            )

        # v0.12：多用户基建（users / import_history / 核心表 user_id / 账户复合主键 / 1 号管理员）
        with conn:
            _ensure_user_schema(conn)

        # v0.16.61：复合索引必须建在 _ensure_user_schema 之后（新库此时 records 才有 user_id），
        # 否则全新数据库初始化会报 "no such column: user_id"。
        with conn:
            conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_records_user_date ON records (user_id, date)"
            )

        # v0.13.1：分类隔离迁移。**顺序不可调换**——必须在 _ensure_user_schema 之后
        # （categories 表此时才存在）、第二段 DML 之前（种子要用新的唯一索引语义）。
        # 迁移独占一个 with conn: 块（SQLite DDL 会隐式提交现有事务）
        with conn:
            _migrate_category_isolation(conn)

        # v0.13.3：投资体系迁移。**顺序不可调换**——必须在 _migrate_category_isolation
        # 之后（同属结构迁移段）、第二段 DML 之前（本段自己会 INSERT 默认子平台）。
        # 同样独占一个 with conn: 块（SQLite DDL 隐式提交）。
        with conn:
            _migrate_investment_schema(conn, accounts_need_type=accounts_need_type)

        # v0.13.4：邮箱验证码表（幂等）。挂在投资迁移之后、第二段 DML 之前。
        with conn:
            _migrate_email_verification(conn)

        # v0.14.1 工单系统：status / admin_reply 两列（幂等 ADD COLUMN，独占事务段）
        with conn:
            _ensure_feedback_ticket_schema(conn)

        # v0.14.2 RBAC + 工单扩容：补列 / 建新表 / 钉死 1 号超管（独占事务段）
        with conn:
            _ensure_v0142_schema(conn)

        # v0.15 临时滚动通知：全新独立表（幂等 CREATE IF NOT EXISTS）
        with conn:
            _ensure_temp_notice_schema(conn)

        # 同步协议 v1：旁路同步表（幂等 CREATE IF NOT EXISTS）。
        # 只在旁路建 sync_meta / sync_state，绝不 ALTER / DROP 任何业务表。
        with conn:
            _ensure_sync_schema(conn)

        # v0.16 Phase 2：标签 / 预算 / 分账 / 分期 / 退款 / 合并 7 张全新独立表。
        # 独占一个 with conn: 块（DDL 会隐式提交），只 CREATE IF NOT EXISTS，
        # records 表零改动；首页卡片偏好复用 app_settings，本节不建表。
        with conn:
            ensure_phase2_tables(conn)

        # v0.16.3 定存（FixedDeposit）：全新独立表（幂等 CREATE IF NOT EXISTS），
        # 只建 fixed_deposits，records / accounts 等既有表零改动。
        with conn:
            _migrate_fixed_deposit(conn)

        # v0.16.4 发票（Invoice）：全新独立表（幂等 CREATE IF NOT EXISTS），
        # 只建 invoices，records / accounts 等既有表零改动。
        with conn:
            _migrate_invoice(conn)

        # v0.16.21：账目「不计入收支」+ 来源标记。只 ADD COLUMN，独占事务段
        # （SQLite DDL 会隐式提交），必须在第二段 DML 之前完成，否则 INSERT 会缺列。
        with conn:
            _migrate_v01621_record_flags(conn)

        # v0.16.24：黄金 / 订阅 / 日程三张全新独立表（幂等 CREATE IF NOT EXISTS），
        # records / accounts 等既有表零改动。独占事务段，DDL 会隐式提交。
        with conn:
            _migrate_v024_features(conn)
            # v0.16.24 账户类型：accounts 只幂等 ADD COLUMN，既有列零改动
            _migrate_v024_account_kinds(conn)

        # v0.16.27：accounts / records 各加 1 列 currency（幂等 ADD COLUMN）+ 新建
        # 全局 exchange_rates 表（无 user_id，同 gold_prices 先例）。独占事务段。
        with conn:
            _migrate_v027_currency(conn)

        # v0.16.53：AI 反馈 / 记忆 / 纠错日志补 user_id（老库幂等 ADD COLUMN，默认归 1 号）
        with conn:
            _migrate_ai_isolation(conn)

        # v0.16.55：借贷与报销归档字段（老库幂等 ADD COLUMN）
        with conn:
            _migrate_v01655_archive(conn)

        # 第二段：补种子数据 + 回填老数据（DML，失败可以整体回滚）。
        # D5/F3：种子固定传 ADMIN_USER_ID，保持老用户 1 号的分类体系不动
        with conn:
            # v0.14.0：分类体系一次性迁移必须排在常规补种之前——
            # 先清洗「213」这类脏分类、清理无引用的旧默认分类，再按新体系补种，
            # 这样迁移日志里「脏分类先转挂到其他、再删除」的顺序才是可验证的。
            _migrate_v0140_taxonomy(conn)
            # v0.15.3：给存量用户补本轮新增的默认分类（只补新增项，不复活用户删过的）
            _migrate_v0153_new_categories(conn)
            # v0.16.33.2：分类再扩充（10 组支出 + 5 个收入），只给存量用户补新增名
            _migrate_v016331_new_categories(conn)
            _seed_categories(conn, ADMIN_USER_ID)
            _seed_income_categories(conn, ADMIN_USER_ID)
            _seed_accounts(conn)
            _seed_notifications(conn)
            # v0.14.1：记忆库默认纠错示例（幂等补种，不覆盖 / 不删除用户已有记忆）
            _seed_ai_memory_defaults(conn)
            _seed_system_tips(conn)
            # v0.14.0：老库的 6 条默认文案是先于 location 列存在的，补列后 location 全是空串，
            # 这里按「原文一字不改」的对应关系把场景位置补上（已有值的行不动，删光的也不复活）。
            _backfill_tip_locations(conn)
            # v0.14.0：帮助内容默认值（只补缺失的 key，管理员改过的内容不会被覆盖）
            _seed_help_settings(conn)
            _backfill_category_ids(conn)
            # 只有刚补列的那一次才回填：分类按 id、账户按 rowid，
            # 正好等于升级前「按创建先后」的显示顺序
            if categories_need_order:
                conn.execute("UPDATE categories SET sort_order = id")
            # 老账目里出现过的自定义账户也补进账户表，否则列表里查不到它
            conn.execute(
                "INSERT OR IGNORE INTO accounts (user_id, name, balance, group_name) "
                "SELECT DISTINCT user_id, account, 0, ? FROM records",
                (DEFAULT_GROUP,),
            )
            # 账户回填放在补账户之后：新补进来的行 rowid 最大，理应排最后
            if accounts_need_order:
                conn.execute("UPDATE accounts SET sort_order = rowid")
            # v0.15：预置 / 刷新默认维护通知（重启后自动播 5 分钟）
            _boot_temp_notices(conn)
            # v0.16.24：给所有已存在的用户按 uid 初始化 2026-2027 法定节假日日程。
            # INSERT OR IGNORE + 唯一键，重复启动零副作用；用户删掉的默认节日不会被复活。
            _seed_v024_holidays_for_all_users(conn)
    finally:
        conn.close()  # with 只管事务，连接必须手动关


# ---------------- 分类 ----------------

def get_category(category_id):
    """按 id 取一个分类，取不到返回 None（跨用户取不到 = 取不到，返回 None → 上层 400）。

    D19：WHERE **只校验 id + user_id，绝不加 is_disabled = 0**。
    停用只影响「新增场景的选项可见性」，不影响「历史账单的引用写入」。
    """
    conn = get_conn()
    try:
        row = conn.execute(
            "SELECT id, user_id, name, parent_id, type, icon_key, color, is_disabled, disabled_at "
            "  FROM categories WHERE id = ? AND user_id = ?",
            (category_id, _uid()),
        ).fetchone()
        return _row_to_category(row) if row is not None else None
    finally:
        conn.close()


def ensure_category(name, category_type="expense"):
    """按名字找一级分类，没有就建一个（兼容老前端直接传分类文本的写法）。
    category_type 决定新增分类的收支归属。新建的行落在当前上下文用户（_uid()）名下。"""
    conn = get_conn()
    try:
        with conn:
            new_id = _ensure_category(conn, name, None, category_type, _uid())
        row = conn.execute(
            "SELECT id, user_id, name, parent_id, type, icon_key, color, is_disabled, disabled_at "
            "  FROM categories WHERE id = ?",
            (new_id,),
        ).fetchone()
        return _row_to_category(row)
    finally:
        conn.close()


def list_categories_tree(include_disabled=False):
    """返回两级分类树：[{id, name, children: [...]}]，一级在前、按创建顺序排。

    v0.13.1 停用语义（P0）：
    - 默认 `include_disabled=False` → `WHERE user_id=? AND is_disabled=0`，新增场景的干净列表；
    - `include_disabled=True` 才返回全量，**只允许分类管理弹窗的「已停用」管理区使用**
      （D18：编辑态不给列表 API 加这个开关，走前端 record 自带字段零请求合成）；
    - 返回的节点**必带 is_disabled**。
    """
    conn = get_conn()
    try:
        sql = (
            "SELECT id, user_id, name, parent_id, type, icon_key, color, is_disabled, disabled_at "
            "  FROM categories WHERE user_id = ?"
        )
        if not include_disabled:
            sql += " AND is_disabled = 0"
        sql += " ORDER BY sort_order, id"
        rows = conn.execute(sql, (_uid(),)).fetchall()
    finally:
        conn.close()

    # 先摆一级，再往对应父级里塞二级。分两趟，避免依赖行的先后顺序
    tops = {}
    tree = []
    for row in rows:
        if row["parent_id"] is None:
            node = _row_to_category(row)
            tops[node["id"]] = node
            tree.append(node)
    for row in rows:
        if row["parent_id"] is not None:
            parent = tops.get(row["parent_id"])
            if parent is not None:  # 父级不存在的孤儿行直接跳过，不会渲染成幽灵节点
                parent["children"].append(_row_to_category(row))
    return tree


def create_category(name, parent_id=None, category_type="expense", icon_key="", color=""):
    """新建分类，返回 (分类字典, 错误信息)。parent_id 为空表示一级分类。

    category_type: 'expense' / 'income'，决定这个分类在记账弹窗里归哪个收支分组。
    A4：父级必须属于同一用户，否则 400（杜绝把子分类挂到别人的一级分类下）。
    F5：「SELECT 后 INSERT」在并发同名时会抛 IntegrityError，
        这里捕获后转成「已存在」文案，由 app.py 映射成 409（而不是 500）。
    """
    conn = get_conn()
    try:
        with conn:
            uid = _uid()
            if parent_id is not None:
                parent = conn.execute(
                    "SELECT id, parent_id FROM categories WHERE id = ? AND user_id = ?",
                    (parent_id, uid),
                ).fetchone()
                if parent is None:
                    return None, "父级分类不存在"
                if parent["parent_id"] is not None:
                    return None, "最多支持两级分类，二级分类下不能再建子分类"

            if parent_id is None:
                dup = conn.execute(
                    "SELECT id FROM categories WHERE user_id = ? AND name = ? AND parent_id IS NULL",
                    (uid, name),
                ).fetchone()
            else:
                dup = conn.execute(
                    "SELECT id FROM categories WHERE user_id = ? AND name = ? AND parent_id = ?",
                    (uid, name, parent_id),
                ).fetchone()
            if dup is not None:
                return None, "同级下已存在同名分类"

            sibling_order = conn.execute(
                "SELECT COALESCE(MAX(sort_order), 0) AS m FROM categories "
                "WHERE user_id = ? AND parent_id IS ?",
                (uid, parent_id),
            ).fetchone()["m"]
            cat_type = "income" if category_type == "income" else "expense"
            try:
                cur = conn.execute(
                    "INSERT INTO categories (user_id, name, parent_id, sort_order, type, icon_key, color) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?)",
                    (uid, name, parent_id, sibling_order + 1, cat_type, icon_key or "", color or ""),
                )
            except sqlite3.IntegrityError:
                # 并发窗口内的同名插入：转成「已存在」语义，app.py 靠这四个字判 409
                return None, "同级下已存在同名分类"
            # 同步钩子：分类新增
            _sync_write_meta(
                conn,
                "category",
                _sync_entity_key(uid, cur.lastrowid),
                str(cur.lastrowid),
                "upsert",
                _sync_row_payload(
                    conn, "categories", "id = ? AND user_id = ?", (cur.lastrowid, uid)
                )
                or {"user_id": uid, "id": cur.lastrowid, "name": name},
                user_id=uid,
            )
            return {
                "id": cur.lastrowid,
                "user_id": uid,
                "name": name,
                "parent_id": parent_id,
                "type": cat_type,
                "icon_key": icon_key or "",
                "color": color or "",
                "is_disabled": 0,
                "disabled_at": "",
                "children": [],
            }, None
    finally:
        conn.close()


def rename_category(category_id, name):
    """给分类改名，返回 (分类字典, 错误信息)。不支持改父级（改层级容易把历史账目搞乱）。"""
    conn = get_conn()
    try:
        with conn:
            uid = _uid()
            row = conn.execute(
                "SELECT id, name, parent_id, type FROM categories WHERE id = ? AND user_id = ?",
                (category_id, uid),
            ).fetchone()
            if row is None:
                return None, "分类不存在"

            if row["parent_id"] is None:
                dup = conn.execute(
                    "SELECT id FROM categories "
                    "WHERE user_id = ? AND name = ? AND parent_id IS NULL AND id <> ?",
                    (uid, name, category_id),
                ).fetchone()
            else:
                dup = conn.execute(
                    "SELECT id FROM categories "
                    "WHERE user_id = ? AND name = ? AND parent_id = ? AND id <> ?",
                    (uid, name, row["parent_id"], category_id),
                ).fetchone()
            if dup is not None:
                return None, "同级下已存在同名分类"

            conn.execute(
                "UPDATE categories SET name = ? WHERE id = ? AND user_id = ?",
                (name, category_id, uid),
            )
            # 账目里冗余存着分类名，改名要跟着改，否则列表还显示旧名字
            conn.execute(
                "UPDATE records SET category = ? WHERE category_id = ? AND user_id = ?",
                (name, category_id, uid),
            )
            updated = conn.execute(
                "SELECT id, user_id, name, parent_id, type, icon_key, color, is_disabled, disabled_at "
                "  FROM categories WHERE id = ?",
                (category_id,),
            ).fetchone()
            # 同步钩子：分类改名 / 编辑 → rev 自增
            _sync_write_meta(
                conn,
                "category",
                _sync_entity_key(uid, category_id),
                str(category_id),
                "upsert",
                _sync_row_payload(
                    conn, "categories", "id = ? AND user_id = ?", (category_id, uid)
                )
                or {"user_id": uid, "id": category_id, "name": name},
                user_id=uid,
            )
            return _row_to_category(updated), None
    finally:
        conn.close()


def delete_category(category_id):
    """删分类，返回 (是否删除, 错误信息)。有子分类或被账目使用就拒绝，避免出现悬空引用。"""
    conn = get_conn()
    try:
        with conn:
            uid = _uid()
            row = conn.execute(
                "SELECT id, name FROM categories WHERE id = ? AND user_id = ?",
                (category_id, uid),
            ).fetchone()
            if row is None:
                return False, "分类不存在"

            children = conn.execute(
                "SELECT COUNT(*) AS c FROM categories WHERE parent_id = ? AND user_id = ?",
                (category_id, uid),
            ).fetchone()["c"]
            if children:
                return False, "该分类下还有 %d 个子分类，请先删掉子分类" % children

            used = conn.execute(
                "SELECT COUNT(*) AS c FROM records "
                "WHERE user_id = ? AND category_id = ? AND deleted_at IS NULL",
                (uid, category_id),
            ).fetchone()["c"]
            if used:
                return False, "还有 %d 条账目在用这个分类，删了会让它们失去分类" % used

            deleted_payload = _sync_row_payload(
                conn, "categories", "id = ? AND user_id = ?", (category_id, uid)
            ) or {"user_id": uid, "id": category_id, "name": row["name"]}
            conn.execute("DELETE FROM categories WHERE id = ? AND user_id = ?", (category_id, uid))
            # 同步钩子：分类删除 → 墓碑
            _sync_write_meta(
                conn,
                "category",
                _sync_entity_key(uid, category_id),
                str(category_id),
                "delete",
                deleted_payload,
                user_id=uid,
            )
            return True, None
    finally:
        conn.close()


def _category_row(conn, category_id, user_id):
    """按 (id, user_id) 取一行完整分类，取不到返回 None（供停用 / 合并回读用）。"""
    return conn.execute(
        "SELECT id, user_id, name, parent_id, type, icon_key, color, is_disabled, disabled_at "
        "  FROM categories WHERE id = ? AND user_id = ?",
        (category_id, user_id),
    ).fetchone()


def _disable_category_scope(conn, user_id, category_id):
    """把 category_id 及其一级子分类批量置为停用，返回被置停用的 id 列表。

    项目最多两级（`create_category` 已禁止在二级分类下再建子分类），
    所以按 parent_id 处理一层就足够覆盖全部后代，无需递归。
    先按 id ASC 排好，保证返回的 id 列表稳定，便于前端与审计对齐。
    """
    rows = conn.execute(
        "SELECT id FROM categories WHERE user_id = ? AND (id = ? OR parent_id = ?) "
        "ORDER BY id",
        (user_id, category_id, category_id),
    ).fetchall()
    ids = [row["id"] for row in rows]
    if not ids:  # 调用方已校验存在，这里只是兜底防拼出空 IN ()
        return []
    placeholders = ",".join("?" for _ in ids)
    conn.execute(
        "UPDATE categories SET is_disabled = 1, disabled_at = datetime('now','localtime') "
        " WHERE user_id = ? AND id IN (%s)" % placeholders,
        [user_id] + ids,
    )
    return ids


def set_category_disabled(category_id, disabled):
    """停用 / 恢复一个分类，返回 (分类字典, 错误信息)。

    v0.13.1（T05 / D12 / D16）：`is_disabled` 是**唯一**停用判定列，`disabled_at` 只做审计留痕；
    「停用」≠「消失」——分类行永不被删除，历史账单里的引用仍然可回读（D19）。

    三条语义取舍（写死在代码里，改动需同步 docs/design-v0131.md）：
    1. **停用父分类时，其一级子分类一并停用**：父级不可选后，孤立的二级分类在默认列表里
       也渲染不出来（`list_categories_tree` 会跳过父级缺失的孤儿行），连带停用才是自洽状态。
    2. **恢复只恢复用户显式点击的那一个**：子分类需要用户自己逐个恢复，避免一次误点
       把用户此前故意停用的子分类全部复活（宁可少恢复，也不静默改用户意图）。
    3. **恢复子分类前必须先恢复父级**：父级仍停用时恢复子级会让「操作成功但默认树里看不见」，
       这种「成功但结果不对」比直接报错更伤用户，故前置拦成「请先恢复上级分类」。
    4. **幂等**：重复停用 / 重复恢复都返回成功，`disabled_at` 会刷新为「最近一次停用时间」，
       不抛错、不产生重复行。
    """
    conn = get_conn()
    try:
        with conn:
            uid = _uid()
            row = _category_row(conn, category_id, uid)
            if row is None:
                return None, "分类不存在"

            affected_ids = [category_id]
            if disabled:
                affected_ids = _disable_category_scope(conn, uid, category_id) or [category_id]
            else:
                # 取舍 3：父级仍停用时不允许恢复子级（否则子级在默认树里永远不显示）
                if row["parent_id"] is not None:
                    parent = _category_row(conn, row["parent_id"], uid)
                    if parent is not None and int(parent["is_disabled"] or 0):
                        return None, "请先恢复上级分类"
                # 取舍 2：只恢复这一条，子分类留给用户自己恢复
                conn.execute(
                    "UPDATE categories SET is_disabled = 0, disabled_at = NULL "
                    " WHERE id = ? AND user_id = ?",
                    (category_id, uid),
                )

            updated = _category_row(conn, category_id, uid)
            # 停用 / 恢复会连带影响父级的全部一级子分类，逐条写 upsert meta
            for cid in affected_ids:
                _sync_write_meta(
                    conn, "category", _sync_entity_key(uid, cid), str(cid), "upsert",
                    _sync_row_payload(
                        conn, "categories", "id = ? AND user_id = ?", (cid, uid)
                    ) or {"user_id": uid, "id": cid}, user_id=uid,
                )
            return _row_to_category(updated), None
    finally:
        conn.close()


def merge_categories(source_id, target_id):
    """把源分类合并进目标分类，返回 (结果字典, 错误信息)。

    v0.13.1（T05 / D12）：合并 = **迁移账目 + 停用源分类**，源分类不物理删除（D19）。
    两步必须同事务，任一步失败整体回滚。

    红线（改分类不改钱）：这里**只动 records 的 category_id / category 两个分类字段**，
    绝不触碰 amount / account / to_account / fee / type / 报销字段，也绝不碰 accounts.balance。
    分类只是标签，迁移标签不得产生任何金额副作用。

    校验顺序（错误文案要能被前端直接展示）：
    1. 源、目标都必须属于当前用户 → 否则「分类不存在」（跨用户不泄露他人分类是否存在）
    2. 源与目标相同 → 「不能合并到自己」
    3. 目标分类必须未停用 → 否则「目标分类已停用」
    4. 源与目标必须同一 type（支出不能并到收入）
    5. 目标不能是源的子分类（合并会把源连同子分类一起停用，那样目标会被自己停用）
    """
    conn = get_conn()
    try:
        with conn:
            uid = _uid()
            source = _category_row(conn, source_id, uid)
            if source is None:
                return None, "分类不存在"
            target = _category_row(conn, target_id, uid)
            if target is None:
                return None, "分类不存在"
            if source_id == target_id:
                return None, "不能合并到自己"
            if int(target["is_disabled"] or 0):
                return None, "目标分类已停用，请先恢复后再合并"
            source_type = source["type"] or "expense"
            target_type = target["type"] or "expense"
            if source_type != target_type:
                return None, "支出分类和收入分类不能互相合并"
            if target["parent_id"] is not None and target["parent_id"] == source_id:
                return None, "不能把父分类合并到它自己的子分类"

            # 第一步：迁移账目。category_id 指向目标，category 冗余名字同步（否则列表仍显示旧名）
            moved_ids = [
                r["id"] for r in conn.execute(
                    "SELECT id FROM records WHERE user_id = ? AND category_id = ?",
                    (uid, source_id),
                ).fetchall()
            ]
            cur = conn.execute(
                "UPDATE records SET category_id = ?, category = ? "
                " WHERE user_id = ? AND category_id = ?",
                (target_id, target["name"], uid, source_id),
            )
            moved = cur.rowcount if cur.rowcount and cur.rowcount > 0 else 0

            # 第二步：停用源分类（连同其一级子分类，理由见 _disable_category_scope）
            disabled_ids = _disable_category_scope(conn, uid, source_id)

            # 合并改了两类用户数据：被迁移分类的账目 + 被停用的分类，逐条写 meta
            for rid in moved_ids:
                _sync_write_meta(
                    conn, "record", _sync_entity_key(uid, rid), str(rid), "upsert",
                    _sync_row_payload(conn, "records", "id = ? AND user_id = ?", (rid, uid))
                    or {"user_id": uid, "id": rid}, user_id=uid,
                )
            for cid in disabled_ids:
                _sync_write_meta(
                    conn, "category", _sync_entity_key(uid, cid), str(cid), "upsert",
                    _sync_row_payload(
                        conn, "categories", "id = ? AND user_id = ?", (cid, uid)
                    ) or {"user_id": uid, "id": cid}, user_id=uid,
                )

            return {
                "source_id": source_id,
                "target_id": target_id,
                "moved": moved,
                "migrated_records": moved,
                "disabled_source_ids": disabled_ids,
                "source": _row_to_category(_category_row(conn, source_id, uid)),
                "target": _row_to_category(_category_row(conn, target_id, uid)),
            }, None
    finally:
        conn.close()


def reorder_categories(ids, parent_id=None):
    """按拖拽后的顺序重排某一级下的分类，返回错误信息（成功为 None）。

    只接受「同一父级」的完整 id 列表：一半一级、一半二级混着传会把树拖乱。
    """
    if not isinstance(ids, list) or not ids:
        return "ids 必须是非空数组"
    if len(ids) != len(set(ids)):
        return "ids 里有重复的分类"
    if any(isinstance(item, bool) or not isinstance(item, int) for item in ids):
        return "ids 必须全是整数"

    conn = get_conn()
    try:
        with conn:
            placeholders = ",".join("?" for _ in ids)
            rows = conn.execute(
                "SELECT id, parent_id FROM categories "
                "WHERE user_id = ? AND id IN (%s)" % placeholders,
                [_uid()] + list(ids),
            ).fetchall()
            if len(rows) != len(ids):
                return "有分类不存在，刷新后再试"
            for row in rows:
                if (row["parent_id"] or None) != (parent_id or None):
                    return "只能重排同一父级下的分类"
            for index, category_id in enumerate(ids):
                conn.execute(
                    "UPDATE categories SET sort_order = ? WHERE id = ? AND user_id = ?",
                    (index, category_id, _uid()),
                )
            return None
    finally:
        conn.close()


def get_all_categories():
    """当前用户的一级分类名字列表。给旧模板的下拉框用，保持向后兼容。"""
    conn = get_conn()
    try:
        rows = conn.execute(
            "SELECT name FROM categories "
            "WHERE user_id = ? AND parent_id IS NULL ORDER BY sort_order, id",
            (_uid(),),
        ).fetchall()
        return [row["name"] for row in rows]
    finally:
        conn.close()


# ---------------- 账户 ----------------

def _clean_account_type(value):
    """把账户类型收敛到白名单，非法 / 空值一律回落 'normal'（应用层校验，列上无 CHECK）。"""
    text = str(value or "").strip().lower()
    return text if text in ACCOUNT_TYPES else DEFAULT_ACCOUNT_TYPE


def _v024_clean_kind(value):
    text = str(value or "").strip().lower()
    return text if text in ACCOUNT_KINDS else DEFAULT_ACCOUNT_KIND


def _v024_decorate_account(account):
    """账户出参统一装饰：新旧字段一起给，老前端不读新键也完全不坏。"""
    kind = _v024_clean_kind(account.get("account_type"))
    account["account_type"] = kind
    account["account_kind"] = kind          # E1 前端首选别名
    account["credit_limit"] = round(float(account.get("credit_limit") or 0), 2)
    account["monthly_limit"] = round(float(account.get("monthly_limit") or 0), 2)
    account["used_this_month"] = round(float(account.get("used_this_month") or 0), 2)
    account["bill_day"] = int(account.get("bill_day") or 0)
    account["repay_day"] = int(account.get("repay_day") or 0)
    account["giver"] = str(account.get("giver") or "")
    account["usage_month"] = str(account.get("usage_month") or "")
    account["net_asset_included"] = 0 if kind == "family" else 1
    if kind == "credit":
        account["debt"] = round(abs(float(account.get("balance") or 0)), 2)
        account["available_credit"] = round(
            max(0.0, account["credit_limit"] + float(account.get("balance") or 0)), 2
        )
    elif kind == "family":
        account["remaining_monthly_limit"] = round(
            max(0.0, account["monthly_limit"] - account["used_this_month"]), 2
        )
    return account


def _v024_reset_family_usage(conn, uid):
    """跨月自动把亲情账户「本月已用」归零（幂等，只在月份真的变了时写）。

    S1-1（2026-12-13）：用 app_settings 记「上次重置月」（key 带 uid，按用户隔离）。
    本月已重置则直接 return，跳过两条 UPDATE 与写事务——读接口 list_accounts 不再
    每次都开写事务取写锁；跨月时月份对不上照常归零。app_settings 不可读时退回原逻辑
    （宁可多写一次，也不漏跨月重置）。
    """
    month = datetime.date.today().strftime("%Y-%m")
    key = "v024_family_usage_reset_month:%s" % int(uid)
    try:
        row = conn.execute(
            "SELECT value FROM app_settings WHERE key = ?", (key,)
        ).fetchone()
        if row is not None and str(row["value"]) == month:
            return
    except Exception:  # noqa: BLE001 - 标记表不可用时退回原重置逻辑
        pass
    try:
        with conn:
            conn.execute(
                "UPDATE accounts SET used_this_month = 0, usage_month = ? "
                "WHERE user_id = ? AND usage_month <> '' AND usage_month <> ?",
                (month, int(uid), month),
            )
            # 手动置位过额度但还没标月份的，补上当前月且不改数值（便于验收构造场景）
            conn.execute(
                "UPDATE accounts SET usage_month = ? "
                "WHERE user_id = ? AND (usage_month IS NULL OR usage_month = '')",
                (month, int(uid)),
            )
    except Exception:  # noqa: BLE001 - 重置失败不能挡住账户列表
        return
    try:
        with conn:
            conn.execute(
                "INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)",
                (key, month),
            )
    except Exception:  # noqa: BLE001 - 标记写失败不影响已完成的重置（幂等，下次会重写）
        pass


def list_accounts():
    """当前用户的账户列表（复合主键 user_id + name），余额统一收敛到两位小数。

    v0.13.3：多下发 `type`（normal / investment）。老前端不读这个键也完全不坏，
    符合「新增字段一律可空兼容」纪律（设计 §3.5 保障 2）。

    v0.14.0-TST：多下发 `market_value`（投资账户持仓市值）与 `total`（余额 + 市值）。
    `balance` 的语义**不变**，仍是账户可用资金，行内编辑/投资看板都照旧用它；
    只是「总资产」和资产页账户总额改为读 `total`，否则持仓市值就被漏算。
    口径与 `_row_to_holding()` 完全一致：current_price 为 0 时回落 cost_price。
    """
    conn = get_conn()
    try:
        _v024_reset_family_usage(conn, _uid())
        rows = conn.execute(
            "SELECT a.name, a.balance, a.group_name, a.type, a.currency,"
            "       a.account_type, a.credit_limit, a.monthly_limit, a.used_this_month,"
            "       a.bill_day, a.repay_day, a.giver, a.usage_month,"
            "       COALESCE(mv.market_value, 0) AS market_value"
            "  FROM accounts a"
            "  LEFT JOIN ("
            "      SELECT p.account AS account_name,"
            "             SUM(h.shares * CASE WHEN h.current_price > 0"
            "                                 THEN h.current_price ELSE h.cost_price END) AS market_value"
            "        FROM holdings h"
            "        JOIN invest_platforms p"
            "          ON p.id = h.platform_id AND p.user_id = h.user_id"
            "       WHERE h.user_id = ?"
            "       GROUP BY p.account"
            "  ) mv ON mv.account_name = a.name"
            " WHERE a.user_id = ?"
            " ORDER BY a.sort_order, a.rowid",
            (_uid(), _uid()),
        ).fetchall()
        accounts = []
        for row in rows:
            account = dict(row)
            account["balance"] = round(account["balance"] or 0, 2)
            account["type"] = _clean_account_type(account.get("type"))
            # v0.16.27：老账户 / NULL / 非法值一律 CNY，前端多拿一个字段也完全兼容
            account["currency"] = _v027_clean_currency(account.get("currency"))
            market_value = round(float(account.get("market_value") or 0), 2)
            account["market_value"] = market_value
            # 投资账户对外可见总额 = 可用资金 + 持仓市值；普通账户 market_value 恒 0
            account["total"] = round(account["balance"] + market_value, 2)

            accounts.append(_v024_decorate_account(account))
        return accounts
    finally:
        conn.close()


def list_accounts_cached():
    """请求内复用一份 list_accounts 结果，避免同请求重复查库+重复重置。

    交接铁律：**缓存 key 必须带 uid** —— Flask g 是请求级的，但同一请求里
    before_request 可能重设 current_user，故 key 里显式带上 uid，杜绝跨用户串数据。
    不在 Flask 请求上下文时（脚本 / 迁移 / 基准）退化为直接 list_accounts()，行为不变。
    """
    try:
        from flask import g, has_request_context

        if not has_request_context():
            return list_accounts()
        cache = getattr(g, "_zhz_accounts_cache", None)
        if cache is None:
            cache = {}
            g._zhz_accounts_cache = cache
        key = "uid:%s" % int(_uid())
        if key not in cache:
            cache[key] = list_accounts()
        return cache[key]
    except Exception:  # noqa: BLE001 - 缓存不可用一律退回直查，绝不挡住账户列表
        return list_accounts()


def list_accounts_grouped(accounts=None):
    """按大类分组返回账户：[{name: 大类, accounts: [...]}]，前端直接用 <optgroup>。

    S1-1：可接收调用方已取好的 accounts（请求内复用），为 None 时才自查，
    兼容 P1 基准脚本等老调用方。
    """
    if accounts is None:
        accounts = list_accounts()
    groups = [{"name": group, "accounts": []} for group in ACCOUNT_GROUPS]
    index = {group["name"]: group for group in groups}
    for account in accounts:
        index.get(account["group_name"], groups[0])["accounts"].append(account)
    return groups


def get_account_currency(name, uid=None):
    """单行取某账户的币种（按 uid 隔离），供记账回传自动继承的原币。

    S1-2（2026-12-13）：替代 app.py 里为拿一个币种而扫全量 list_accounts 的写法。
    归一规则与 list_accounts 完全一致（NULL / 空 / 非法 → CNY），账户不存在回落 CNY。
    """
    who = _uid() if uid is None else int(uid)
    conn = get_conn()
    try:
        row = conn.execute(
            "SELECT currency FROM accounts WHERE name = ? AND user_id = ?",
            (name, who),
        ).fetchone()
    finally:
        conn.close()
    return _v027_clean_currency(row["currency"] if row else None)


def create_account(name, group_name=DEFAULT_GROUP, balance=0, account_type=DEFAULT_ACCOUNT_TYPE,
                   kind=None, credit_limit=0, monthly_limit=0, used_this_month=0,
                   bill_day=0, repay_day=0, giver="", currency=None):
    """新建账户，返回 (账户字典, 错误信息)。同名账户只在当前用户空间内判重。

    v0.13.3：`account_type` 形参是**老功能类型**（normal / investment，落列 `type`）。
    v0.16.24：新增 `kind` 形参是新三类型（normal / credit / family，落列 `account_type`）。
    两者正交：一个信用卡账户可以是 `type=normal, kind=credit`。
    信贷账户 balance 存负数欠款：前端填欠款正数时后端自动取负。
    """
    account_type = _clean_account_type(account_type)
    kind = _v024_clean_kind(kind)
    balance = round(float(balance or 0), 2)
    if kind == "credit" and balance > 0:
        balance = -balance  # 契约：balance 存负数欠款，自动复用现有负债逻辑
    # v0.16.27：金额一律存原币，不换算入库；缺省 / 非法值回落 CNY（向后兼容）
    currency = _v027_clean_currency(currency)
    credit_limit = round(abs(float(credit_limit or 0)), 2)
    monthly_limit = round(abs(float(monthly_limit or 0)), 2)
    if kind == "family" and monthly_limit <= 0:
        monthly_limit = FAMILY_DEFAULT_MONTHLY_LIMIT
    used_this_month = round(max(0.0, float(used_this_month or 0)), 2)
    bill_day = max(0, min(int(bill_day or 0), 28))
    repay_day = max(0, min(int(repay_day or 0), 28))
    conn = get_conn()
    try:
        with conn:
            if group_name not in ACCOUNT_GROUPS:
                return None, "未知的账户大类：%s" % group_name
            exists = conn.execute(
                "SELECT name FROM accounts WHERE name = ? AND user_id = ?", (name, _uid())
            ).fetchone()
            if exists is not None:
                return None, "账户已存在"
            account_order = conn.execute(
                "SELECT COALESCE(MAX(sort_order), 0) AS m FROM accounts WHERE user_id = ?",
                (_uid(),),
            ).fetchone()["m"]
            conn.execute(
                "INSERT INTO accounts (user_id, name, balance, group_name, sort_order, type, "
                " currency, account_type, credit_limit, monthly_limit, used_this_month, "
                " bill_day, repay_day, giver, usage_month) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    _uid(),
                    name,
                    round(balance, 2),
                    group_name,
                    account_order + 1,
                    account_type,
                    currency,
                    kind,
                    credit_limit,
                    monthly_limit,
                    used_this_month,
                    bill_day,
                    repay_day,
                    _v024_str(giver, 255),
                    datetime.date.today().strftime("%Y-%m"),
                ),
            )
            if account_type == INVESTMENT_ACCOUNT_TYPE:
                ensure_default_platform(conn, name, _uid())
            # 同步钩子：账户新增（主键为 user_id + name）
            uid = _uid()
            _sync_write_meta(
                conn,
                "account",
                _sync_entity_key(uid, name),
                name,
                "upsert",
                _sync_row_payload(
                    conn, "accounts", "user_id = ? AND name = ?", (uid, name)
                )
                or {"user_id": uid, "name": name},
                user_id=uid,
            )
            return _v024_decorate_account({
                "name": name,
                "balance": round(balance, 2),
                "group_name": group_name,
                "type": account_type,
                "currency": currency,
                "account_type": kind,
                "credit_limit": credit_limit,
                "monthly_limit": monthly_limit,
                "used_this_month": used_this_month,
                "bill_day": bill_day,
                "repay_day": repay_day,
                "giver": _v024_str(giver, 255),
                "usage_month": datetime.date.today().strftime("%Y-%m"),
            }), None
    finally:
        conn.close()


def update_account(name, balance=None, group_name=None, account_type=None,
                   kind=None, credit_limit=None, monthly_limit=None, used_this_month=None,
                   bill_day=None, repay_day=None, giver=None, currency=None):
    """改账户余额 / 大类 / 功能类型，返回 (账户字典, 错误信息)。

    v0.13.3：`account_type` 可选。切到 investment 时幂等补「默认」子平台；
    切回 normal 时**不删**已有平台与持仓（用户可能只是临时关掉看板，数据必须留着）。
    """
    conn = get_conn()
    try:
        with conn:
            row = conn.execute(
                "SELECT name, balance, group_name, type, currency, account_type, credit_limit, "
                " monthly_limit, used_this_month, bill_day, repay_day, giver, usage_month "
                "FROM accounts WHERE name = ? AND user_id = ?",
                (name, _uid()),
            ).fetchone()
            if row is None:
                return None, "账户不存在"
            if group_name is not None and group_name not in ACCOUNT_GROUPS:
                return None, "未知的账户大类：%s" % group_name

            new_balance = round(row["balance"], 2) if balance is None else round(balance, 2)
            new_group = row["group_name"] if group_name is None else group_name
            new_type = (
                _clean_account_type(row["type"])
                if account_type is None
                else _clean_account_type(account_type)
            )
            new_kind = (
                _v024_clean_kind(row["account_type"])
                if kind is None else _v024_clean_kind(kind)
            )
            if new_kind == "credit" and new_balance > 0:
                new_balance = -new_balance  # 欠款一律负余额
            new_credit_limit = (
                round(float(row["credit_limit"] or 0), 2) if credit_limit is None
                else round(abs(float(credit_limit)), 2)
            )
            new_monthly_limit = (
                round(float(row["monthly_limit"] or 0), 2) if monthly_limit is None
                else round(abs(float(monthly_limit)), 2)
            )
            if new_kind == "family" and new_monthly_limit <= 0:
                new_monthly_limit = FAMILY_DEFAULT_MONTHLY_LIMIT
            new_used = (
                round(float(row["used_this_month"] or 0), 2) if used_this_month is None
                else round(max(0.0, float(used_this_month)), 2)
            )
            new_bill_day = (
                int(row["bill_day"] or 0) if bill_day is None else max(0, min(int(bill_day), 28))
            )
            new_repay_day = (
                int(row["repay_day"] or 0) if repay_day is None else max(0, min(int(repay_day), 28))
            )
            new_giver = str(row["giver"] or "") if giver is None else _v024_str(giver, 255)
            new_usage_month = str(row["usage_month"] or "") or datetime.date.today().strftime("%Y-%m")
            # v0.16.27：不传 currency 时保留原值（老账户读到的 NULL 收敛为 CNY）
            new_currency = _v027_clean_currency(
                row["currency"] if currency is None else currency
            )
            conn.execute(
                "UPDATE accounts SET balance = ?, group_name = ?, type = ?, currency = ?, "
                "account_type = ?, credit_limit = ?, monthly_limit = ?, used_this_month = ?, "
                "bill_day = ?, repay_day = ?, giver = ?, usage_month = ? "
                "WHERE name = ? AND user_id = ?",
                (
                    new_balance, new_group, new_type, new_currency, new_kind, new_credit_limit,
                    new_monthly_limit, new_used, new_bill_day, new_repay_day,
                    new_giver, new_usage_month, name, _uid(),
                ),
            )
            if new_type == INVESTMENT_ACCOUNT_TYPE:
                ensure_default_platform(conn, name, _uid())
            # 同步钩子：账户编辑 → rev 自增
            uid = _uid()
            _sync_write_meta(
                conn,
                "account",
                _sync_entity_key(uid, name),
                name,
                "upsert",
                _sync_row_payload(
                    conn, "accounts", "user_id = ? AND name = ?", (uid, name)
                )
                or {"user_id": uid, "name": name},
                user_id=uid,
            )
            return _v024_decorate_account({
                "name": name, "balance": new_balance, "group_name": new_group,
                "type": new_type, "currency": new_currency, "account_type": new_kind,
                "credit_limit": new_credit_limit, "monthly_limit": new_monthly_limit,
                "used_this_month": new_used, "bill_day": new_bill_day,
                "repay_day": new_repay_day, "giver": new_giver,
                "usage_month": new_usage_month,
            }), None
    finally:
        conn.close()


def adjust_account_balance(
    name,
    new_balance,
    generate_record=True,
    note="账户余额修改",
    category_id=None,
    record_date=None,
):
    """把账户余额直接改成 new_balance，并按差额可选补一笔流水（v0.14.0-TST）。

    与 `update_account()` 的区别：这里会算差额并**生成账单**，让「改余额」在流水里
    留下可追溯的一笔，而不是悄悄改数字。

    三个关键实现点：
    1. 余额用 UPDATE 直接覆盖，保证落库值精确等于用户输入（不受浮点累加影响）；
    2. 生成账单时裸插 records，**不调 add_record()**：add_record 会走 `_apply_effects`
       再把差额加一次余额，余额就变成 new_balance + diff；
    3. 差额绝对值 < 0.01 视为没变，只改余额、不生成流水，避免出现 0 元账单。
    """
    new_balance = round(float(new_balance), 2)
    conn = get_conn()
    try:
        with conn:
            uid = _uid()
            row = conn.execute(
                "SELECT name, balance FROM accounts WHERE name = ? AND user_id = ?",
                (name, uid),
            ).fetchone()
            if row is None:
                return None, "账户不存在"

            old_balance = round(float(row["balance"] or 0), 2)
            diff = round(new_balance - old_balance, 2)
            conn.execute(
                "UPDATE accounts SET balance = ? WHERE name = ? AND user_id = ?",
                (new_balance, name, uid),
            )

            record_id = None
            record_type = ""
            category_label = ""
            if generate_record and abs(diff) >= 0.01:
                record_type = "income" if diff > 0 else "expense"
                resolved_id = None
                resolved_name = ""
                # 用户显式选的分类优先；非法 / 越权 / 已删的 id 一律回落到「其他」
                if category_id is not None:
                    cat = conn.execute(
                        "SELECT id, name FROM categories WHERE id = ? AND user_id = ?",
                        (int(category_id), uid),
                    ).fetchone()
                    if cat is not None:
                        resolved_id = int(cat["id"])
                        resolved_name = cat["name"]
                if resolved_id is None:
                    cat = conn.execute(
                        "SELECT id, name FROM categories WHERE name = ? AND user_id = ? "
                        "ORDER BY (parent_id IS NOT NULL), id LIMIT 1",
                        (DEFAULT_CATEGORY, uid),
                    ).fetchone()
                    if cat is not None:
                        resolved_id = int(cat["id"])
                        resolved_name = cat["name"]
                if not resolved_name:
                    resolved_name = DEFAULT_CATEGORY

                cur = conn.execute(
                    "INSERT INTO records "
                    "(user_id, amount, category, category_id, note, date, account, type, "
                    " formula, to_account, fee, is_reimbursable, reimbursed_amount, "
                    " total_reimbursement, image_path, created_at) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', '', 0, 0, 0, 0, '', "
                    " datetime('now','localtime'))",
                    (
                        uid,
                        round(abs(diff), 2),
                        resolved_name,
                        resolved_id,
                        (note or "").strip() or "账户余额修改",
                        normalize_date(record_date or datetime.date.today().isoformat()),
                        name,
                        record_type,
                    ),
                )
                record_id = cur.lastrowid
                category_label = resolved_name

            uid = _uid()
            _sync_bulk_upsert(
                conn, "account", "accounts", "user_id = ? AND name = ?", (uid, name),
                local_id_column="name", uid=uid,
            )
            if record_id:
                _sync_write_meta(
                    conn, "record", _sync_entity_key(uid, record_id), str(record_id),
                    "upsert",
                    _sync_row_payload(conn, "records", "id = ? AND user_id = ?", (record_id, uid))
                    or {"user_id": uid, "id": record_id}, user_id=uid,
                )
            return {
                "account": name,
                "old_balance": old_balance,
                "balance": new_balance,
                "diff": diff,
                "record_id": record_id,
                "record_type": record_type,
                "record_amount": round(abs(diff), 2) if record_id else 0.0,
                "category": category_label,
            }, None
    finally:
        conn.close()


def delete_account(name):
    """删账户，返回 (是否删除, 错误信息)。还有账目引用它就不让删。

    v0.13.3 级联：删账户必须同时删掉它的投资平台 → 持仓 → 定投计划（设计 F5）。
    少了这一步会留下一批「账户没了但平台和持仓还在」的孤儿数据，看板再也查不到。
    """
    conn = get_conn()
    try:
        with conn:
            row = conn.execute(
                "SELECT name FROM accounts WHERE name = ? AND user_id = ?", (name, _uid())
            ).fetchone()
            if row is None:
                return False, "账户不存在"

            used = conn.execute(
                "SELECT COUNT(*) AS c FROM records "
                "WHERE user_id = ? "
                "  AND (account = ? OR (type = 'transfer' AND to_account = ?)) "
                "  AND deleted_at IS NULL",
                (_uid(), name, name),
            ).fetchone()["c"]
            if used:
                return False, "还有 %d 条账目和这个账户有关，先处理掉再删" % used

            uid = _uid()
            deleted_payload = _sync_row_payload(
                conn, "accounts", "user_id = ? AND name = ?", (uid, name)
            ) or {"user_id": uid, "name": name}
            _cascade_delete_invest(conn, name, uid)
            conn.execute("DELETE FROM accounts WHERE name = ? AND user_id = ?", (name, uid))
            # 同步钩子：账户删除 → 墓碑
            _sync_write_meta(
                conn,
                "account",
                _sync_entity_key(uid, name),
                name,
                "delete",
                deleted_payload,
                user_id=uid,
            )
            return True, None
    finally:
        conn.close()


def rename_account(old_name, new_name):
    """账户改名（v0.11.6）：当前用户的主键 + 账目/借贷/投资平台引用一起改。"""
    old_name = str(old_name or "").strip()
    new_name = str(new_name or "").strip()
    if not old_name:
        return None, "原账户名不能为空"
    if not new_name:
        return None, "新账户名不能为空"

    conn = get_conn()
    try:
        with conn:
            row = conn.execute(
                "SELECT name, balance, group_name, type FROM accounts "
                "WHERE name = ? AND user_id = ?",
                (old_name, _uid()),
            ).fetchone()
            if row is None:
                return None, "账户不存在"
            if new_name == old_name:
                return {
                    "name": old_name,
                    "balance": round(row["balance"], 2),
                    "group_name": row["group_name"],
                    "type": _clean_account_type(row["type"]),
                }, None
            exists = conn.execute(
                "SELECT name FROM accounts WHERE name = ? AND user_id = ?", (new_name, _uid())
            ).fetchone()
            if exists is not None:
                return None, "账户名「%s」已存在" % new_name

            uid = _uid()
            # 改名会抹掉旧主键，必须在 UPDATE 之前留存旧行作为 delete 墓碑 payload
            old_payload_before = _sync_row_payload(
                conn, "accounts", "user_id = ? AND name = ?", (uid, old_name)
            )
            conn.execute(
                "UPDATE accounts SET name = ? WHERE name = ? AND user_id = ?",
                (new_name, old_name, uid),
            )
            conn.execute(
                "UPDATE records SET account = ? WHERE account = ? AND user_id = ?",
                (new_name, old_name, uid),
            )
            conn.execute(
                "UPDATE records SET to_account = ? WHERE to_account = ? AND user_id = ?",
                (new_name, old_name, _uid()),
            )
            conn.execute(
                "UPDATE debts SET account = ? WHERE account = ? AND user_id = ?",
                (new_name, old_name, _uid()),
            )
            # v0.13.3 级联：投资平台按**账户名**引用账户（设计 U1），改名不改这里的话，
            # 改个账户名就会让该账户下所有持仓「找不到家」（设计 F6）。
            conn.execute(
                "UPDATE invest_platforms SET account = ? "
                "WHERE account = ? AND user_id = ?",
                (new_name, old_name, _uid()),
            )
            # 账户改名：旧 entity_key 写 delete 墓碑，新 entity_key 写 upsert；
            # 所有引用该账户的账目 / 借贷 / 投资平台也逐条同步。
            old_payload = old_payload_before
            if old_payload:
                _sync_write_meta(
                    conn, "account", _sync_entity_key(uid, old_name), old_name,
                    "delete", old_payload, user_id=uid,
                )
            _sync_bulk_upsert(
                conn, "account", "accounts", "user_id = ? AND name = ?", (uid, new_name),
                local_id_column="name", uid=uid,
            )
            _sync_bulk_upsert(
                conn, "record", "records",
                "user_id = ? AND (account = ? OR to_account = ?)", (uid, new_name, new_name),
                uid=uid,
            )
            _sync_bulk_upsert(
                conn, "debt", "debts", "user_id = ? AND account = ?", (uid, new_name), uid=uid
            )
            _sync_bulk_upsert(
                conn, "invest_platform", "invest_platforms",
                "user_id = ? AND account = ?", (uid, new_name), uid=uid,
            )
            return {
                "name": new_name,
                "balance": round(row["balance"], 2),
                "group_name": row["group_name"],
                "type": _clean_account_type(row["type"]),
            }, None
    finally:
        conn.close()


def merge_account(source, target):
    """把 source 账户合并进 target（v0.11.6），两个账户都必须在当前用户空间。"""
    source = str(source or "").strip()
    target = str(target or "").strip()
    if not source or not target:
        return None, "源账户与目标账户都不能为空"
    if source == target:
        return None, "不能合并到它自己"

    conn = get_conn()
    try:
        with conn:
            src = conn.execute(
                "SELECT name, balance, group_name, type FROM accounts "
                "WHERE name = ? AND user_id = ?",
                (source, _uid()),
            ).fetchone()
            if src is None:
                return None, "账户「%s」不存在" % source
            tgt = conn.execute(
                "SELECT name, balance, group_name, type FROM accounts "
                "WHERE name = ? AND user_id = ?",
                (target, _uid()),
            ).fetchone()
            if tgt is None:
                return None, "账户「%s」不存在" % target

            new_balance = round(float(src["balance"] or 0) + float(tgt["balance"] or 0), 2)
            conn.execute(
                "UPDATE accounts SET balance = ? WHERE name = ? AND user_id = ?",
                (new_balance, target, _uid()),
            )
            conn.execute(
                "UPDATE records SET account = ? WHERE account = ? AND user_id = ?",
                (target, source, _uid()),
            )
            conn.execute(
                "UPDATE records SET to_account = ? WHERE to_account = ? AND user_id = ?",
                (target, source, _uid()),
            )
            conn.execute(
                "UPDATE debts SET account = ? WHERE account = ? AND user_id = ?",
                (target, source, _uid()),
            )
            # v0.13.3 级联：源账户的投资平台迁到目标账户；目标已有同名平台则合并持仓后删源平台
            _cascade_merge_invest(conn, source, target, _uid())
            conn.execute(
                "DELETE FROM accounts WHERE name = ? AND user_id = ?", (source, _uid())
            )
            return {
                "name": target,
                "balance": new_balance,
                "group_name": tgt["group_name"],
                "type": _clean_account_type(tgt["type"]),
            }, None
    finally:
        conn.close()


def set_records_category(record_ids, category_name):
    """批量改分类（v0.11.6）：只动 category / category_id，不重算余额。"""
    if not isinstance(record_ids, (list, tuple)) or not record_ids:
        return 0, "record_ids 必须是非空数组"
    try:
        ids = [int(item) for item in record_ids]
    except (TypeError, ValueError):
        return 0, "record_ids 里必须都是整数"

    try:
        category = ensure_category(category_name)
    except RecordError as error:
        return 0, str(error)

    conn = get_conn()
    try:
        with conn:
            changed = 0
            for record_id in ids:
                cursor = conn.execute(
                    "UPDATE records SET category = ?, category_id = ? "
                    "WHERE id = ? AND user_id = ? AND deleted_at IS NULL",
                    (category["name"], category["id"], record_id, _uid()),
                )
                changed += cursor.rowcount
            _sync_bulk_upsert(
                conn, "record", "records",
                "user_id = ? AND id IN (%s)" % ",".join("?" for _ in ids),
                [_uid()] + ids, uid=_uid(),
            )
            return changed, None
    finally:
        conn.close()


def reorder_accounts(names):
    """按拖拽后的顺序重排当前用户的账户。"""
    if not isinstance(names, list) or not names:
        return "names 必须是非空数组"
    if len(names) != len(set(names)):
        return "names 里有重复的账户"

    conn = get_conn()
    try:
        with conn:
            rows = conn.execute(
                "SELECT name FROM accounts WHERE user_id = ? AND name IN (%s)"
                % ",".join("?" for _ in names),
                [_uid()] + names,
            ).fetchall()
            if len(rows) != len(names):
                return "有账户不存在，刷新后再试"
            for index, name in enumerate(names):
                conn.execute(
                    "UPDATE accounts SET sort_order = ? WHERE name = ? AND user_id = ?",
                    (index, name, _uid()),
                )
            # 账户排序属于用户私有数据（契约 §2.2 account 含 sort_order）
            _sync_bulk_upsert(
                conn, "account", "accounts",
                "user_id = ? AND name IN (%s)" % ",".join("?" for _ in names),
                [_uid()] + names, local_id_column="name", uid=_uid(),
            )
            return None
    finally:
        conn.close()


def get_all_accounts():
    """账户名字列表。给旧模板的下拉框用，保持向后兼容。"""
    return [account["name"] for account in list_accounts()]


# ---------------- 投资（v0.13.3） ----------------
#
# 资金口径（team-lead 决策 B —— 与 v0.13.3 设计文档 §3.7 第 7 条不同，**以决策 B 为准**）：
#   ① accounts.balance = 该账户的「可用资金」，永不含持仓市值；
#   ② 买入 = 扣 balance + 写（或加仓）holdings，**不写 records**。
#      理由：需求原文是「买入 → 直接写入 holdings」，且只有转入 / 转出走 records。
#      若按 expense + 分类「投资买入」写 records，「买入 1000 元」会让本月支出凭空多 1000，
#      那不是支出。因此勾稽口径改为：
#          账户可用资金 + 持仓成本市值 = 累计转入 - 累计转出
#   ③ 删除持仓 = 撤销式清仓：balance 加回累计成本（≡ 成本价 × 份额）并删 holdings；
#   ④ ②③的「改 balance + 改 holdings」必须在**同一个 with conn: 事务**里完成。
# 全项目只有 buy_holding / liquidate_holding 两处能动这两张表，
# app.py 里禁止出现第二条扣款路径。


def _row_to_platform(row):
    """平台行 → 字典。holding_count / market_value 由调用方按需补。"""
    return {
        "id": int(row["id"]),
        "user_id": int(row["user_id"]),
        "account": row["account"],
        "name": row["name"],
        "sort_order": int(row["sort_order"] or 0),
        "created_at": row["created_at"] or "",
    }


def _row_to_holding(row):
    """持仓行 → 字典。**市值 / 盈亏只在服务端算**（设计 §8：禁止前端二次计算）。

    D8：current_price 存 0 表示还没同步过行情，读取时统一回落 cost_price；
    同步过之后（v0.14.4 起 /api/invest/quotes/sync 会写这一列）就用行情价。
    `price` 始终是对外可见的单价，前端零改动。
    D9：day_pl 仍是占位 —— 行情接口给的 prev_close 没有入库存，当日盈亏要等
    下一轮补 prev_close 列（改表结构需单独评审，本轮不动）。
    """
    shares = round(float(row["shares"] or 0), 4)
    cost_price = round(float(row["cost_price"] or 0), 4)
    current_price = round(float(row["current_price"] or 0), 4)
    # 唯一的「价格回落」逻辑：有行情价用行情价，没有就用成本价
    price = current_price if current_price > 0 else cost_price
    cost_total = round(float(row["cost_total"] or 0), 2)
    market_value = round(shares * price, 2)
    profit = round(market_value - cost_total, 2)
    profit_percent = round(profit / cost_total * 100, 2) if cost_total > 0 else 0.0
    return {
        "id": int(row["id"]),
        "user_id": int(row["user_id"]),
        "platform_id": int(row["platform_id"]),
        "ticker": row["ticker"] or "",
        "name": row["name"],
        "asset_type": row["asset_type"] or DEFAULT_ASSET_TYPE,
        "shares": shares,
        "cost_price": cost_price,
        "current_price": current_price,
        "price": price,
        # v0.14.4：告诉前端这个单价是行情价还是成本价回落，界面据此标注「行情/成本」
        "price_source": "market" if current_price > 0 else "cost",
        "cost_total": cost_total,
        "market_value": market_value,
        "pl": profit,
        "pl_percent": profit_percent,
        "record_id": row["record_id"],
        "created_at": row["created_at"] or "",
        "updated_at": row["updated_at"] or "",
        "day_pl": {"amount": 0.0, "percent": 0.0, "available": False},
    }


def _row_to_dca(row):
    """定投计划行 → 字典。"""
    return {
        "id": int(row["id"]),
        "user_id": int(row["user_id"]),
        "holding_id": int(row["holding_id"]),
        "amount": round(float(row["amount"] or 0), 2),
        "frequency": row["frequency"] or DEFAULT_DCA_FREQUENCY,
        "next_date": row["next_date"] or "",
        "status": row["status"] or DEFAULT_DCA_STATUS,
        "created_at": row["created_at"] or "",
    }


def _clean_asset_type(value):
    """资产类型收敛到白名单，非法值回落 fund（AI 乱吐词不该让建仓失败）。"""
    text = str(value or "").strip().lower()
    return text if text in INVEST_ASSET_TYPES else DEFAULT_ASSET_TYPE


def _clean_frequency(value):
    """定投频率收敛到白名单，非法值回落 monthly。"""
    text = str(value or "").strip().lower()
    return text if text in DCA_FREQUENCIES else DEFAULT_DCA_FREQUENCY


def _clean_dca_status(value):
    """定投状态收敛到白名单，非法值回落 active。"""
    text = str(value or "").strip().lower()
    return text if text in DCA_STATUSES else DEFAULT_DCA_STATUS


def _account_row(conn, account_name, user_id):
    """取指定用户的账户行；不存在返回 None。"""
    return conn.execute(
        "SELECT name, balance, group_name, type FROM accounts "
        "WHERE name = ? AND user_id = ?",
        (account_name, user_id),
    ).fetchone()


def _require_invest_account(conn, account_name, user_id):
    """校验「账户存在 且 是投资账户」，返回 (账户行, 错误信息)。

    跨用户 / 不存在走**同一条文案**，由上层统一映射成 404，不泄露资源的存在性。
    """
    name = str(account_name or "").strip()
    if not name:
        return None, "请先指定投资账户"
    row = _account_row(conn, name, user_id)
    if row is None:
        return None, "账户「%s」不存在" % name
    if _clean_account_type(row["type"]) != INVESTMENT_ACCOUNT_TYPE:
        return None, "「%s」不是投资账户，请先在账户管理里切换账户类型" % name
    return row, None


def _platform_row(conn, platform_id, user_id):
    """取平台行；不存在 / 跨用户 / 非整数 id 一律返回 None（统一按「不存在」处理）。"""
    try:
        pid = int(platform_id)
    except (TypeError, ValueError):
        return None
    return conn.execute(
        "SELECT * FROM invest_platforms WHERE id = ? AND user_id = ?", (pid, user_id)
    ).fetchone()


def _holding_row(conn, holding_id, user_id):
    """取持仓行；不存在 / 跨用户 / 非整数 id 一律返回 None。"""
    try:
        hid = int(holding_id)
    except (TypeError, ValueError):
        return None
    return conn.execute(
        "SELECT * FROM holdings WHERE id = ? AND user_id = ?", (hid, user_id)
    ).fetchone()


def _dca_row(conn, plan_id, user_id):
    """取定投计划行；不存在 / 跨用户 / 非整数 id 一律返回 None。"""
    try:
        did = int(plan_id)
    except (TypeError, ValueError):
        return None
    return conn.execute(
        "SELECT * FROM dca_plans WHERE id = ? AND user_id = ?", (did, user_id)
    ).fetchone()


def _holding_by_name(conn, platform_id, name, user_id, exclude_id=None):
    """按「同平台 + 同名」找持仓，用于加仓判定与改名查重。"""
    sql = (
        "SELECT * FROM holdings WHERE user_id = ? AND platform_id = ? AND name = ?"
    )
    params = [user_id, platform_id, name]
    if exclude_id is not None:
        sql += " AND id <> ?"
        params.append(exclude_id)
    return conn.execute(sql, params).fetchone()


def ensure_default_platform(conn, account_name, user_id=None):
    """保证某投资账户下有一个「默认」子平台，返回平台 id。

    幂等：靠 `uq_ip_user_account_name` 唯一索引 + INSERT OR IGNORE，重复调用行数不增长。
    必须在调用方的事务里执行（不自己开关连接）。
    """
    uid = _resolve_user_id(user_id)
    conn.execute(
        "INSERT OR IGNORE INTO invest_platforms (user_id, account, name, sort_order) "
        "VALUES (?, ?, ?, 0)",
        (uid, account_name, INVEST_PLATFORM_DEFAULT),
    )
    row = conn.execute(
        "SELECT id FROM invest_platforms WHERE user_id = ? AND account = ? AND name = ?",
        (uid, account_name, INVEST_PLATFORM_DEFAULT),
    ).fetchone()
    return int(row["id"]) if row is not None else None


def _cascade_delete_invest(conn, account_name, user_id):
    """删账户时级联清理：定投计划 → 持仓 → 平台（设计 F5）。

    不做这一步会留下「账户没了但平台/持仓还在」的孤儿数据，看板永远查不到。
    """
    platforms = conn.execute(
        "SELECT id FROM invest_platforms WHERE user_id = ? AND account = ?",
        (user_id, account_name),
    ).fetchall()
    for platform in platforms:
        holdings = conn.execute(
            "SELECT id FROM holdings WHERE user_id = ? AND platform_id = ?",
            (user_id, platform["id"]),
        ).fetchall()
        for holding in holdings:
            conn.execute(
                "DELETE FROM dca_plans WHERE user_id = ? AND holding_id = ?",
                (user_id, holding["id"]),
            )
        conn.execute(
            "DELETE FROM holdings WHERE user_id = ? AND platform_id = ?",
            (user_id, platform["id"]),
        )
    conn.execute(
        "DELETE FROM invest_platforms WHERE user_id = ? AND account = ?",
        (user_id, account_name),
    )


def _merge_platform_holdings(conn, source_platform_id, target_platform_id, user_id):
    """把源平台的持仓并进目标平台（账户合并时用）。

    同名持仓走**加权合并**：份额相加、成本相加、成本价重算；定投计划改挂到存活的持仓上，
    不静默丢数据。不同名的直接改 platform_id。
    """
    holdings = conn.execute(
        "SELECT * FROM holdings WHERE user_id = ? AND platform_id = ?",
        (user_id, source_platform_id),
    ).fetchall()
    for holding in holdings:
        same = _holding_by_name(conn, target_platform_id, holding["name"], user_id)
        if same is None:
            conn.execute(
                "UPDATE holdings SET platform_id = ? WHERE id = ? AND user_id = ?",
                (target_platform_id, holding["id"], user_id),
            )
            continue
        new_shares = round(float(same["shares"] or 0) + float(holding["shares"] or 0), 4)
        new_cost = round(float(same["cost_total"] or 0) + float(holding["cost_total"] or 0), 2)
        new_price = round(new_cost / new_shares, 4) if new_shares > 0 else 0.0
        conn.execute(
            "UPDATE holdings SET shares = ?, cost_total = ?, cost_price = ?, "
            "updated_at = CURRENT_TIMESTAMP WHERE id = ? AND user_id = ?",
            (new_shares, new_cost, new_price, same["id"], user_id),
        )
        conn.execute(
            "UPDATE dca_plans SET holding_id = ? WHERE user_id = ? AND holding_id = ?",
            (same["id"], user_id, holding["id"]),
        )
        conn.execute(
            "DELETE FROM holdings WHERE id = ? AND user_id = ?", (holding["id"], user_id)
        )


def _cascade_merge_invest(conn, source_account, target_account, user_id):
    """账户合并时级联迁移投资平台（设计 F5）。

    目标账户已有同名平台 → 合并持仓后删源平台；否则直接把平台改挂到目标账户。
    """
    platforms = conn.execute(
        "SELECT id, name FROM invest_platforms WHERE user_id = ? AND account = ?",
        (user_id, source_account),
    ).fetchall()
    for platform in platforms:
        same = conn.execute(
            "SELECT id FROM invest_platforms WHERE user_id = ? AND account = ? AND name = ?",
            (user_id, target_account, platform["name"]),
        ).fetchone()
        if same is None:
            conn.execute(
                "UPDATE invest_platforms SET account = ? WHERE id = ? AND user_id = ?",
                (target_account, platform["id"], user_id),
            )
        else:
            _merge_platform_holdings(conn, platform["id"], same["id"], user_id)
            conn.execute(
                "DELETE FROM invest_platforms WHERE id = ? AND user_id = ?",
                (platform["id"], user_id),
            )


def list_invest_platforms(account_name):
    """某投资账户下的平台列表（带持仓数与市值），返回 (列表, 错误信息)。"""
    conn = get_conn()
    try:
        with conn:
            account, error = _require_invest_account(conn, account_name, _uid())
            if error is not None:
                return None, error
            rows = conn.execute(
                "SELECT * FROM invest_platforms WHERE user_id = ? AND account = ? "
                "ORDER BY sort_order, id",
                (_uid(), account["name"]),
            ).fetchall()
            platforms = []
            for row in rows:
                platform = _row_to_platform(row)
                holdings = conn.execute(
                    "SELECT * FROM holdings WHERE user_id = ? AND platform_id = ? "
                    "ORDER BY id",
                    (_uid(), platform["id"]),
                ).fetchall()
                platform["holding_count"] = len(holdings)
                platform["market_value"] = round(
                    sum(_row_to_holding(h)["market_value"] for h in holdings), 2
                )
                platforms.append(platform)
            return platforms, None
    finally:
        conn.close()


def get_invest_platform(platform_id):
    """按 id 取平台（带持仓数与市值），返回 (平台字典, 错误信息)。"""
    conn = get_conn()
    try:
        with conn:
            row = _platform_row(conn, platform_id, _uid())
            if row is None:
                return None, "平台不存在"
            platform = _row_to_platform(row)
            holdings = conn.execute(
                "SELECT * FROM holdings WHERE user_id = ? AND platform_id = ? ORDER BY id",
                (_uid(), platform["id"]),
            ).fetchall()
            platform["holding_count"] = len(holdings)
            platform["market_value"] = round(
                sum(_row_to_holding(h)["market_value"] for h in holdings), 2
            )
            return platform, None
    finally:
        conn.close()


def create_platform(account_name, name):
    """在某投资账户下新建子平台，返回 (平台字典, 错误信息)。

    同名平台在这个账户下直接拒绝（409）；上限 20 字（设计 §3.7 #4）。
    """
    name = str(name or "").strip()
    if not name:
        return None, "平台名称不能为空"
    if len(name) > MAX_PLATFORM_NAME_LENGTH:
        return None, "平台名称不能超过 %d 个字" % MAX_PLATFORM_NAME_LENGTH

    conn = get_conn()
    try:
        with conn:
            account, error = _require_invest_account(conn, account_name, _uid())
            if error is not None:
                return None, error
            exists = conn.execute(
                "SELECT id FROM invest_platforms "
                "WHERE user_id = ? AND account = ? AND name = ?",
                (_uid(), account["name"], name),
            ).fetchone()
            if exists is not None:
                return None, "该账户下已有平台「%s」" % name
            sort_order = conn.execute(
                "SELECT COALESCE(MAX(sort_order), 0) AS m FROM invest_platforms "
                "WHERE user_id = ? AND account = ?",
                (_uid(), account["name"]),
            ).fetchone()["m"]
            cursor = conn.execute(
                "INSERT INTO invest_platforms (user_id, account, name, sort_order) "
                "VALUES (?, ?, ?, ?)",
                (_uid(), account["name"], name, int(sort_order or 0) + 1),
            )
            row = _platform_row(conn, cursor.lastrowid, _uid())
            uid = _uid()
            _sync_write_meta(
                conn, "invest_platform", _sync_entity_key(uid, cursor.lastrowid),
                str(cursor.lastrowid), "upsert",
                _sync_row_payload(
                    conn, "invest_platforms", "id = ? AND user_id = ?", (cursor.lastrowid, uid)
                ) or {"user_id": uid, "id": cursor.lastrowid, "name": name}, user_id=uid,
            )
            platform = _row_to_platform(row)
            platform["holding_count"] = 0
            platform["market_value"] = 0.0
            return platform, None
    except sqlite3.IntegrityError as exc:
        return None, "该账户下已有平台「%s」" % name
    finally:
        conn.close()


def rename_platform(platform_id, name):
    """平台改名，返回 (平台字典, 错误信息)。只改名字，不动任何持仓与资金。"""
    name = str(name or "").strip()
    if not name:
        return None, "平台名称不能为空"
    if len(name) > MAX_PLATFORM_NAME_LENGTH:
        return None, "平台名称不能超过 %d 个字" % MAX_PLATFORM_NAME_LENGTH

    conn = get_conn()
    try:
        with conn:
            row = _platform_row(conn, platform_id, _uid())
            if row is None:
                return None, "平台不存在"
            if row["name"] == name:
                return _row_to_platform(row), None
            exists = conn.execute(
                "SELECT id FROM invest_platforms "
                "WHERE user_id = ? AND account = ? AND name = ?",
                (_uid(), row["account"], name),
            ).fetchone()
            if exists is not None:
                return None, "该账户下已有平台「%s」" % name
            conn.execute(
                "UPDATE invest_platforms SET name = ? WHERE id = ? AND user_id = ?",
                (name, row["id"], _uid()),
            )
            uid = _uid()
            _sync_write_meta(
                conn, "invest_platform", _sync_entity_key(uid, row["id"]), str(row["id"]),
                "upsert",
                _sync_row_payload(
                    conn, "invest_platforms", "id = ? AND user_id = ?", (row["id"], uid)
                ) or {"user_id": uid, "id": row["id"], "name": name}, user_id=uid,
            )
            return _row_to_platform(_platform_row(conn, row["id"], uid)), None
    except sqlite3.IntegrityError:
        return None, "该账户下已有平台「%s」" % name
    finally:
        conn.close()


def delete_platform(platform_id):
    """删平台，返回 (是否删除, 错误信息)。

    平台下还有持仓就拒绝删除——先清仓再删平台，避免资金「蒸发」在看不见的地方。
    """
    conn = get_conn()
    try:
        with conn:
            row = _platform_row(conn, platform_id, _uid())
            if row is None:
                return False, "平台不存在"
            count = conn.execute(
                "SELECT COUNT(*) AS c FROM holdings WHERE user_id = ? AND platform_id = ?",
                (_uid(), row["id"]),
            ).fetchone()["c"]
            if count:
                return False, "该平台下还有 %d 个持仓，请先清仓再删除平台" % count
            uid = _uid()
            deleted_payload = _sync_row_payload(
                conn, "invest_platforms", "id = ? AND user_id = ?", (row["id"], uid)
            ) or {"user_id": uid, "id": row["id"]}
            _sync_write_meta(
                conn, "invest_platform", _sync_entity_key(uid, row["id"]), str(row["id"]),
                "delete", deleted_payload, user_id=uid,
            )
            conn.execute(
                "DELETE FROM invest_platforms WHERE id = ? AND user_id = ?",
                (row["id"], uid),
            )
            return True, None
    finally:
        conn.close()


def get_holding(holding_id):
    """按 id 取持仓（带平台名与账户名），返回 (持仓字典, 错误信息)。"""
    conn = get_conn()
    try:
        with conn:
            row = _holding_row(conn, holding_id, _uid())
            if row is None:
                return None, "持仓不存在"
            holding = _row_to_holding(row)
            platform = _platform_row(conn, row["platform_id"], _uid())
            holding["platform_name"] = platform["name"] if platform else ""
            holding["account"] = platform["account"] if platform else ""
            return holding, None
    finally:
        conn.close()


def buy_holding(
    account_name,
    platform_id=None,
    name="",
    ticker="",
    asset_type=DEFAULT_ASSET_TYPE,
    shares=0,
    price=0,
    amount=0,
    dca=None,
    record_id=None,
    source_account="",
):
    """**全局唯一的投资入账口**：扣可用资金 + 写（或加仓）持仓，返回 (payload, 错误信息)。

    payload = {"holding", "platform", "balance", "added", "dca", "record", "transfer"}
    - `added=True` 表示命中同平台同名持仓走了**加权加仓**（设计 D6），False 表示新建；
    - `record` 恒为 None：决策 B 下不写 records，保留键位只为契约稳定。

    **必须在同一个 with conn: 事务里**完成「扣 balance + 写 holdings」：
    任何一步失败都整体回滚，绝不出现「钱扣了但持仓没建」。

    v0.13.3 新增 `source_account`（扣款来源账户，如「微信」「现金」）：
    - 空串 / 与投资账户同名 → 老行为：直接从投资账户的可用资金里扣；
    - 其它账户 → 先在同一事务里从来源账户**转出** amount，并**转入**投资账户的可用资金，
      随后照旧从投资账户扣款。净效果：来源账户 −amount、投资账户可用资金不变、
      持仓 +amount。两笔 UPDATE 与写持仓同事务，任何一步失败全部回滚，
      不会出现「微信的钱扣了、持仓没建」。
    """
    name = str(name or "").strip()
    ticker = str(ticker or "").strip()
    source_account = str(source_account or "").strip()
    if not name:
        return None, "请填写标的名称"
    if len(name) > MAX_HOLDING_NAME_LENGTH:
        return None, "标的名称不能超过 %d 个字" % MAX_HOLDING_NAME_LENGTH

    # ---- 金额 / 份额 / 单价 三者推导（设计 D7 的 4 种组合）----
    try:
        shares = float(shares or 0)
        price = float(price or 0)
        amount = float(amount or 0)
    except (TypeError, ValueError):
        return None, "份额 / 单价 / 金额必须是数字"
    if shares < 0 or price < 0 or amount < 0:
        return None, "份额 / 单价 / 金额不能是负数"

    if shares > 0 and price > 0:
        # 组合 1：份额 + 单价都有 → 金额由二者算出，自洽
        amount = round(shares * price, 2)
    elif shares > 0 and amount > 0:
        # 组合 2：份额 + 金额 → 反推单价
        price = round(amount / shares, 4)
    elif shares > 0:
        # 组合 3：只有份额 → 单价回落 1.0，金额 = 份额（「投入金额 ≡ 市值」自洽）
        price = 1.0
        amount = round(shares * price, 2)
    elif amount > 0 and price > 0:
        # 组合 4：金额 + 单价 → 反推份额
        shares = round(amount / price, 4)
    elif amount > 0:
        # 组合 5：只有金额 → 单价 1.0，份额 = 金额
        price = 1.0
        shares = round(amount / price, 4)
    else:
        return None, "请填写份额或投入金额"

    if amount <= 0 or shares <= 0:
        return None, "份额与金额都必须大于 0"
    amount = round(amount, 2)
    asset_type = _clean_asset_type(asset_type)

    conn = get_conn()
    try:
        with conn:
            account, error = _require_invest_account(conn, account_name, _uid())
            if error is not None:
                return None, error

            # 平台：不传就用该账户的「默认」子平台（不存在则幂等补一个）
            if platform_id is None or str(platform_id).strip() == "":
                platform_row = None
            else:
                platform_row = _platform_row(conn, platform_id, _uid())
                if platform_row is None:
                    return None, "平台不存在"
                if platform_row["account"] != account["name"]:
                    return None, "该平台不属于账户「%s」" % account["name"]
            if platform_row is None:
                platform_id = ensure_default_platform(conn, account["name"], _uid())
                platform_row = _platform_row(conn, platform_id, _uid())

            balance = round(float(account["balance"] or 0), 2)

            # ---- 第零写（v0.13.3）：先把钱从「扣款来源账户」转进投资账户的可用资金 ----
            # 与买入同事务：转出→转入→扣款→写持仓，四步要么全成要么全回滚。
            transfer = None
            if source_account and source_account != account["name"]:
                source_row = conn.execute(
                    "SELECT name, balance, type FROM accounts WHERE name = ? AND user_id = ?",
                    (source_account, _uid()),
                ).fetchone()
                if source_row is None:
                    return None, "扣款来源账户「%s」不存在" % source_account
                if _clean_account_type(source_row["type"]) == INVESTMENT_ACCOUNT_TYPE:
                    return None, "扣款来源不能是同业投资账户「%s」" % source_account
                source_balance = round(float(source_row["balance"] or 0), 2)
                if source_balance + 1e-6 < amount:
                    return None, (
                        "「%s」余额不足：当前 %.2f 元，本次需要 %.2f 元"
                        % (source_account, source_balance, amount)
                    )
                conn.execute(
                    "UPDATE accounts SET balance = ROUND(balance - ?, 2) "
                    "WHERE name = ? AND user_id = ?",
                    (amount, source_account, _uid()),
                )
                conn.execute(
                    "UPDATE accounts SET balance = ROUND(balance + ?, 2) "
                    "WHERE name = ? AND user_id = ?",
                    (amount, account["name"], _uid()),
                )
                balance = round(balance + amount, 2)
                transfer = {
                    "from": source_account,
                    "from_balance": round(source_balance - amount, 2),
                    "to": account["name"],
                    "amount": amount,
                }

            # 余额不足直接拒绝（设计 U8）：引导用户先转账，不做隐式透支
            if balance + 1e-6 < amount:
                return None, (
                    "「%s」可用资金不足：当前 %.2f 元，本次需要 %.2f 元，"
                    "请先从其他账户转入" % (account["name"], balance, amount)
                )

            # ---- 第一写：扣可用资金（唯一合法扣款点）----
            conn.execute(
                "UPDATE accounts SET balance = ROUND(balance - ?, 2) "
                "WHERE name = ? AND user_id = ?",
                (amount, account["name"], _uid()),
            )

            # ---- 第二写：新建或加权加仓 ----
            same = _holding_by_name(conn, platform_row["id"], name, _uid())
            if same is not None:
                new_shares = round(float(same["shares"] or 0) + shares, 4)
                new_cost_total = round(float(same["cost_total"] or 0) + amount, 2)
                new_cost_price = (
                    round(new_cost_total / new_shares, 4) if new_shares > 0 else price
                )
                conn.execute(
                    "UPDATE holdings SET shares = ?, cost_price = ?, cost_total = ?, "
                    "ticker = ?, asset_type = ?, updated_at = CURRENT_TIMESTAMP "
                    "WHERE id = ? AND user_id = ?",
                    (
                        new_shares,
                        new_cost_price,
                        new_cost_total,
                        ticker or same["ticker"],
                        asset_type,
                        same["id"],
                        _uid(),
                    ),
                )
                holding_id = int(same["id"])
                added = True
            else:
                cursor = conn.execute(
                    "INSERT INTO holdings (user_id, platform_id, ticker, name, asset_type, "
                    "shares, cost_price, current_price, cost_total, record_id) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)",
                    (
                        _uid(),
                        platform_row["id"],
                        ticker,
                        name,
                        asset_type,
                        shares,
                        price,
                        amount,
                        record_id,
                    ),
                )
                holding_id = int(cursor.lastrowid)
                added = False

            # 可选：建仓时顺手挂一条定投计划
            dca_row = None
            if isinstance(dca, dict) and dca.get("amount"):
                # 同一事务内插计划（不另开 with conn:，见 _insert_dca_plan 注释）
                dca_row = _insert_dca_plan(
                    conn,
                    holding_id,
                    dca.get("amount", 0),
                    _clean_frequency(dca.get("frequency")),
                    str(dca.get("next_date") or "").strip(),
                    DEFAULT_DCA_STATUS,
                    source_account,
                )

            holding = _row_to_holding(_holding_row(conn, holding_id, _uid()))
            holding["platform_name"] = platform_row["name"]
            holding["account"] = platform_row["account"]
            new_balance = conn.execute(
                "SELECT ROUND(balance, 2) AS b FROM accounts WHERE name = ? AND user_id = ?",
                (account["name"], _uid()),
            ).fetchone()["b"]
            uid = _uid()
            _sync_write_meta(
                conn, "holding", _sync_entity_key(uid, holding_id), str(holding_id),
                "upsert",
                _sync_row_payload(conn, "holdings", "id = ? AND user_id = ?", (holding_id, uid))
                or {"user_id": uid, "id": holding_id}, user_id=uid,
            )
            affected_accounts = {account["name"]}
            if transfer:
                affected_accounts.add(transfer["from"])
            for acc_name in affected_accounts:
                _sync_bulk_upsert(
                    conn, "account", "accounts", "user_id = ? AND name = ?", (uid, acc_name),
                    local_id_column="name", uid=uid,
                )
            return {
                "holding": holding,
                "platform": _row_to_platform(platform_row),
                "balance": round(float(new_balance or 0), 2),
                "added": added,
                "dca": dca_row,
                "record": None,
                "transfer": transfer,
            }, None
    finally:
        conn.close()


def update_holding_meta(holding_id, name=None, ticker=None, asset_type=None, platform_id=None):
    """只改持仓**元信息**（名称 / 代码 / 资产类型 / 平台），返回 (持仓字典, 错误信息)。

    决策 D：**份额 / 成本一律不许改**——金额填错了走「删除（清仓退款）后重建」，
    否则 shares / cost_price / cost_total 三者会漂移，勾稽再也对齐不上。
    跨账户搬平台也被拒绝（会把资金从一个账户的勾稽口径里挪走）。
    """
    if name is not None:
        name = str(name or "").strip()
        if not name:
            return None, "标的名称不能为空"
        if len(name) > MAX_HOLDING_NAME_LENGTH:
            return None, "标的名称不能超过 %d 个字" % MAX_HOLDING_NAME_LENGTH

    conn = get_conn()
    try:
        with conn:
            row = _holding_row(conn, holding_id, _uid())
            if row is None:
                return None, "持仓不存在"

            target_platform_id = int(row["platform_id"])
            if platform_id is not None:
                platform = _platform_row(conn, platform_id, _uid())
                if platform is None:
                    return None, "平台不存在"
                if platform["account"] != _account_of_platform(conn, row["platform_id"], _uid()):
                    return None, "不能把持仓移动到其他账户的平台下"
                target_platform_id = int(platform["id"])

            new_name = row["name"] if name is None else name
            if new_name != row["name"] or target_platform_id != int(row["platform_id"]):
                same = _holding_by_name(
                    conn, target_platform_id, new_name, _uid(), exclude_id=row["id"]
                )
                if same is not None:
                    return None, "该平台下已有同名持仓「%s」" % new_name

            new_ticker = row["ticker"] if ticker is None else str(ticker or "").strip()
            new_asset_type = (
                row["asset_type"] if asset_type is None else _clean_asset_type(asset_type)
            )
            conn.execute(
                "UPDATE holdings SET name = ?, ticker = ?, asset_type = ?, platform_id = ?, "
                "updated_at = CURRENT_TIMESTAMP WHERE id = ? AND user_id = ?",
                (new_name, new_ticker, new_asset_type, target_platform_id, row["id"], _uid()),
            )
            holding = _row_to_holding(_holding_row(conn, row["id"], _uid()))
            platform = _platform_row(conn, target_platform_id, _uid())
            holding["platform_name"] = platform["name"] if platform else ""
            holding["account"] = platform["account"] if platform else ""
            uid = _uid()
            _sync_write_meta(
                conn, "holding", _sync_entity_key(uid, row["id"]), str(row["id"]),
                "upsert",
                _sync_row_payload(conn, "holdings", "id = ? AND user_id = ?", (row["id"], uid))
                or {"user_id": uid, "id": row["id"]}, user_id=uid,
            )
            return holding, None
    except sqlite3.IntegrityError:
        return None, "该平台下已有同名持仓"
    finally:
        conn.close()


def _account_of_platform(conn, platform_id, user_id):
    """取平台所属账户名；平台不在当前用户空间时返回空串。"""
    row = _platform_row(conn, platform_id, user_id)
    return row["account"] if row is not None else ""


def liquidate_holding(holding_id):
    """撤销式清仓：可用资金加回累计成本 + 删持仓，返回 (payload, 错误信息)。

    退款额取 `cost_total`（≡ 成本价 × 份额，取累计成本可避免浮点漂移），
    保证「买入 → 删除 → 再买，余额回到初值」精确成立。
    挂在该持仓下的定投计划一并暂停（不删，保留用户设定）。
    """
    conn = get_conn()
    try:
        with conn:
            row = _holding_row(conn, holding_id, _uid())
            if row is None:
                return None, "持仓不存在"
            platform = _platform_row(conn, row["platform_id"], _uid())
            if platform is None:
                return None, "持仓所属平台不存在"

            refund = round(float(row["cost_total"] or 0), 2)
            # ---- 第一写：退款回可用资金（唯一合法退款点）----
            conn.execute(
                "UPDATE accounts SET balance = ROUND(balance + ?, 2) "
                "WHERE name = ? AND user_id = ?",
                (refund, platform["account"], _uid()),
            )
            conn.execute(
                "UPDATE dca_plans SET status = ? WHERE user_id = ? AND holding_id = ?",
                ("paused", _uid(), row["id"]),
            )
            # ---- 第二写：删持仓（v1.2 墓碑删前先写，payload 为删前完整行）----
            uid = _uid()
            deleted_payload = _sync_row_payload(
                conn, "holdings", "id = ? AND user_id = ?", (row["id"], uid)
            ) or {"user_id": uid, "id": row["id"]}
            _sync_write_meta(
                conn, "holding", _sync_entity_key(uid, row["id"]), str(row["id"]),
                "delete", deleted_payload, user_id=uid,
            )
            conn.execute(
                "DELETE FROM holdings WHERE id = ? AND user_id = ?", (row["id"], uid)
            )
            new_balance = conn.execute(
                "SELECT ROUND(balance, 2) AS b FROM accounts WHERE name = ? AND user_id = ?",
                (platform["account"], _uid()),
            ).fetchone()["b"]
            # 清仓退款改了账户可用资金，账户 meta 同步（dca_plans 仅暂停，
            # 契约实体清单无 dca_plan，不单独埋点，随持仓墓碑体现）
            _sync_bulk_upsert(
                conn, "account", "accounts", "user_id = ? AND name = ?",
                (uid, platform["account"]), local_id_column="name", uid=uid,
            )
            return {
                "deleted": int(row["id"]),
                "name": row["name"],
                "account": platform["account"],
                "refunded": refund,
                "balance": round(float(new_balance or 0), 2),
            }, None
    finally:
        conn.close()


def list_invest_board(account_name):
    """投资看板聚合数据（设计 §3.3）：返回 (board, 错误信息)。

    board = {
        account: {name, type, balance, cash_label},
        total_market_value, total_cost, day_pl,
        platforms: [{..., market_value, holdings: [...] }]
    }
    市值 / 盈亏一律在这里算好下发，前端不做二次计算（设计 §8）。
    """
    conn = get_conn()
    try:
        with conn:
            account, error = _require_invest_account(conn, account_name, _uid())
            if error is not None:
                return None, error
            platforms = []
            total_market_value = 0.0
            total_cost = 0.0
            rows = conn.execute(
                "SELECT * FROM invest_platforms WHERE user_id = ? AND account = ? "
                "ORDER BY sort_order, id",
                (_uid(), account["name"]),
            ).fetchall()
            for row in rows:
                platform = _row_to_platform(row)
                holding_rows = conn.execute(
                    "SELECT * FROM holdings WHERE user_id = ? AND platform_id = ? ORDER BY id",
                    (_uid(), platform["id"]),
                ).fetchall()
                holdings = [_row_to_holding(h) for h in holding_rows]
                # 定投计划挂在持仓上，看板一次带出去：否则「定了投但界面上查不到」
                plan_rows = conn.execute(
                    "SELECT d.* FROM dca_plans d JOIN holdings h ON h.id = d.holding_id "
                    "WHERE d.user_id = ? AND h.platform_id = ? ORDER BY d.next_date, d.id",
                    (_uid(), platform["id"]),
                ).fetchall()
                plans_by_holding = {}
                for plan_row in plan_rows:
                    plans_by_holding.setdefault(int(plan_row["holding_id"]), []).append(
                        _row_to_dca(plan_row)
                    )
                for holding in holdings:
                    holding["dca_plans"] = plans_by_holding.get(holding["id"], [])
                market_value = round(sum(h["market_value"] for h in holdings), 2)
                platform["holding_count"] = len(holdings)
                platform["market_value"] = market_value
                platform["holdings"] = holdings
                platforms.append(platform)
                total_market_value += market_value
                total_cost += round(sum(h["cost_total"] for h in holdings), 2)

            return {
                "account": {
                    "name": account["name"],
                    "type": _clean_account_type(account["type"]),
                    "balance": round(float(account["balance"] or 0), 2),
                    "cash_label": "可用资金",
                },
                "total_market_value": round(total_market_value, 2),
                "total_cost": round(total_cost, 2),
                "day_pl": {"amount": 0.0, "percent": 0.0, "available": False},
                "platforms": platforms,
            }, None
    finally:
        conn.close()


def _insert_dca_plan(
    conn, holding_id, amount, frequency, next_date, status, source_account=""
):
    """在**调用方已有事务**里插一条定投计划，返回计划字典。

    刻意不开自己的 `with conn:`：buy_holding 建仓挂计划时必须与「扣款 + 写持仓」
    同属一个事务，嵌套 with 会让内层提前 COMMIT，破坏原子性。
    """
    row = _holding_row(conn, holding_id, _uid())
    if row is None:
        return None
    cursor = conn.execute(
        "INSERT INTO dca_plans (user_id, holding_id, amount, frequency, "
        "next_date, status, source_account) VALUES (?, ?, ?, ?, ?, ?, ?)",
        (
            _uid(),
            row["id"],
            round(amount, 2),
            frequency,
            next_date,
            status,
            str(source_account or "").strip(),
        ),
    )
    return _row_to_dca(_dca_row(conn, cursor.lastrowid, _uid()))


def create_dca_plan(
    holding_id, amount, frequency=None, next_date="", status=None, source_account=""
):
    """给持仓挂一条定投计划，返回 (计划字典, 错误信息)。

    本期只落库 + 展示（设计 §1.2 第 3 条），**绝不自动生成任何账目**。
    """
    try:
        amount = float(amount)
    except (TypeError, ValueError):
        return None, "定投金额必须是数字"
    if amount <= 0:
        return None, "定投金额必须大于 0"
    frequency = _clean_frequency(frequency)
    next_date = str(next_date or "").strip()
    status = _clean_dca_status(status) if status is not None else DEFAULT_DCA_STATUS

    conn = get_conn()
    try:
        with conn:
            row = _holding_row(conn, holding_id, _uid())
            if row is None:
                return None, "持仓不存在"
            plan = _insert_dca_plan(
                conn, row["id"], amount, frequency, next_date, status, source_account
            )
            return plan, None
    finally:
        conn.close()


def update_dca_plan(plan_id, amount=None, frequency=None, next_date=None, status=None):
    """改定投计划，返回 (计划字典, 错误信息)。本期只改计划本身，不产生任何账目。"""
    conn = get_conn()
    try:
        with conn:
            row = _dca_row(conn, plan_id, _uid())
            if row is None:
                return None, "定投计划不存在"
            new_amount = round(float(row["amount"] or 0), 2)
            if amount is not None:
                try:
                    new_amount = round(float(amount), 2)
                except (TypeError, ValueError):
                    return None, "定投金额必须是数字"
                if new_amount <= 0:
                    return None, "定投金额必须大于 0"
            new_frequency = row["frequency"] if frequency is None else _clean_frequency(frequency)
            new_next_date = row["next_date"] if next_date is None else str(next_date or "").strip()
            new_status = row["status"] if status is None else _clean_dca_status(status)
            conn.execute(
                "UPDATE dca_plans SET amount = ?, frequency = ?, next_date = ?, status = ? "
                "WHERE id = ? AND user_id = ?",
                (new_amount, new_frequency, new_next_date, new_status, row["id"], _uid()),
            )
            return _row_to_dca(_dca_row(conn, row["id"], _uid())), None
    finally:
        conn.close()


def delete_dca_plan(plan_id):
    """删定投计划，返回 (是否删除, 错误信息)。只删计划，不动持仓与资金。"""
    conn = get_conn()
    try:
        with conn:
            row = _dca_row(conn, plan_id, _uid())
            if row is None:
                return False, "定投计划不存在"
            conn.execute(
                "DELETE FROM dca_plans WHERE id = ? AND user_id = ?", (row["id"], _uid())
            )
            return True, None
    finally:
        conn.close()


def list_dca_plans(holding_id=None):
    """当前用户的定投计划列表（可按持仓过滤），按 next_date 升序。"""
    conn = get_conn()
    try:
        with conn:
            if holding_id is None:
                rows = conn.execute(
                    "SELECT * FROM dca_plans WHERE user_id = ? "
                    "ORDER BY next_date, id",
                    (_uid(),),
                ).fetchall()
            else:
                try:
                    hid = int(holding_id)
                except (TypeError, ValueError):
                    return []
                rows = conn.execute(
                    "SELECT * FROM dca_plans WHERE user_id = ? AND holding_id = ? "
                    "ORDER BY next_date, id",
                    (_uid(), hid),
                ).fetchall()
            return [_row_to_dca(row) for row in rows]
    finally:
        conn.close()


# ---------------- 账目 ----------------

def _v024_family_account_names(conn, uid, names):
    """这批账户名里哪些是亲情账户（只查当前 uid，绝不跨用户）。"""
    names = list(names)
    if not names:
        return set()
    placeholders = ",".join("?" for _ in names)
    try:
        rows = conn.execute(
            "SELECT name FROM accounts WHERE user_id = ? AND account_type = 'family' "
            "AND name IN (%s)" % placeholders,
            [uid] + names,
        ).fetchall()
        return {row["name"] for row in rows}
    except Exception:  # noqa: BLE001 - 新列缺失时退回普通账户行为，绝不阻断记账
        return set()


def _v024_accumulate_family_usage(conn, uid, name, delta):
    """亲情账户消费只累加本月已用额度，余额不变（钱是赠卡方出的）。

    delta>0 = 消费占用额度；delta<0 = 退款/转回恢复额度（产品简化口径）。
    """
    month = datetime.date.today().strftime("%Y-%m")
    row = conn.execute(
        "SELECT used_this_month, usage_month FROM accounts WHERE user_id = ? AND name = ?",
        (uid, name),
    ).fetchone()
    if row is None:
        return
    used = float(row["used_this_month"] or 0) if str(row["usage_month"] or "") == month else 0.0
    new_used = round(max(0.0, used + float(delta)), 2)
    conn.execute(
        "UPDATE accounts SET used_this_month = ?, usage_month = ? WHERE user_id = ? AND name = ?",
        (new_used, month, uid, name),
    )


def _v024_apply_record_effects(conn, record_type, account, to_account, amount, fee, reverse=False):
    """余额联动入口：亲情账户改额度，其余账户沿用现有 _balance_effects 口径。

    reverse=True 表示撤销旧账（编辑 / 删除 / 软删时把旧影响整体取反），
    亲情账户的额度增减方向随之反转，与普通账户余额口径保持一致。
    """
    effects = _balance_effects(record_type, account, to_account, amount, fee)
    if reverse:
        effects = _reverse_effects(effects)
    uid = _uid()
    family = _v024_family_account_names(conn, uid, {name for name, _ in effects if name})
    if not family:
        _apply_effects(conn, effects)
        return
    for name, delta in effects:
        if not name:
            continue
        if name in family:
            _v024_accumulate_family_usage(conn, uid, name, -delta)
        else:
            _apply_effects(conn, [(name, delta)])


def add_record(
    amount,
    category,
    note,
    date,
    account=DEFAULT_ACCOUNT,
    record_type=DEFAULT_TYPE,
    category_id=None,
    formula="",
    to_account="",
    fee=0,
    is_reimbursable=0,
    reimbursement_contact_id=None,
    reimbursed_amount=0,
    total_reimbursement=0,
    image_path="",
    exclude_from_stats=0,
    source=DEFAULT_RECORD_SOURCE,
    currency=None,
):
    """插入一笔账并联动余额，返回 (新 id, 错误信息)。

    写账目和改余额在同一个 conn、同一个事务里，要么都成功要么都回滚。
    转账会先校验两个账户和转出余额，校验不过抛 RecordError，整个事务回滚。

    报销字段是 v0.10 新增的**可选**参数（默认全不报销），老调用方不传时行为完全不变；
    AI 代买 / 垫付场景由 app.py 在写库时一并带进来，避免「先写普通记录再改报销」两步。
    """
    # v0.16.27：显式传了就归一；没传则入库前按账户原币自动继承（转账取转出账户）
    explicit_currency = _v027_clean_currency(currency) if currency else ""
    conn = get_conn()
    try:
        with conn:
            if record_type == "transfer":
                problem = _transfer_problem(conn, account, to_account, amount, fee)
                if problem is not None:
                    raise RecordError(problem)

            record_currency = explicit_currency
            if not record_currency:
                account_row = conn.execute(
                    "SELECT currency FROM accounts WHERE name = ? AND user_id = ?",
                    (account, _uid()),
                ).fetchone()
                record_currency = _v027_clean_currency(
                    account_row["currency"] if account_row else None
                )

            cur = conn.execute(
                """
                INSERT INTO records
                       (user_id, amount, category, category_id, note, date, account, type,
                        currency, formula, to_account, fee, is_reimbursable,
                        reimbursement_contact_id, reimbursed_amount, total_reimbursement,
                        image_path, exclude_from_stats, source, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now','localtime'))
                """,
                (
                    _uid(),
                    amount,
                    category,
                    category_id,
                    note,
                    normalize_date(date),
                    account,
                    record_type,
                    record_currency,
                    formula,
                    to_account,
                    fee,
                    1 if is_reimbursable else 0,
                    reimbursement_contact_id,
                    round(float(reimbursed_amount), 2),
                    round(float(total_reimbursement), 2),
                    image_path or "",
                    _normalize_exclude_flag(exclude_from_stats),
                    _normalize_record_source(source),
                ),
            )
            _v024_apply_record_effects(conn, record_type, account, to_account, amount, fee)
            # 同步钩子：账目新增 → sync_meta（旁路表，失败不影响业务写入）
            uid = _uid()
            _sync_write_meta(
                conn,
                "record",
                _sync_entity_key(uid, cur.lastrowid),
                str(cur.lastrowid),
                "upsert",
                _sync_row_payload(conn, "records", "id = ?", (cur.lastrowid,))
                or {"user_id": uid, "id": cur.lastrowid},
                user_id=uid,
            )
            # 记账联动账户余额，账户 meta 一并同步
            for acc_name in {account, to_account} - {""}:
                _sync_bulk_upsert(
                    conn, "account", "accounts", "user_id = ? AND name = ?", (uid, acc_name),
                    local_id_column="name", uid=uid,
                )
            return cur.lastrowid, None
    except RecordError as exc:
        # 事务已经回滚，账目和余额都没动
        return None, str(exc)
    finally:
        conn.close()


def update_record(
    record_id,
    amount,
    category,
    note,
    date,
    account=DEFAULT_ACCOUNT,
    record_type=DEFAULT_TYPE,
    category_id=None,
    formula="",
    to_account="",
    fee=0,
    exclude_from_stats=None,
    source=None,
):
    """按 id 整条覆盖更新，并修正余额，返回 (是否更新到, 错误信息)。

    余额修正分三步，顺序不能反：
    1. 先撤销旧账（把旧的影响整体取反）
    2. 再校验新账（转账要看撤销后的余额，否则「把转出账户从 A 改成 B」会误判余额不足）
    3. 最后加新账
    第 2 步失败时抛 RecordError，连同第 1 步的撤销一起回滚。
    """
    conn = get_conn()
    try:
        with conn:
            old = conn.execute(
                "SELECT account, amount, type, to_account, fee FROM records "
                "WHERE id = ? AND user_id = ?",
                (record_id, _uid()),
            ).fetchone()
            if old is None:
                return False, None

            _v024_apply_record_effects(
                conn,
                old["type"], old["account"], old["to_account"], old["amount"], old["fee"],
                reverse=True,
            )

            if record_type == "transfer":
                problem = _transfer_problem(conn, account, to_account, amount, fee)
                if problem is not None:
                    raise RecordError(problem)

            # v0.16.21：两个新字段传 None 表示「本次不修改」（保留原值），
            # 这样 AI 纠错等内部 update_record 调用不会误把 ai_* 打成 manual。
            exclude_value = (
                None if exclude_from_stats is None
                else _normalize_exclude_flag(exclude_from_stats)
            )
            source_value = (
                None if source is None else _normalize_record_source(source)
            )
            conn.execute(
                """
                UPDATE records
                   SET amount = ?, category = ?, category_id = ?, note = ?, date = ?,
                       account = ?, type = ?, formula = ?, to_account = ?, fee = ?,
                       exclude_from_stats = COALESCE(?, exclude_from_stats),
                       source = COALESCE(?, source)
                 WHERE id = ? AND user_id = ?
                """,
                (
                    amount,
                    category,
                    category_id,
                    note,
                    normalize_date(date),
                    account,
                    record_type,
                    formula,
                    to_account,
                    fee,
                    exclude_value,
                    source_value,
                    record_id,
                    _uid(),
                ),
            )
            _v024_apply_record_effects(
                conn, record_type, account, to_account, amount, fee
            )
            # 同步钩子：账目编辑 → 同一 entity_key、rev 自增
            uid = _uid()
            _sync_write_meta(
                conn,
                "record",
                _sync_entity_key(uid, record_id),
                str(record_id),
                "upsert",
                _sync_row_payload(
                    conn, "records", "id = ? AND user_id = ?", (record_id, uid)
                )
                or {"user_id": uid, "id": record_id},
                user_id=uid,
            )
            # 编辑账目会撤销旧余额影响并重记新影响，新旧账户都要同步
            for acc_name in {old["account"], old["to_account"], account, to_account} - {""}:
                _sync_bulk_upsert(
                    conn, "account", "accounts", "user_id = ? AND name = ?", (uid, acc_name),
                    local_id_column="name", uid=uid,
                )
            return True, None
    except RecordError as exc:
        return False, str(exc)
    finally:
        conn.close()


def delete_record(record_id):
    """按 id 删除一条记录，并把余额回滚。删到了返回 True。"""
    conn = get_conn()
    try:
        with conn:
            old = conn.execute(
                "SELECT account, amount, type, to_account, fee FROM records "
                "WHERE id = ? AND user_id = ?",
                (record_id, _uid()),
            ).fetchone()
            if old is None:
                return False

            uid = _uid()
            # v1.2 墓碑必须「删前先写」：payload 保留删除前完整业务行
            # （account / amount / type / to_account / fee / user_id），
            # 供接收端应用墓碑时物理删除并做反向余额变动。
            deleted_payload = _sync_row_payload(
                conn, "records", "id = ? AND user_id = ?", (record_id, uid)
            ) or {"user_id": uid, "id": record_id}
            _sync_write_meta(
                conn,
                "record",
                _sync_entity_key(uid, record_id),
                str(record_id),
                "delete",
                deleted_payload,
                user_id=uid,
            )
            conn.execute(
                "DELETE FROM records WHERE id = ? AND user_id = ?", (record_id, uid)
            )
            _v024_apply_record_effects(
                conn,
                old["type"], old["account"], old["to_account"], old["amount"], old["fee"],
                reverse=True,
            )
            # 删除账目回滚余额，受影响账户同步
            for acc_name in {old["account"], old["to_account"]} - {""}:
                _sync_bulk_upsert(
                    conn, "account", "accounts", "user_id = ? AND name = ?", (uid, acc_name),
                    local_id_column="name", uid=uid,
                )
            return True
    finally:
        conn.close()


_RECORD_SELECT = (
    "SELECT r.id, r.amount, r.category, r.category_id, r.note, r.date, "
    "       r.account, r.type, r.currency, r.formula, r.to_account, r.fee, "
    "       r.is_reimbursable, r.reimbursement_contact_id, r.reimbursed_amount, "
    "       r.total_reimbursement, r.reimbursement_archived, r.deleted_at, r.image_path, "
    "       r.exclude_from_stats, r.source, "
    "       p.name AS category_parent, c.parent_id AS category_parent_id, "
    "       ct.name AS reimbursement_contact_name "
    "  FROM records r "
    "  LEFT JOIN categories c ON c.id = r.category_id "
    "  LEFT JOIN categories p ON p.id = c.parent_id "
    "  LEFT JOIN contacts ct ON ct.id = r.reimbursement_contact_id"
)


def list_records(account=None, category_id=None, parent_id=None, limit=None):
    """取出账目，最新记的排最前。

    三个筛选条件可以叠加：账户名、具体分类、一级分类（含它的所有二级）。
    顺带 LEFT JOIN 出二级分类的父级名和报销人姓名，前端一次拿全。
    limit：S1-3 新增，SQL 层 LIMIT（取最近 N 条时用，避免全表取出再 Python 切片）。
           必须是正整数；None / 非法值一律忽略（保持老调用方行为）。
    """
    sql = _RECORD_SELECT
    conditions = ["r.deleted_at IS NULL", "r.user_id = ?"]
    params = [_uid()]
    if account:
        # 转账会同时牵动转出和转入两个账户，查任何一个账户都该看到这笔转账
        conditions.append("(r.account = ? OR (r.type = 'transfer' AND r.to_account = ?))")
        params.extend([account, account])
    if category_id is not None:
        conditions.append("r.category_id = ?")
        params.append(category_id)
    if parent_id is not None:
        # 一级分类筛选：命中它自己，也命中挂在它下面的所有二级分类。
        # v0.13.1：限定本用户，跨用户的同名 id 不会串进来
        conditions.append(
            "r.category_id IN (SELECT id FROM categories "
            "WHERE user_id = ? AND (id = ? OR parent_id = ?))"
        )
        params.extend([_uid(), parent_id, parent_id])
    if conditions:
        sql += " WHERE " + " AND ".join(conditions)
    sql += " ORDER BY r.id DESC"
    if limit is not None:
        try:
            limit_int = int(limit)
        except (TypeError, ValueError):
            limit_int = 0
        if limit_int > 0:
            sql += " LIMIT ?"
            params.append(limit_int)

    conn = get_conn()
    try:
        rows = conn.execute(sql, params).fetchall()
        records = [dict(row) for row in rows]
        for record in records:
            record["date"] = normalize_date(record["date"])
        return records
    finally:
        conn.close()


def search_records(keyword, limit=200):
    """全局搜索账目（v0.11.8）：备注 / 分类 / 账户 / 金额都能搜，最新记的排最前。

    关键词只做 LIKE 包含匹配，% 和 _ 先转义掉，避免用户输入把整库匹配出来；
    limit 夹在 1~500 之间，前端按 10 条一批自己分段渲染。
    """
    text = (keyword or "").strip()
    if not text:
        return []
    escaped = text.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    like = "%" + escaped + "%"
    try:
        limit = max(1, min(500, int(limit)))
    except (TypeError, ValueError):
        limit = 200

    sql = (
        _RECORD_SELECT
        + " WHERE r.deleted_at IS NULL AND r.user_id = ? AND ("
        + "r.note LIKE ? ESCAPE '\\' OR r.category LIKE ? ESCAPE '\\'"
        + " OR r.account LIKE ? ESCAPE '\\' OR r.to_account LIKE ? ESCAPE '\\'"
        + " OR CAST(r.amount AS TEXT) LIKE ? ESCAPE '\\'"
        + ") ORDER BY r.id DESC LIMIT ?"
    )
    conn = get_conn()
    try:
        rows = conn.execute(sql, (_uid(), like, like, like, like, like, limit)).fetchall()
        records = [dict(row) for row in rows]
        for record in records:
            record["date"] = normalize_date(record["date"])
        return records
    finally:
        conn.close()


def list_records_with_images():
    """相册：取出所有带截图凭证的账目，最新记的排最前。

    回收站里的账目不算（图还在，但用户在相册里看到的应该只是有效账目）；
    排序用 id 而不是 date，保证「刚识别的那张」一定在最前面。
    """
    sql = (
        _RECORD_SELECT
        + " WHERE r.deleted_at IS NULL"
        + "   AND r.user_id = ?"
        + "   AND r.image_path IS NOT NULL AND r.image_path <> ''"
        + " ORDER BY r.id DESC"
    )
    conn = get_conn()
    try:
        rows = conn.execute(sql, (_uid(),)).fetchall()
    finally:
        conn.close()
    return [dict(row) for row in rows]


def set_record_image(record_id, image_path):
    """给账目挂上/换掉/清空截图路径，只改这一列，不动余额和其它字段。

    返回是否命中这条账目；传空字符串表示解绑（相册里删图时用）。
    """
    conn = get_conn()
    try:
        with conn:
            cur = conn.execute(
                "UPDATE records SET image_path = ? WHERE id = ? AND user_id = ?",
                (image_path or "", record_id, _uid()),
            )
            if cur.rowcount > 0:
                uid = _uid()
                _sync_write_meta(
                    conn, "record", _sync_entity_key(uid, record_id), str(record_id),
                    "upsert",
                    _sync_row_payload(
                        conn, "records", "id = ? AND user_id = ?", (record_id, uid)
                    ) or {"user_id": uid, "id": record_id}, user_id=uid,
                )
            return cur.rowcount > 0
    finally:
        conn.close()


def get_record(record_id):
    """按 id 取一条账目（带报销字段与报销人姓名），不存在返回 None。"""
    conn = get_conn()
    try:
        row = conn.execute(
            _RECORD_SELECT + " WHERE r.id = ? AND r.user_id = ?", (record_id, _uid())
        ).fetchone()
        if row is None:
            return None
        record = dict(row)
        record["date"] = normalize_date(record["date"])
        return record
    finally:
        conn.close()


def set_record_reimbursement(
    record_id,
    is_reimbursable,
    contact_id=None,
    total_reimbursement=0,
    reimbursed_amount=0,
):
    """更新一条账目的报销设置，返回 (是否更新到, 错误信息)。

    - 关闭报销：四个字段一起清零，历史数据不会留半截
    - 开启报销：只允许支出账目，报销人必须真实存在，报销金额 0 < 金额 ≤ 账目金额，
      已报销金额落在 0 和报销金额之间
    - 报销不影响账户余额，这是「公司/别人会还我」的标记，不是收付款
    """
    conn = get_conn()
    try:
        with conn:
            row = conn.execute(
                "SELECT type, amount FROM records "
                "WHERE id = ? AND user_id = ? AND deleted_at IS NULL",
                (record_id, _uid()),
            ).fetchone()
            if row is None:
                return False, None

            if not is_reimbursable:
                conn.execute(
                    """
                    UPDATE records
                       SET is_reimbursable = 0, reimbursement_contact_id = NULL,
                           reimbursed_amount = 0, total_reimbursement = 0,
                           reimbursement_archived = 0
                     WHERE id = ? AND user_id = ?
                    """,
                    (record_id, _uid()),
                )
                uid = _uid()
                _sync_write_meta(
                    conn, "record", _sync_entity_key(uid, record_id), str(record_id),
                    "upsert",
                    _sync_row_payload(
                        conn, "records", "id = ? AND user_id = ?", (record_id, uid)
                    ) or {"user_id": uid, "id": record_id}, user_id=uid,
                )
                return True, None

            if row["type"] != "expense":
                return False, "只有支出账目可以报销"

            if contact_id is None:
                return False, "开启报销前请选择报销人"
            exists = conn.execute(
                "SELECT 1 FROM contacts WHERE id = ? AND user_id = ?",
                (contact_id, _uid()),
            ).fetchone()
            if exists is None:
                return False, "报销人不存在"

            total = round(float(total_reimbursement), 2)
            amount = round(float(row["amount"]), 2)
            if total <= 0 or total > amount + 0.005:
                return False, "报销金额必须大于 0 且不超过账目金额"

            paid = round(float(reimbursed_amount), 2)
            if paid < 0 or paid > total + 0.005:
                return False, "已报销金额必须落在 0 和报销金额之间"

            conn.execute(
                """
                UPDATE records
                   SET is_reimbursable = 1, reimbursement_contact_id = ?,
                       reimbursed_amount = ?, total_reimbursement = ?
                 WHERE id = ? AND user_id = ?
                """,
                (contact_id, paid, total, record_id, _uid()),
            )
            uid = _uid()
            _sync_write_meta(
                conn, "record", _sync_entity_key(uid, record_id), str(record_id),
                "upsert",
                _sync_row_payload(
                    conn, "records", "id = ? AND user_id = ?", (record_id, uid)
                ) or {"user_id": uid, "id": record_id}, user_id=uid,
            )
            return True, None
    finally:
        conn.close()


def list_deleted_records():
    """回收站列表：deleted_at 不为空的账目，最近删除的排前面。"""
    conn = get_conn()
    try:
        rows = conn.execute(
            _RECORD_SELECT
            + " WHERE r.deleted_at IS NOT NULL AND r.user_id = ? "
            "ORDER BY r.deleted_at DESC, r.id DESC",
            (_uid(),),
        ).fetchall()
        records = [dict(row) for row in rows]
        for record in records:
            record["date"] = normalize_date(record["date"])
        return records
    finally:
        conn.close()


def soft_delete_record(record_id):
    """移到回收站：写 deleted_at 并回滚余额，账目本身保留。删到了返回 True。"""
    conn = get_conn()
    try:
        with conn:
            old = conn.execute(
                "SELECT account, amount, type, to_account, fee FROM records "
                "WHERE id = ? AND user_id = ? AND deleted_at IS NULL",
                (record_id, _uid()),
            ).fetchone()
            if old is None:
                return False
            uid = _uid()
            # v1.2：UI 删除走软删路径，必须在 UPDATE deleted_at 之前写墓碑，
            # payload 保留删除前完整业务行（账号/金额/类型/手续费/to_account）。
            deleted_payload = _sync_row_payload(
                conn, "records", "id = ? AND user_id = ? AND deleted_at IS NULL", (record_id, uid)
            ) or {"user_id": uid, "id": record_id}
            _sync_write_meta(
                conn, "record", _sync_entity_key(uid, record_id), str(record_id),
                "delete", deleted_payload, user_id=uid,
            )
            conn.execute(
                "UPDATE records SET deleted_at = ? WHERE id = ? AND user_id = ?",
                (datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S"), record_id, uid),
            )
            _v024_apply_record_effects(
                conn,
                old["type"], old["account"], old["to_account"], old["amount"], old["fee"],
                reverse=True,
            )
            # 软删回滚了余额，受影响账户同步
            for acc_name in {old["account"], old["to_account"]} - {""}:
                _sync_bulk_upsert(
                    conn, "account", "accounts", "user_id = ? AND name = ?", (uid, acc_name),
                    local_id_column="name", uid=uid,
                )
            return True
    finally:
        conn.close()


def restore_record(record_id):
    """从回收站恢复：清掉 deleted_at 并把余额影响重新套上。恢复到返回 True。"""
    conn = get_conn()
    try:
        with conn:
            old = conn.execute(
                "SELECT account, amount, type, to_account, fee FROM records "
                "WHERE id = ? AND user_id = ? AND deleted_at IS NOT NULL",
                (record_id, _uid()),
            ).fetchone()
            if old is None:
                return False
            conn.execute(
                "UPDATE records SET deleted_at = NULL WHERE id = ? AND user_id = ?",
                (record_id, _uid()),
            )
            _v024_apply_record_effects(
                conn,
                old["type"], old["account"], old["to_account"], old["amount"], old["fee"],
            )
            # 从回收站恢复 = 原实体的更新版本，写 upsert（rev 在墓碑基础上自增）
            uid = _uid()
            _sync_write_meta(
                conn, "record", _sync_entity_key(uid, record_id), str(record_id), "upsert",
                _sync_row_payload(conn, "records", "id = ? AND user_id = ?", (record_id, uid))
                or {"user_id": uid, "id": record_id}, user_id=uid,
            )
            for acc_name in {old["account"], old["to_account"]} - {""}:
                _sync_bulk_upsert(
                    conn, "account", "accounts", "user_id = ? AND name = ?", (uid, acc_name),
                    local_id_column="name", uid=uid,
                )
            return True
    finally:
        conn.close()


def purge_record(record_id):
    """彻底删除：只允许删回收站里的账目，不再动余额。删到了返回 True。

    同步说明（v1.2）：本函数刻意不写 sync_meta 墓碑。记录在 soft_delete_record
    时已写过 op='delete' 墓碑且保留完整 payload；purge 只清本地物理行，若再写
    一条墓碑会让对端重复应用删除并二次回滚余额（契约 v1.2 补充6）。
    """
    conn = get_conn()
    try:
        with conn:
            cur = conn.execute(
                "DELETE FROM records WHERE id = ? AND user_id = ? AND deleted_at IS NOT NULL",
                (record_id, _uid()),
            )
            return cur.rowcount > 0
    finally:
        conn.close()


def get_statistics(user_id=None):
    """总览：总收入、总支出、总余额、待报销 / 已报销。

    v0.14.1：新增显式 user_id 形参，专门给缓存层用 —— 缓存 key 与查库用同一个
    uid，杜绝「缓存按 A 的 key 命中、SQL 却按请求上下文读 B」这种串号。
    不传时仍回落到 contextvar，老调用方一行都不用改。

    - 总收入 / 总支出：按 type 分别求和，COALESCE 保证没有记录时是 0 而不是 NULL
    - 总余额：直接 SUM(accounts.balance)，账户表才是余额的唯一真相
    - 待报销 / 已报销：**必须带 user_id 过滤**（v0.13.7 越权修复）。原来这里只按
      type / is_reimbursable / deleted_at 过滤，等于把全库所有用户的报销金额加在一起，
      新账号会看到老用户的钱、点开明细又是空的（口径对不上）。
    """
    uid = _resolve_user_id(user_id)
    conn = get_conn()
    try:
        # v0.16.21：收支统计一律排除「不计入」的账；余额仍取 accounts 全量，
        # 所以钱照动、统计不记，两个口径互不干扰。
        income_total = conn.execute(
            "SELECT COALESCE(SUM(amount), 0) AS total FROM records "
            "WHERE user_id = ? AND type = 'income' AND deleted_at IS NULL "
            "  AND (exclude_from_stats IS NULL OR exclude_from_stats = 0)",
            (uid,),
        ).fetchone()["total"]
        expense_total = conn.execute(
            "SELECT COALESCE(SUM(amount), 0) AS total FROM records "
            "WHERE user_id = ? AND type = 'expense' AND deleted_at IS NULL "
            "  AND (exclude_from_stats IS NULL OR exclude_from_stats = 0)",
            (uid,),
        ).fetchone()["total"]
        balance_total = conn.execute(
            "SELECT COALESCE(SUM(balance), 0) AS total FROM accounts WHERE user_id = ?",
            (uid,),
        ).fetchone()["total"]
        reimb = conn.execute(
            "SELECT "
            "  COALESCE(SUM(MAX(total_reimbursement - reimbursed_amount, 0)), 0) AS pending, "
            "  COALESCE(SUM(reimbursed_amount), 0) AS done "
            "FROM records "
            "WHERE user_id = ? AND type = 'expense' AND is_reimbursable = 1 "
            "  AND deleted_at IS NULL "
            "  AND (exclude_from_stats IS NULL OR exclude_from_stats = 0)",
            (uid,),
        ).fetchone()
    finally:
        conn.close()

    # 浮点数求和会有 0.30000000000000004 这类尾巴，四舍五入到分再返回
    return {
        "income_total": round(income_total, 2),
        "expense_total": round(expense_total, 2),
        "balance_total": round(balance_total, 2),
        "reimbursement_pending": round(reimb["pending"], 2),
        "reimbursement_done": round(reimb["done"], 2),
    }


def recent_7_days(user_id=None):
    """近 7 天收支趋势（图表数据）：按天返回 income / expense，缺天补 0。

    - 强制 user_id 过滤，多用户隔离不因加缓存而破防；
    - deleted_at IS NULL；transfer 不计入收支（与 get_statistics 口径一致）；
    - 日期区间在 Python 算好后当参数传，不用 SQLite 的 date('now','localtime')，
      7 个日期桶也在内存补齐，避免 SQL 造日期序列的方言差异，SQLite / MySQL 通吃。
    """
    uid = _resolve_user_id(user_id)
    today = datetime.date.today()
    days = [today - datetime.timedelta(days=offset) for offset in range(6, -1, -1)]
    start, end = days[0].isoformat(), days[-1].isoformat()
    # 上界用半开区间：records.date 实际可能存 'YYYY-MM-DD HH:MM'，
    # 字符串比较下 'YYYY-MM-DD HH:MM' <= 'YYYY-MM-DD' 为假，会把当天记录整片漏掉。
    # 故 SQL 上界取「末日 +1 天」，返回体 "to" 仍保持末日本身，前端契约不变。
    end_exclusive = (days[-1] + datetime.timedelta(days=1)).isoformat()
    conn = get_conn()
    try:
        rows = conn.execute(
            "SELECT date, type, COALESCE(SUM(amount), 0) AS total "
            "  FROM records "
            " WHERE user_id = ? AND deleted_at IS NULL "
            "   AND type IN ('income', 'expense') AND date >= ? AND date < ? "
            "   AND (exclude_from_stats IS NULL OR exclude_from_stats = 0) "
            " GROUP BY date, type",
            (uid, start, end_exclusive),
        ).fetchall()
    finally:
        conn.close()

    totals = {}
    for row in rows:
        key = (str(row["date"])[:10], row["type"])
        # 同一天可能存在多种 date 串（老数据 'YYYY-MM-DD' 与新数据 'YYYY-MM-DD HH:MM'
        # 并存），GROUP BY date 会把它们拆成多组；这里必须按「日期 + 类型」累加，
        # 直接赋值会让后者覆盖前者，丢掉当天的部分记录（与统计口径不一致）。
        totals[key] = round(totals.get(key, 0.0) + float(row["total"] or 0), 2)
    return {
        "from": start,
        "to": end,
        "days": [
            {
                "date": day.isoformat(),
                "income": totals.get((day.isoformat(), "income"), 0.0),
                "expense": totals.get((day.isoformat(), "expense"), 0.0),
            }
            for day in days
        ],
    }


# ---------------- 通讯录与借贷（v0.07） ----------------

DEBT_TYPES = ("lend", "borrow")  # lend=我借出（对方欠我），borrow=我借入（我欠对方）
DEBT_STATUSES = ("unpaid", "paid")


def _row_to_contact(row):
    return {
        "id": row["id"],
        "name": row["name"],
        "identity": row["identity"],
        "phone": row["phone"],
        "wechat": row["wechat"],
    }


def list_contacts():
    """全部联系人，顺带带出借贷条数，前端列表不用逐个人再查一次。"""
    conn = get_conn()
    try:
        rows = conn.execute(
            "SELECT c.id, c.name, c.identity, c.phone, c.wechat, "
            "       COUNT(d.id) AS debt_count "
            "  FROM contacts c LEFT JOIN debts d ON d.contact_id = c.id "
            "       AND d.user_id = c.user_id "
            " WHERE c.user_id = ? "
            " GROUP BY c.id "
            " ORDER BY c.id",
            (_uid(),),
        ).fetchall()
        contacts = []
        for row in rows:
            contact = _row_to_contact(row)
            contact["debt_count"] = row["debt_count"]
            contacts.append(contact)
        return contacts
    finally:
        conn.close()


def get_contact(contact_id):
    conn = get_conn()
    try:
        row = conn.execute(
            "SELECT id, name, identity, phone, wechat FROM contacts WHERE id = ? AND user_id = ?",
            (contact_id, _uid()),
        ).fetchone()
        return _row_to_contact(row) if row is not None else None
    finally:
        conn.close()


def create_contact(name, identity="", phone="", wechat=""):
    """新建联系人，返回 (联系人字典, 错误信息)。姓名重复直接拒绝。"""
    name = (name or "").strip()
    if not name:
        return None, "联系人姓名不能为空"

    conn = get_conn()
    contact_id = None
    try:
        with conn:
            cur = conn.execute(
                "INSERT INTO contacts (user_id, name, identity, phone, wechat) VALUES (?, ?, ?, ?, ?)",
                (
                    _uid(),
                    name,
                    (identity or "").strip(),
                    (phone or "").strip(),
                    (wechat or "").strip(),
                ),
            )
            contact_id = cur.lastrowid
            uid = _uid()
            _sync_write_meta(
                conn, "contact", _sync_entity_key(uid, contact_id), str(contact_id),
                "upsert",
                _sync_row_payload(conn, "contacts", "id = ? AND user_id = ?", (contact_id, uid))
                or {"user_id": uid, "id": contact_id, "name": name},
                user_id=uid,
            )
    except sqlite3.IntegrityError:
        return None, "联系人「%s」已存在" % name
    finally:
        conn.close()
    return get_contact(contact_id), None


def update_contact(contact_id, name=None, identity=None, phone=None, wechat=None):
    """改联系人，只改传进来的字段，返回 (联系人字典, 错误信息)。"""
    fields = {}
    if name is not None:
        name = name.strip()
        if not name:
            return None, "联系人姓名不能为空"
        fields["name"] = name
    for key, value in (("identity", identity), ("phone", phone), ("wechat", wechat)):
        if value is not None:
            fields[key] = value.strip()
    if not fields:
        return None, "没有要修改的字段"

    conn = get_conn()
    try:
        with conn:
            exists = conn.execute(
                "SELECT 1 FROM contacts WHERE id = ? AND user_id = ?",
                (contact_id, _uid()),
            ).fetchone()
            if exists is None:
                return None, "联系人不存在"
            assignments = ", ".join("%s = ?" % key for key in fields)
            conn.execute(
                "UPDATE contacts SET " + assignments + " WHERE id = ?",
                list(fields.values()) + [contact_id],
            )
            uid = _uid()
            _sync_write_meta(
                conn, "contact", _sync_entity_key(uid, contact_id), str(contact_id),
                "upsert",
                _sync_row_payload(conn, "contacts", "id = ? AND user_id = ?", (contact_id, uid))
                or {"user_id": uid, "id": contact_id},
                user_id=uid,
            )
    except sqlite3.IntegrityError:
        return None, "联系人姓名已存在"
    finally:
        conn.close()
    return get_contact(contact_id), None


def delete_contact(contact_id):
    """删联系人，返回 (是否删除, 错误信息)。还有借贷或报销关联时不让删。"""
    conn = get_conn()
    try:
        with conn:
            exists = conn.execute(
                "SELECT 1 FROM contacts WHERE id = ? AND user_id = ?",
                (contact_id, _uid()),
            ).fetchone()
            if exists is None:
                return False, "联系人不存在"

            debts_used = conn.execute(
                "SELECT COUNT(*) AS c FROM debts WHERE contact_id = ?", (contact_id,)
            ).fetchone()["c"]
            if debts_used:
                return False, "该联系人还有 %d 条借贷记录，先处理掉再删" % debts_used

            records_used = conn.execute(
                "SELECT COUNT(*) AS c FROM records "
                "WHERE reimbursement_contact_id = ? AND deleted_at IS NULL",
                (contact_id,),
            ).fetchone()["c"]
            if records_used:
                return False, "还有 %d 条账单关联这个联系人的报销" % records_used

            uid = _uid()
            deleted_payload = _sync_row_payload(
                conn, "contacts", "id = ? AND user_id = ?", (contact_id, uid)
            ) or {"user_id": uid, "id": contact_id}
            _sync_write_meta(
                conn, "contact", _sync_entity_key(uid, contact_id), str(contact_id),
                "delete", deleted_payload, user_id=uid,
            )
            conn.execute(
                "DELETE FROM contacts WHERE id = ? AND user_id = ?", (contact_id, uid)
            )
            return True, None
    finally:
        conn.close()


def _row_to_debt(row):
    keys = row.keys()
    repaid = round(row["repaid"] or 0, 2) if "repaid" in keys else 0.0
    amount = round(row["amount"], 2)
    return {
        "id": row["id"],
        "contact_id": row["contact_id"],
        "contact_name": row["contact_name"],
        "account": row["account"],
        "amount": amount,
        "repaid": repaid,
        "remaining": round(max(amount - repaid, 0), 2),
        "type": row["type"],
        "date": normalize_date(row["date"]),
        "status": row["status"],
        "due_date": normalize_date(row["due_date"]) if row["due_date"] else "",
        "interest": round(row["interest"] or 0, 2),
        "image_path": row["image_path"] if "image_path" in keys else "",
        "image_url": row["image_path"] if "image_path" in keys else "",
        "archived": bool(row["archived_at"]) if "archived_at" in keys else False,
        "archived_at": (row["archived_at"] or "") if "archived_at" in keys else "",
    }


DEBT_SELECT = (
    "SELECT d.id, d.contact_id, c.name AS contact_name, d.account, d.amount, "
    "       d.type, d.date, d.status, d.due_date, d.interest, d.image_path, d.repaid, "
    "       d.archived_at "
    "  FROM debts d JOIN contacts c ON c.id = d.contact_id"
)


def list_debts(contact_id=None, status=None, archived=False):
    """借贷列表，新的排前面；可按联系人、结清状态、归档状态筛选。

    archived: False（默认）只看未归档；True 只看已归档；None / "all" 不过滤。
    """
    conn = get_conn()
    try:
        sql = DEBT_SELECT
        conditions = []
        params = []
        if contact_id is not None:
            conditions.append("d.contact_id = ?")
            params.append(contact_id)
        if status:
            conditions.append("d.status = ?")
            params.append(status)
        if archived is None or archived == "all":
            pass
        elif archived in (True, 1, "1", "true", "yes"):
            conditions.append("d.archived_at != ''")
        else:
            conditions.append("d.archived_at = ''")
        conditions.append("d.user_id = ?")
        params.append(_uid())
        if conditions:
            sql += " WHERE " + " AND ".join(conditions)
        sql += " ORDER BY d.date DESC, d.id DESC"
        return [_row_to_debt(row) for row in conn.execute(sql, params).fetchall()]
    finally:
        conn.close()


def get_debt(debt_id):
    conn = get_conn()
    try:
        row = conn.execute(
        DEBT_SELECT + " WHERE d.id = ? AND d.user_id = ?", (debt_id, _uid())
    ).fetchone()
        return _row_to_debt(row) if row is not None else None
    finally:
        conn.close()


def _check_debt_amount(amount):
    """金额必须是大于 0 的有限数字，返回错误信息（合法为 None）。"""
    if isinstance(amount, bool) or not isinstance(amount, (int, float)):
        return "amount 必须是数字"
    if not (0 < float(amount) < float("inf")):
        return "amount 必须是大于 0 的数字"
    return None


def create_debt(
    contact_id,
    amount,
    debt_type="lend",
    account=DEFAULT_ACCOUNT,
    date=None,
    status="unpaid",
    due_date="",
    interest=0,
    image_path="",
):
    """新增一条借贷，返回 (借贷字典, 错误信息)。"""
    if isinstance(contact_id, bool) or not isinstance(contact_id, int):
        return None, "contact_id 必须是整数"
    problem = _check_debt_amount(amount)
    if problem is not None:
        return None, problem
    if debt_type not in DEBT_TYPES:
        return None, "type 只能是 lend / borrow"
    if status not in DEBT_STATUSES:
        return None, "status 只能是 unpaid / paid"
    account = (account or "").strip()
    if not account:
        return None, "account 不能为空"
    if not date:
        date = datetime.datetime.now().strftime("%Y-%m-%d %H:%M")

    conn = get_conn()
    debt_id = None
    try:
        with conn:
            exists = conn.execute(
                "SELECT 1 FROM contacts WHERE id = ? AND user_id = ?",
                (contact_id, _uid()),
            ).fetchone()
            if exists is None:
                return None, "联系人不存在"
            problem = _debt_balance_problem(conn, account)
            if problem is not None:
                return None, problem
            debt_id = 0
            cur = conn.execute(
                "INSERT INTO debts (user_id, contact_id, account, amount, type, date, "
                "                   status, due_date, interest, image_path) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    _uid(),
                    contact_id,
                    account,
                    round(float(amount), 2),
                    debt_type,
                    normalize_date(date),
                    status,
                    normalize_date(due_date) if due_date else "",
                    round(float(interest or 0), 2),
                    image_path or "",
                ),
            )
            debt_id = cur.lastrowid
            # 借出=钱从账户出去，借入=钱进账户，和账单共用同一套余额规则
            _apply_effects(conn, _debt_effects(debt_type, account, round(float(amount), 2)))
            uid = _uid()
            _sync_write_meta(
                conn, "debt", _sync_entity_key(uid, debt_id), str(debt_id), "upsert",
                _sync_row_payload(conn, "debts", "id = ? AND user_id = ?", (debt_id, uid))
                or {"user_id": uid, "id": debt_id}, user_id=uid,
            )
            _sync_bulk_upsert(
                conn, "account", "accounts", "user_id = ? AND name = ?", (uid, account),
                local_id_column="name", uid=uid,
            )
    finally:
        conn.close()
    return get_debt(debt_id), None


def update_debt(
    debt_id,
    contact_id=None,
    amount=None,
    debt_type=None,
    account=None,
    date=None,
    status=None,
    due_date=None,
    interest=None,
    image_path=None,
):
    """改借贷，只改传进来的字段，返回 (借贷字典, 错误信息)。"""
    fields = {}
    if contact_id is not None:
        if isinstance(contact_id, bool) or not isinstance(contact_id, int):
            return None, "contact_id 必须是整数"
        fields["contact_id"] = contact_id
    if amount is not None:
        problem = _check_debt_amount(amount)
        if problem is not None:
            return None, problem
        fields["amount"] = round(float(amount), 2)
    if debt_type is not None:
        if debt_type not in DEBT_TYPES:
            return None, "type 只能是 lend / borrow"
        fields["type"] = debt_type
    if account is not None:
        account = account.strip()
        if not account:
            return None, "account 不能为空"
        fields["account"] = account
    if date is not None:
        fields["date"] = normalize_date(date)
    if status is not None:
        if status not in DEBT_STATUSES:
            return None, "status 只能是 unpaid / paid"
        fields["status"] = status
    if due_date is not None:
        fields["due_date"] = normalize_date(due_date) if str(due_date).strip() else ""
    if interest is not None:
        try:
            value = round(float(interest), 2)
        except (TypeError, ValueError):
            return None, "interest 必须是数字"
        if value < 0:
            return None, "利息不能是负数"
        fields["interest"] = value
    if image_path is not None:
        fields["image_path"] = str(image_path)
    if not fields:
        return None, "没有要修改的字段"

    conn = get_conn()
    try:
        with conn:
            exists = conn.execute(
                "SELECT 1 FROM debts WHERE id = ? AND user_id = ?", (debt_id, _uid())
            ).fetchone()
            if exists is None:
                return None, "借贷记录不存在"
            if "contact_id" in fields:
                contact = conn.execute(
                    "SELECT 1 FROM contacts WHERE id = ? AND user_id = ?",
                    (fields["contact_id"], _uid()),
                ).fetchone()
                if contact is None:
                    return None, "联系人不存在"
            old = conn.execute(
                "SELECT account, amount, type FROM debts WHERE id = ? AND user_id = ?",
                (debt_id, _uid()),
            ).fetchone()
            new_account = fields.get("account", old["account"])
            if "account" in fields:
                problem = _debt_balance_problem(conn, new_account)
                if problem is not None:
                    return None, problem
            # 金额/类型/账户任一变化，先把旧影响整体撤回，再按新值记一次
            _apply_effects(
                conn, _reverse_effects(_debt_effects(old["type"], old["account"], old["amount"]))
            )
            _apply_effects(
                conn,
                _debt_effects(
                    fields.get("type", old["type"]),
                    new_account,
                    fields.get("amount", old["amount"]),
                ),
            )
            # v0.13.8：金额调小到低于已还金额时，已还金额跟着收敛，避免出现负数待还
            if "amount" in fields:
                current_repaid = conn.execute(
                    "SELECT repaid FROM debts WHERE id = ? AND user_id = ?",
                    (debt_id, _uid()),
                ).fetchone()["repaid"] or 0
                fields["repaid"] = round(min(float(current_repaid), fields["amount"]), 2)
            if fields.get("status") and fields["status"] != "paid":
                fields["archived_at"] = ""
            assignments = ", ".join("%s = ?" % key for key in fields)
            conn.execute(
                "UPDATE debts SET " + assignments + " WHERE id = ? AND user_id = ?",
                list(fields.values()) + [debt_id, _uid()],
            )
            uid = _uid()
            _sync_write_meta(
                conn, "debt", _sync_entity_key(uid, debt_id), str(debt_id), "upsert",
                _sync_row_payload(conn, "debts", "id = ? AND user_id = ?", (debt_id, uid))
                or {"user_id": uid, "id": debt_id}, user_id=uid,
            )
            for affected in {old["account"], new_account}:
                if affected:
                    _sync_bulk_upsert(
                        conn, "account", "accounts", "user_id = ? AND name = ?",
                        (uid, affected), local_id_column="name", uid=uid,
                    )
    finally:
        conn.close()
    return get_debt(debt_id), None


def delete_debt(debt_id):
    """删除借贷，返回 (是否删除, 错误信息)。"""
    conn = get_conn()
    try:
        with conn:
            exists = conn.execute(
                "SELECT account, amount, type FROM debts WHERE id = ? AND user_id = ?",
                (debt_id, _uid()),
            ).fetchone()
            if exists is None:
                return False, "借贷记录不存在"
            uid = _uid()
            deleted_payload = _sync_row_payload(
                conn, "debts", "id = ? AND user_id = ?", (debt_id, uid)
            ) or {"user_id": uid, "id": debt_id}
            _sync_write_meta(
                conn, "debt", _sync_entity_key(uid, debt_id), str(debt_id),
                "delete", deleted_payload, user_id=uid,
            )
            conn.execute("DELETE FROM debts WHERE id = ? AND user_id = ?", (debt_id, uid))
            # 删掉借贷就把当时动过的余额还回去
            _apply_effects(
                conn,
                _reverse_effects(
                    _debt_effects(exists["type"], exists["account"], exists["amount"])
                ),
            )
            # 删除借贷会反向余额变动，账户余额也要同步
            if exists["account"]:
                _sync_bulk_upsert(
                    conn, "account", "accounts", "user_id = ? AND name = ?",
                    (uid, exists["account"]), local_id_column="name", uid=uid,
                )
            return True, None
    finally:
        conn.close()



def archive_debt(debt_id, archived=True):
    """归档 / 取消归档借贷；只有已结清（status='paid'）的借贷可以归档。"""
    conn = get_conn()
    try:
        with conn:
            row = conn.execute(
                "SELECT status FROM debts WHERE id = ? AND user_id = ?", (debt_id, _uid())
            ).fetchone()
            if row is None:
                return None, "借贷记录不存在"
            if archived and row["status"] != "paid":
                return None, "只有已结清的借贷才能归档"
            stamp = datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S") if archived else ""
            conn.execute(
                "UPDATE debts SET archived_at = ? WHERE id = ? AND user_id = ?",
                (stamp, debt_id, _uid()),
            )
            uid = _uid()
            _sync_write_meta(
                conn, "debt", _sync_entity_key(uid, debt_id), str(debt_id), "upsert",
                _sync_row_payload(conn, "debts", "id = ? AND user_id = ?", (debt_id, uid))
                or {"user_id": uid, "id": debt_id}, user_id=uid,
            )
    finally:
        conn.close()
    return get_debt(debt_id), None


def settle_debt(debt_id, settle_date=None):
    """结清一条借贷：标记 paid；有利息时自动生成一笔利息收支账单。

    借出（lend）收到利息 = 收入；借入（borrow）付出利息 = 支出。
    返回 (借贷字典, 利息账单或 None, 错误信息)。
    """
    debt = get_debt(debt_id)
    if debt is None:
        return None, None, "借贷记录不存在"
    if debt["status"] == "paid":
        return debt, None, None
    settled, settle_error = update_debt(debt_id, status="paid")
    if settle_error is not None or settled is None:
        return None, None, settle_error or "结清失败"
    interest = round(float(debt.get("interest") or 0), 2)
    record = None
    if interest > 0:
        category = "利息收入" if debt["type"] == "lend" else "利息支出"
        note = "借贷利息：%s" % (debt.get("contact_name") or "")
        record_id, error = add_record(
            interest,
            category,
            note,
            normalize_date(settle_date) if settle_date else datetime.datetime.now().strftime("%Y-%m-%d"),
            debt.get("account") or DEFAULT_ACCOUNT,
            "income" if debt["type"] == "lend" else "expense",
        )
        if error is None:
            record = get_record(record_id)
    return get_debt(debt_id), record, None


def repay_debt(debt_id, amount, account=None, repay_date=None):
    """v0.13.8 还款/收款闭环：一次事务里改余额 + 生成流水 + 累加已还 + 结清。

    - 借入（borrow）还款：资金账户 **减少**，生成一条 expense 流水，分类「借入还款」
    - 借出（lend）收回：资金账户 **增加**，生成一条 income 流水，分类「借出收款」
    部分还款时 debt.status 仍为 unpaid，累加到 repaid；还满自动置 paid。
    返回 (借贷字典, 流水字典或 None, 错误信息)。
    """
    problem = _check_debt_amount(amount)
    if problem is not None:
        return None, None, problem
    amount = round(float(amount), 2)
    conn = get_conn()
    record_id = None
    try:
        with conn:
            row = conn.execute(
                "SELECT d.id, c.name AS contact_name, d.account, d.amount, d.type, "
                "       d.status, d.repaid "
                "  FROM debts d JOIN contacts c ON c.id = d.contact_id "
                " WHERE d.id = ? AND d.user_id = ?",
                (debt_id, _uid()),
            ).fetchone()
            if row is None:
                return None, None, "借贷记录不存在"
            if row["status"] == "paid":
                return None, None, "这笔借贷已经结清"
            repaid = round(row["repaid"] or 0, 2)
            remaining = round(row["amount"] - repaid, 2)
            if amount > remaining + 1e-9:
                return None, None, "还款金额不能超过剩余待还 %.2f" % remaining
            use_account = (account or row["account"] or "").strip()
            if not use_account:
                return None, None, "account 不能为空"
            exists = conn.execute(
                "SELECT 1 FROM accounts WHERE name = ? AND user_id = ?",
                (use_account, _uid()),
            ).fetchone()
            if exists is None:
                return None, None, "账户「%s」不存在" % use_account

            is_borrow = row["type"] == "borrow"
            record_type = "expense" if is_borrow else "income"
            category = "借入还款" if is_borrow else "借出收款"
            note = ("借入还款" if is_borrow else "借出收款") + " #%d · %s" % (
                debt_id,
                row["contact_name"] or "",
            )
            when = (
                normalize_date(repay_date)
                if repay_date
                else datetime.datetime.now().strftime("%Y-%m-%d %H:%M")
            )
            cur = conn.execute(
                """
                INSERT INTO records
                       (user_id, amount, category, category_id, note, date, account, type,
                        formula, to_account, fee, is_reimbursable,
                        reimbursement_contact_id, reimbursed_amount, total_reimbursement,
                        image_path, created_at)
                VALUES (?, ?, ?, NULL, ?, ?, ?, ?, '', '', 0, 0, NULL, 0, 0, '',
                        datetime('now','localtime'))
                """,
                (_uid(), amount, category, note, when, use_account, record_type),
            )
            record_id = cur.lastrowid
            _v024_apply_record_effects(conn, record_type, use_account, "", amount, 0)
            new_repaid = round(repaid + amount, 2)
            status = "paid" if new_repaid >= row["amount"] - 1e-9 else "unpaid"
            conn.execute(
                "UPDATE debts SET repaid = ?, status = ? WHERE id = ? AND user_id = ?",
                (min(new_repaid, round(row["amount"], 2)), status, debt_id, _uid()),
            )
            uid = _uid()
            _sync_write_meta(
                conn, "debt", _sync_entity_key(uid, debt_id), str(debt_id), "upsert",
                _sync_row_payload(conn, "debts", "id = ? AND user_id = ?", (debt_id, uid))
                or {"user_id": uid, "id": debt_id}, user_id=uid,
            )
            if record_id:
                _sync_write_meta(
                    conn, "record", _sync_entity_key(uid, record_id), str(record_id),
                    "upsert",
                    _sync_row_payload(conn, "records", "id = ? AND user_id = ?", (record_id, uid))
                    or {"user_id": uid, "id": record_id}, user_id=uid,
                )
            _sync_bulk_upsert(
                conn, "account", "accounts", "user_id = ? AND name = ?", (uid, use_account),
                local_id_column="name", uid=uid,
            )
    finally:
        conn.close()
    return get_debt(debt_id), get_record(record_id), None


def reimburse_record(record_id, amount=None, account=None, reimburse_date=None):
    """v0.13.8 报销闭环：把一条可报销支出的未报销部分入账。

    流程与借贷对称：资金账户 **增加**（公司/对方打钱进来），生成一条 income 流水
    （分类「报销入账」，备注带原账目 id），同时累加 records.reimbursed_amount。
    不传 amount 时默认把剩余未报销金额全部结清。
    返回 (账目字典, 流水字典或 None, 错误信息)。
    """
    record = get_record(record_id)
    if record is None:
        return None, None, "账目不存在"
    if not record.get("is_reimbursable"):
        return None, None, "这条账目没有开启报销"
    total = round(float(record.get("total_reimbursement") or 0), 2)
    paid = round(float(record.get("reimbursed_amount") or 0), 2)
    remaining = round(total - paid, 2)
    if remaining <= 0:
        return None, None, "这条账目已经全部报销"
    if amount is None:
        amount = remaining
    problem = _check_debt_amount(amount)
    if problem is not None:
        return None, None, problem
    amount = round(float(amount), 2)
    if amount > remaining + 1e-9:
        return None, None, "报销金额不能超过待报销 %.2f" % remaining
    use_account = (account or "").strip()
    if not use_account:
        return None, None, "报销必须选择一个入账账户"
    conn = get_conn()
    record_new_id = None
    try:
        with conn:
            exists = conn.execute(
                "SELECT 1 FROM accounts WHERE name = ? AND user_id = ?",
                (use_account, _uid()),
            ).fetchone()
            if exists is None:
                return None, None, "账户「%s」不存在" % use_account
            when = (
                normalize_date(reimburse_date)
                if reimburse_date
                else datetime.datetime.now().strftime("%Y-%m-%d %H:%M")
            )
            note = "报销入账 #%d · %s" % (
                record_id,
                (record.get("note") or record.get("category") or "").strip(),
            )
            cur = conn.execute(
                """
                INSERT INTO records
                       (user_id, amount, category, category_id, note, date, account, type,
                        formula, to_account, fee, is_reimbursable,
                        reimbursement_contact_id, reimbursed_amount, total_reimbursement,
                        image_path, created_at)
                VALUES (?, ?, '报销入账', NULL, ?, ?, ?, 'income', '', '', 0, 0, NULL, 0, 0,
                        '', datetime('now','localtime'))
                """,
                (_uid(), amount, note, when, use_account),
            )
            record_new_id = cur.lastrowid
            _v024_apply_record_effects(conn, "income", use_account, "", amount, 0)
            conn.execute(
                "UPDATE records SET reimbursed_amount = ? WHERE id = ? AND user_id = ?",
                (round(min(paid + amount, total), 2), record_id, _uid()),
            )
            uid = _uid()
            for rid in (record_id, record_new_id):
                if rid:
                    _sync_write_meta(
                        conn, "record", _sync_entity_key(uid, rid), str(rid), "upsert",
                        _sync_row_payload(
                            conn, "records", "id = ? AND user_id = ?", (rid, uid)
                        ) or {"user_id": uid, "id": rid}, user_id=uid,
                    )
            _sync_bulk_upsert(
                conn, "account", "accounts", "user_id = ? AND name = ?", (uid, use_account),
                local_id_column="name", uid=uid,
            )
    finally:
        conn.close()
    return get_record(record_id), get_record(record_new_id), None


# ---------------- 图标素材库（v0.12.3） ----------------


def _row_to_icon(row):
    return {
        "id": row["id"],
        "name": row["name"],
        "path": row["path"],
        "is_system": bool(row["is_system"]),
        "user_id": row["user_id"],
        "created_at": row["created_at"],
    }


def list_icons(include_others=False):
    """图标列表：系统内置 + 当前用户上传；include_others 是管理端看所有人上传。"""
    conn = get_conn()
    try:
        if include_others:
            rows = conn.execute(
                "SELECT id, name, path, is_system, user_id, created_at FROM icons "
                "ORDER BY is_system DESC, id ASC"
            ).fetchall()
        else:
            rows = conn.execute(
                "SELECT id, name, path, is_system, user_id, created_at FROM icons "
                "WHERE is_system = 1 OR user_id = ? ORDER BY is_system DESC, id ASC",
                (_uid(),),
            ).fetchall()
        return [_row_to_icon(row) for row in rows]
    finally:
        conn.close()


def add_icon(name, path, is_system=False, owner_id=None):
    """新增图标，返回图标字典；普通用户只能给自己加。"""
    name = (name or "").strip()[:40]
    path = (path or "").strip()
    if not path:
        raise RecordError("图标地址不能为空")
    user_id = 0 if is_system else (owner_id if owner_id is not None else _uid())
    conn = get_conn()
    try:
        with conn:
            cur = conn.execute(
                "INSERT INTO icons (name, path, is_system, user_id) VALUES (?, ?, ?, ?)",
                (name, path, 1 if is_system else 0, user_id),
            )
        row = conn.execute(
            "SELECT id, name, path, is_system, user_id, created_at FROM icons WHERE id = ?",
            (cur.lastrowid,),
        ).fetchone()
        return _row_to_icon(row)
    finally:
        conn.close()


def delete_icon(icon_id):
    """删除自己的图标；系统内置与别人的图标删不掉。返回 (是否删除, 错误信息)。"""
    conn = get_conn()
    try:
        with conn:
            row = conn.execute(
                "SELECT is_system, user_id FROM icons WHERE id = ?", (icon_id,)
            ).fetchone()
            if row is None:
                return False, "图标不存在"
            if row["is_system"]:
                return False, "系统内置图标不能删除"
            if row["user_id"] != _uid():
                return False, "只能删除自己上传的图标"
            uid = _uid()
            # icon_setting 主键为 (user_id, kind, name)，一个图标可能被多处引用，
            # 逐条写墓碑并保留删前完整行。
            setting_rows = conn.execute(
                "SELECT * FROM user_icon_settings WHERE icon_id = ? AND user_id = ?",
                (icon_id, uid),
            ).fetchall()
            for setting in setting_rows:
                local_key = "%s:%s" % (setting["kind"], setting["name"])
                _sync_write_meta(
                    conn, "icon_setting", _sync_entity_key(uid, local_key),
                    local_key, "delete",
                    {k: setting[k] for k in setting.keys()}, user_id=uid,
                )
            conn.execute("DELETE FROM icons WHERE id = ?", (icon_id,))
            conn.execute("DELETE FROM user_icon_settings WHERE icon_id = ?", (icon_id,))
            return True, None
    finally:
        conn.close()


def set_user_icon(kind, name, icon_id):
    """把某个分类/账户换成指定图标；返回 True/False。"""
    if kind not in ("category", "account"):
        raise RecordError("kind 只能是 category / account")
    icon = None
    conn = get_conn()
    try:
        with conn:
            icon = conn.execute("SELECT id FROM icons WHERE id = ?", (icon_id,)).fetchone()
            if icon is None:
                return False
            conn.execute(
                "INSERT INTO user_icon_settings (user_id, kind, name, icon_id) VALUES (?, ?, ?, ?) "
                "ON CONFLICT(user_id, kind, name) DO UPDATE SET icon_id = excluded.icon_id",
                (_uid(), kind, name, icon_id),
            )
            uid = _uid()
            local_key = "%s:%s" % (kind, name)
            _sync_write_meta(
                conn, "icon_setting", _sync_entity_key(uid, local_key), local_key,
                "upsert",
                {"user_id": uid, "kind": kind, "name": name, "icon_id": icon_id},
                user_id=uid,
            )
            return True
    finally:
        conn.close()


def clear_user_icon(kind, name):
    conn = get_conn()
    try:
        with conn:
            uid = _uid()
            deleted_payload = _sync_row_payload(
                conn, "user_icon_settings",
                "user_id = ? AND kind = ? AND name = ?", (uid, kind, name),
            ) or {"user_id": uid, "kind": kind, "name": name}
            local_key = "%s:%s" % (kind, name)
            _sync_write_meta(
                conn, "icon_setting", _sync_entity_key(uid, local_key), local_key,
                "delete", deleted_payload, user_id=uid,
            )
            conn.execute(
                "DELETE FROM user_icon_settings WHERE user_id = ? AND kind = ? AND name = ?",
                (uid, kind, name),
            )
            return True
    finally:
        conn.close()


def list_user_icons():
    """当前用户的图标覆盖设置：{category: {名字: 图标}, account: {...}}。"""
    conn = get_conn()
    try:
        rows = conn.execute(
            "SELECT s.kind, s.name, s.icon_id, i.path, i.name AS icon_name "
            "  FROM user_icon_settings s JOIN icons i ON i.id = s.icon_id "
            " WHERE s.user_id = ?",
            (_uid(),),
        ).fetchall()
        result = {"category": {}, "account": {}}
        for row in rows:
            result.setdefault(row["kind"], {})[row["name"]] = {
                "icon_id": row["icon_id"],
                "path": row["path"],
                "icon_name": row["icon_name"],
            }
        return result
    finally:
        conn.close()


# ---------------- 通知（v0.06.2） ----------------


# 通知状态（v0.11.1）：draft=AI 起草或人工存草稿，待后台审核；published=前台可见
NOTIFICATION_STATUSES = ("draft", "published")
NOTIFICATION_COLUMNS = (
    "id, title, content, image_url, publish_date, visible_at, status"
)


def _row_to_notification(row):
    return {
        "id": row["id"],
        "title": row["title"],
        "content": row["content"],
        "image_url": row["image_url"],
        "publish_date": row["publish_date"],
        "visible_at": row["visible_at"] if "visible_at" in row.keys() else row["publish_date"],
        "status": row["status"] if "status" in row.keys() else "published",
    }


def list_notifications(status=None, visible_only=False):
    """通知列表，按展示时间倒序（新发的排最上面）。

    status 传 "published" 只给前台已发布列表，传 "draft" 是后台待审核草稿；
    visible_only=True 时只返回「已到生效时间」的已发布通知（前台严格用这个）。
    生效时间没到（比如设成明天）的通知今天绝对不可见。
    """
    sql = "SELECT " + NOTIFICATION_COLUMNS + " FROM notifications"
    params = []
    where = []
    if status:
        if status not in NOTIFICATION_STATUSES:
            raise RecordError("status 只能是 draft / published")
        where.append("status = ?")
        params.append(status)
    if visible_only:
        where.append("status = 'published'")
        where.append("visible_at <= ?")
        params.append(datetime.datetime.now().strftime("%Y-%m-%d %H:%M"))
    if where:
        sql += " WHERE " + " AND ".join(where)
    sql += " ORDER BY publish_date DESC, id DESC"

    conn = get_conn()
    try:
        rows = conn.execute(sql, params).fetchall()
        return [_row_to_notification(row) for row in rows]
    finally:
        conn.close()


def create_notification(
    title, content="", image_url="", publish_date=None, status="published", visible_at=None
):
    """发布一条通知（或存草稿），返回入库后的完整字典。

    v0.11.7 双时间：
    - publish_date 只作为「展示时间」；
    - visible_at 是「生效时间」，前台按它过滤；
    - 发布时间留空时用生效时间兜底；生效时间留空时用发布时间兜底。
    """
    title = (title or "").strip()
    if not title:
        raise RecordError("通知标题不能为空")

    status = (status or "published").strip()
    if status not in NOTIFICATION_STATUSES:
        raise RecordError("status 只能是 draft / published")

    publish_date = (publish_date or "").strip()
    visible_at = (visible_at or "").strip()
    if not publish_date:
        publish_date = visible_at or datetime.datetime.now().strftime("%Y-%m-%d %H:%M")
    if not visible_at:
        visible_at = publish_date

    conn = get_conn()
    try:
        with conn:
            cursor = conn.execute(
                "INSERT INTO notifications "
                "       (title, content, image_url, publish_date, visible_at, status) "
                "VALUES (?, ?, ?, ?, ?, ?)",
                (title, content or "", image_url or "", publish_date, visible_at, status),
            )
            new_id = cursor.lastrowid
        row = conn.execute(
            "SELECT " + NOTIFICATION_COLUMNS + " FROM notifications WHERE id = ?",
            (new_id,),
        ).fetchone()
        return _row_to_notification(row)
    finally:
        conn.close()


def publish_notification(notify_id):
    """把草稿发布出去：status 改 published。

    v0.11.7：不动用户排好的生效时间；只有没生效时间时才补成当前时间。
    展示时间没填也补成现在。
    """
    conn = get_conn()
    try:
        exists = conn.execute(
            "SELECT publish_date, visible_at FROM notifications WHERE id = ?", (notify_id,)
        ).fetchone()
        if exists is None:
            return None
        now = datetime.datetime.now().strftime("%Y-%m-%d %H:%M")
        publish_date = (exists["publish_date"] or "").strip() or now
        visible_at = (exists["visible_at"] or "").strip() or now
        with conn:
            conn.execute(
                "UPDATE notifications SET status = 'published', publish_date = ?, "
                "visible_at = ? WHERE id = ?",
                (publish_date, visible_at, notify_id),
            )
        row = conn.execute(
            "SELECT " + NOTIFICATION_COLUMNS + " FROM notifications WHERE id = ?",
            (notify_id,),
        ).fetchone()
        return _row_to_notification(row)
    finally:
        conn.close()


def update_notification(
    notify_id,
    title=None,
    content=None,
    image_url=None,
    publish_date=None,
    status=None,
    visible_at=None,
):
    """改通知：只更新传进来的字段（None 表示不动），返回改后的完整字典。

    没有这条通知返回 None，由 app.py 转成 404。
    """
    fields = {}
    if title is not None:
        title = str(title).strip()
        if not title:
            raise RecordError("通知标题不能为空")
        fields["title"] = title
    if status is not None:
        status = str(status).strip()
        if status not in NOTIFICATION_STATUSES:
            raise RecordError("status 只能是 draft / published")
        fields["status"] = status
    if content is not None:
        fields["content"] = content
    if image_url is not None:
        fields["image_url"] = image_url
    if publish_date is not None:
        fields["publish_date"] = publish_date
    if visible_at is not None:
        fields["visible_at"] = visible_at

    conn = get_conn()
    try:
        exists = conn.execute("SELECT 1 FROM notifications WHERE id = ?", (notify_id,)).fetchone()
        if exists is None:
            return None
        if fields:
            assignments = ", ".join("%s = ?" % key for key in fields)
            with conn:
                conn.execute(
                    "UPDATE notifications SET " + assignments + " WHERE id = ?",
                    list(fields.values()) + [notify_id],
                )
        row = conn.execute(
            "SELECT " + NOTIFICATION_COLUMNS + " FROM notifications WHERE id = ?",
            (notify_id,),
        ).fetchone()
        return _row_to_notification(row)
    finally:
        conn.close()


def delete_notification(notify_id):
    """删一条通知，返回 True / False。"""
    conn = get_conn()
    try:
        with conn:
            cursor = conn.execute("DELETE FROM notifications WHERE id = ?", (notify_id,))
        return cursor.rowcount > 0
    finally:
        conn.close()


# ---------------- AI 反馈记忆库（v0.10） ----------------

# 反馈状态只有两种：pending=待消化，processed=已经处理（比如已固化进 Prompt 或已人工纠正）
FEEDBACK_STATUSES = ("pending", "processed")


def _row_to_feedback(row):
    return {
        "id": row["id"],
        "raw_text": row["raw_text"],
        "parsed_json": row["parsed_json"],
        "corrected_json": row["corrected_json"],
        "source": row["source"],
        "status": row["status"],
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
    }


def _dump_feedback_json(value):
    """parsed / corrected 既允许存 JSON 字符串，也允许直接传 dict/list，统一序列化成文本。

    None 和空字符串都落成 NULL，方便前端区分「这条没有解析结果」。
    """
    if value is None or value == "":
        return None
    if isinstance(value, str):
        return value
    return json.dumps(value, ensure_ascii=False)


def add_feedback(raw_text, parsed_json=None, corrected_json=None, source=None):
    """记一条 AI 反馈，返回入库后的完整字典（含 id）。raw_text 为空直接抛 RecordError。"""
    raw_text = (raw_text or "").strip()
    if not raw_text:
        raise RecordError("反馈原文不能为空")
    if len(raw_text) > 2000:
        raise RecordError("反馈原文最多 2000 个字符")

    conn = get_conn()
    try:
        with conn:
            cursor = conn.execute(
                "INSERT INTO ai_feedback (user_id, raw_text, parsed_json, corrected_json, source) "
                "VALUES (?, ?, ?, ?, ?)",
                (
                    _uid(),
                    raw_text,
                    _dump_feedback_json(parsed_json),
                    _dump_feedback_json(corrected_json),
                    (source or "").strip() or None,
                ),
            )
            new_id = cursor.lastrowid
        row = conn.execute(
            "SELECT id, raw_text, parsed_json, corrected_json, source, status, "
            "       created_at, updated_at FROM ai_feedback WHERE id = ? AND user_id = ?",
            (new_id, _uid()),
        ).fetchone()
        return _row_to_feedback(row)
    finally:
        conn.close()


def list_feedback(status=None):
    """列出反馈，新的在前；status 传 pending / processed 时按状态过滤。"""
    sql = (
        "SELECT id, raw_text, parsed_json, corrected_json, source, status, "
        "       created_at, updated_at FROM ai_feedback WHERE user_id = ?"
    )
    params = [_uid()]
    if status:
        sql += " AND status = ?"
        params.append(status)
    sql += " ORDER BY id DESC"

    conn = get_conn()
    try:
        rows = conn.execute(sql, params).fetchall()
        return [_row_to_feedback(row) for row in rows]
    finally:
        conn.close()


def update_feedback_status(feedback_id, status):
    """改一条反馈的状态，返回 (改后的字典, 错误信息)。

    状态只认 pending / processed；id 不存在返回 (None, None)，由 app.py 转 404。
    """
    status = (status or "").strip()
    if status not in FEEDBACK_STATUSES:
        return None, "status 只能是 pending / processed"

    conn = get_conn()
    try:
        exists = conn.execute(
            "SELECT 1 FROM ai_feedback WHERE id = ? AND user_id = ?",
            (feedback_id, _uid()),
        ).fetchone()
        if exists is None:
            return None, None
        with conn:
            conn.execute(
                "UPDATE ai_feedback SET status = ?, updated_at = datetime('now','localtime') "
                "WHERE id = ? AND user_id = ?",
                (status, feedback_id, _uid()),
            )
        row = conn.execute(
            "SELECT id, raw_text, parsed_json, corrected_json, source, status, "
            "       created_at, updated_at FROM ai_feedback WHERE id = ? AND user_id = ?",
            (feedback_id, _uid()),
        ).fetchone()
        return _row_to_feedback(row), None
    finally:
        conn.close()


# ---------------- AI 纠错记忆库（v0.11.4） ----------------


def _row_to_memory(row):
    return {
        "id": row["id"],
        "original_text": row["original_text"],
        "raw_category": row["raw_category"],
        "corrected_category": row["corrected_category"],
        "note": row["note"],
        "created_at": row["created_at"],
    }


def add_ai_memory(original_text, raw_category, corrected_category, note=""):
    """记一条人工纠错，返回入库后的完整字典（含 id）。

    这是「用户教 AI」的持久记忆：下次解析前取最近几条塞进 Prompt 当 few-shot。
    纠正后的分类必填，原始文本可以为空（比如详情页只改了分类没留原话）。
    """
    original_text = (original_text or "").strip()
    corrected_category = (corrected_category or "").strip()
    if not corrected_category:
        raise RecordError("纠正后的分类不能为空")
    if len(original_text) > 2000:
        raise RecordError("原始文本最多 2000 个字符")

    conn = get_conn()
    try:
        with conn:
            cursor = conn.execute(
                "INSERT INTO ai_memory "
                "       (user_id, original_text, raw_category, corrected_category, note) "
                "VALUES (?, ?, ?, ?, ?)",
                (
                    _uid(),
                    original_text,
                    (raw_category or "").strip() or None,
                    corrected_category,
                    (note or "").strip()[:200] or None,
                ),
            )
            new_id = cursor.lastrowid
        row = conn.execute(
            "SELECT id, original_text, raw_category, corrected_category, note, created_at "
            "FROM ai_memory WHERE id = ? AND user_id = ?",
            (new_id, _uid()),
        ).fetchone()
        return _row_to_memory(row)
    finally:
        conn.close()


def list_ai_memories(limit=50):
    """列出纠错记忆，新的在前；limit 夹在 1~200 之间，避免一次拉全库。"""
    try:
        limit = int(limit)
    except (TypeError, ValueError):
        limit = 50
    limit = max(1, min(200, limit))

    conn = get_conn()
    try:
        rows = conn.execute(
            "SELECT id, original_text, raw_category, corrected_category, note, created_at "
            "FROM ai_memory WHERE user_id = ? ORDER BY id DESC LIMIT ?",
            (_uid(), limit),
        ).fetchall()
        return [_row_to_memory(row) for row in rows]
    finally:
        conn.close()


def list_ai_memories_for_prompt(limit=200):
    """给 AI Prompt 用的记忆：排除【系统示例】，示例只用于后台列表展示。

    v0.14.1：默认纠错示例写进了同一张表，若直接喂给模型会把所有人的
    few-shot 都变成内置例句。这里按 note 前缀过滤，用户自己写的记忆不受影响。
    """
    return [
        item
        for item in list_ai_memories(limit)
        if SEED_MEMORY_MARK not in (item.get("note") or "")
    ]


def list_recent_ai_memories(limit=3):
    """取最近几条纠错给 Prompt 当 few-shot；条数固定很小，避免提示词被撑爆。"""
    return list_ai_memories_for_prompt(limit)


def search_ai_memories(text, limit=3):
    """按关键词 + 模糊相似度从记忆库里挑最相关的几条（v0.11.5 RAG）。

    和 v0.11.4 的「只取最近 3 条」相比，这里会真的读用户这次说的话：
    - difflib 相似度衡量整句像不像；
    - 2 字片段命中数当作关键词重合度（不引第三方分词，够用且快）；
    - 分数太低的直接不要，不足 limit 时用最近的记忆补齐，保证 Prompt 里总有几条参考。
    """
    query = re.sub(r"\s+", "", (text or "").strip().lower())
    memories = list_ai_memories_for_prompt(200)
    if not query:
        return memories[:limit]

    grams = {query[index : index + 2] for index in range(len(query) - 1)}
    scored = []
    for item in memories:
        original = re.sub(r"\s+", "", (item.get("original_text") or "").lower())
        if not original:
            continue
        ratio = difflib.SequenceMatcher(None, query, original).ratio()
        hits = sum(1 for gram in grams if gram in original)
        score = ratio + min(hits, 5) * 0.15
        if score >= 0.2:
            scored.append((score, item))
    scored.sort(key=lambda pair: pair[0], reverse=True)
    picked = [item for _, item in scored[:limit]]
    if len(picked) < limit:
        for item in memories:
            if item not in picked:
                picked.append(item)
            if len(picked) >= limit:
                break
    return picked[:limit]


def _row_to_correction_log(row):
    def load(raw):
        try:
            value = json.loads(raw) if raw else None
        except (TypeError, ValueError):
            return None
        return value

    return {
        "id": row["id"],
        "record_id": row["record_id"],
        "source": row["source"],
        "original_text": row["original_text"],
        "before": load(row["before_json"]),
        "after": load(row["after_json"]),
        "confidence": row["confidence"],
        "auto_corrected_msg": row["auto_corrected_msg"],
        "created_at": row["created_at"],
    }


def add_ai_correction_log(
    record_id,
    before,
    after,
    original_text="",
    source="bubble",
    confidence=None,
    auto_corrected_msg="",
):
    """记一条 AI 纠错审计日志，返回入库后的完整字典（含 id）。

    before / after 是整条账单的字典（改前 / 改后），后台右栏拿来做前后对比；
    写日志失败不应该影响主流程，调用方自行 try/except 即可。
    """
    conn = get_conn()
    try:
        with conn:
            cursor = conn.execute(
                "INSERT INTO ai_correction_log "
                "       (user_id, record_id, source, original_text, before_json, after_json, "
                "        confidence, auto_corrected_msg) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    _uid(),
                    record_id,
                    (source or "bubble").strip()[:20],
                    (original_text or "").strip()[:2000],
                    json.dumps(before, ensure_ascii=False, default=str) if before is not None else None,
                    json.dumps(after, ensure_ascii=False, default=str) if after is not None else None,
                    confidence,
                    (auto_corrected_msg or "").strip()[:500] or None,
                ),
            )
            new_id = cursor.lastrowid
        row = conn.execute(
            "SELECT id, record_id, source, original_text, before_json, after_json, "
            "       confidence, auto_corrected_msg, created_at "
            "FROM ai_correction_log WHERE id = ? AND user_id = ?",
            (new_id, _uid()),
        ).fetchone()
        return _row_to_correction_log(row)
    finally:
        conn.close()


def list_ai_correction_logs(limit=50):
    """列出最近的纠错审计日志，新的在前；limit 夹在 1~200 之间。"""
    try:
        limit = int(limit)
    except (TypeError, ValueError):
        limit = 50
    limit = max(1, min(200, limit))

    conn = get_conn()
    try:
        rows = conn.execute(
            "SELECT id, record_id, source, original_text, before_json, after_json, "
            "       confidence, auto_corrected_msg, created_at "
            "FROM ai_correction_log WHERE user_id = ? ORDER BY id DESC LIMIT ?",
            (_uid(), limit),
        ).fetchall()
        return [_row_to_correction_log(row) for row in rows]
    finally:
        conn.close()


def delete_ai_memory(memory_id):
    """删一条纠错记忆，返回是否真的删到了。"""
    conn = get_conn()
    try:
        with conn:
            cursor = conn.execute(
                "DELETE FROM ai_memory WHERE id = ? AND user_id = ?",
                (memory_id, _uid()),
            )
            return cursor.rowcount > 0
    finally:
        conn.close()


# ---------------- 10 分钟防重检测（v0.11.4） ----------------

# 商户/备注相似度用最长公共子串衡量：不引入分词依赖，两个字的公共片段就够像
DUPLICATE_MINUTES = 10
DUPLICATE_MIN_COMMON = 2


def _longest_common_substring(left, right):
    """两个字符串的最长公共子串长度（经典 DP，只保留上一行，空间 O(n)）。"""
    if not left or not right:
        return 0
    best = 0
    previous_row = [0] * (len(right) + 1)
    for char in left:
        current_row = [0]
        for index, other in enumerate(right, start=1):
            if char == other:
                value = previous_row[index - 1] + 1
                current_row.append(value)
                if value > best:
                    best = value
            else:
                current_row.append(0)
        previous_row = current_row
    return best


def _texts_similar(left, right):
    """备注/商户名是否相似：去空白后互相包含，或公共子串达到 2 个字。"""
    a = re.sub(r"\s+", "", (left or "").lower())
    b = re.sub(r"\s+", "", (right or "").lower())
    if not a or not b:
        return False
    if a in b or b in a:
        return True
    return _longest_common_substring(a, b) >= DUPLICATE_MIN_COMMON


def find_recent_duplicate(
    amount,
    account="",
    note="",
    minutes=DUPLICATE_MINUTES,
    exclude_id=None,
):
    """保存前查最近 minutes 分钟内金额相同、商户/账户相似的账目。

    命中返回整条账目 dict，否则 None。只比较入库时间 created_at：
    老数据 created_at 是空串（升级前没有这个字段），一律不参与防重，
    宁可漏判，也不要把几年前的旧账翻出来弹窗。
    """
    try:
        amount_value = round(float(amount), 2)
    except (TypeError, ValueError):
        return None
    try:
        minutes = max(1, int(minutes))
    except (TypeError, ValueError):
        minutes = DUPLICATE_MINUTES

    sql = (
        _RECORD_SELECT
        + " WHERE r.deleted_at IS NULL"
        + "   AND r.user_id = ?"
        + "   AND ABS(r.amount - ?) < 0.005"
        + "   AND r.created_at <> ''"
        + "   AND r.created_at >= datetime('now','localtime', ?)"
    )
    params = [_uid(), amount_value, "-%d minutes" % minutes]
    if exclude_id:
        sql += " AND r.id <> ?"
        params.append(exclude_id)
    sql += " ORDER BY r.id DESC LIMIT 20"

    conn = get_conn()
    try:
        rows = [dict(row) for row in conn.execute(sql, params).fetchall()]
    finally:
        conn.close()

    account = (account or "").strip()
    note = (note or "").strip()
    for record in rows:
        record_note = (record.get("note") or "").strip()
        same_account = bool(account) and account == (record.get("account") or "")
        if _texts_similar(note, record_note):
            return record
        # 两边都没写商户名时，只能靠「同账户 + 同金额 + 10 分钟内」兜底
        if same_account and (not note or not record_note):
            return record
    return None


# ---------------- 站点访问密码与验证会话（v0.11.1） ----------------

# 访问密码存在 admin_config.value 里，多个密码用逗号拼接。
# v0.11.2 起改为可回显格式「p1$Base64(明文)」：后台「查看密码」需要现场二次验证后显示明文；
# 兼容 v0.11.1 的旧格式「随机盐$SHA256」，旧格式仍可校验但无法回显，提示删除后重设。
ACCESS_PASSWORD_KEY = "access_password"
ACCESS_TIMEOUT_KEY = "verify_timeout"
PASSWORD_STORE_PREFIX = "p1$"
DEFAULT_VERIFY_TIMEOUT_MINUTES = 60
MIN_VERIFY_TIMEOUT_MINUTES = 10
MAX_VERIFY_TIMEOUT_MINUTES = 1440
PASSWORD_MIN_LENGTH = 4
PASSWORD_MAX_LENGTH = 64


def _hash_password(raw_password, salt=None):
    """返回「盐$哈希」；校验时把同一盐和用户输入再算一遍比对。"""
    import hashlib
    import secrets

    salt = salt or secrets.token_hex(8)
    digest = hashlib.sha256((salt + ":" + raw_password).encode("utf-8")).hexdigest()
    return salt + "$" + digest


def _encode_password(raw_password):
    """v0.11.2 起的新存储格式：p1$ + urlsafe Base64，可解码用于「查看密码」。"""
    import base64

    token = base64.urlsafe_b64encode(str(raw_password).encode("utf-8")).decode("ascii")
    return PASSWORD_STORE_PREFIX + token


def _decode_password(stored):
    """把 p1$ 存储还原成明文；v0.11.1 的盐$哈希返回 None（不可逆）。"""
    import base64

    if not stored or not stored.startswith(PASSWORD_STORE_PREFIX):
        return None
    token = stored[len(PASSWORD_STORE_PREFIX):]
    try:
        raw = base64.urlsafe_b64decode(token.encode("ascii"))
    except (ValueError, TypeError, UnicodeError):
        return None
    return raw.decode("utf-8", "replace")


def _password_matches(raw_password, stored):
    if not stored:
        return False
    plain = _decode_password(stored)
    if plain is not None:
        import hmac

        return hmac.compare_digest(plain, raw_password)
    if "$" not in stored:
        return False
    salt, _, _digest = stored.partition("$")
    return _hash_password(raw_password, salt) == stored


def _config_get(conn, key, default=""):
    row = conn.execute(
        "SELECT value FROM admin_config WHERE key = ?", (key,)
    ).fetchone()
    return row["value"] if row is not None else default


def _config_set(conn, key, value):
    conn.execute(
        "INSERT INTO admin_config (key, value) VALUES (?, ?) "
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        (key, str(value)),
    )


def get_access_config():
    """前端启动时问一次：有没有设密码、多长的验证超时。"""
    conn = get_conn()
    try:
        hashes = [
            item for item in _config_get(conn, ACCESS_PASSWORD_KEY, "").split(",") if item
        ]
        raw_timeout = _config_get(conn, ACCESS_TIMEOUT_KEY, "")
        try:
            timeout = int(raw_timeout) if raw_timeout else DEFAULT_VERIFY_TIMEOUT_MINUTES
        except (TypeError, ValueError):
            timeout = DEFAULT_VERIFY_TIMEOUT_MINUTES
        timeout = max(MIN_VERIFY_TIMEOUT_MINUTES, min(MAX_VERIFY_TIMEOUT_MINUTES, timeout))
        return {
            "protected": bool(hashes),
            "password_count": len(hashes),
            "timeout_minutes": timeout,
        }
    finally:
        conn.close()


def verify_access_password(raw_password):
    """比对任意一个已设密码；没设密码时视为通过（不强制拦截）。"""
    raw_password = str(raw_password or "")
    conn = get_conn()
    try:
        if not _config_get(conn, ACCESS_PASSWORD_KEY, ""):
            return True
        hashes = [
            item for item in _config_get(conn, ACCESS_PASSWORD_KEY, "").split(",") if item
        ]
        return any(_password_matches(raw_password, stored) for stored in hashes)
    finally:
        conn.close()


def list_access_passwords():
    """后台密码列表：只回掩码与序号，绝不回明文或哈希。"""
    conn = get_conn()
    try:
        hashes = [
            item for item in _config_get(conn, ACCESS_PASSWORD_KEY, "").split(",") if item
        ]
        return [{"index": index, "label": "密码 %d" % (index + 1)} for index in range(len(hashes))]
    finally:
        conn.close()


def reveal_access_password(index, raw_password):
    """查看指定序号的明文密码：必须现场输入任意一个当前密码二次验证。

    不复用 5 分钟免密会话（由调用方保证），这里只认请求体里的明文密码；
    v0.11.1 的旧哈希无法还原，返回提示让用户删掉重设。
    返回 (是否成功, 错误信息, 明文)。
    """
    try:
        index = int(index)
    except (TypeError, ValueError):
        return False, "密码序号不合法", ""
    raw_password = str(raw_password or "")

    conn = get_conn()
    try:
        stored_list = [
            item for item in _config_get(conn, ACCESS_PASSWORD_KEY, "").split(",") if item
        ]
        if not stored_list:
            return False, "还没有设置密码", ""
        if not any(_password_matches(raw_password, stored) for stored in stored_list):
            return False, "当前密码不正确", ""
        if index < 0 or index >= len(stored_list):
            return False, "密码不存在", ""
        plain = _decode_password(stored_list[index])
        if plain is None:
            return False, "这个密码是旧版哈希存储，无法回显；请删除后重新添加", ""
        return True, None, plain
    finally:
        conn.close()


def add_access_password(raw_password):
    """新增一个访问密码，返回 (是否成功, 错误信息, 密码数量)。"""
    raw_password = str(raw_password or "")
    if len(raw_password) < PASSWORD_MIN_LENGTH:
        return False, "密码至少 %d 位" % PASSWORD_MIN_LENGTH, 0
    if len(raw_password) > PASSWORD_MAX_LENGTH:
        return False, "密码最多 %d 位" % PASSWORD_MAX_LENGTH, 0

    conn = get_conn()
    try:
        hashes = [
            item for item in _config_get(conn, ACCESS_PASSWORD_KEY, "").split(",") if item
        ]
        if any(_password_matches(raw_password, stored) for stored in hashes):
            return False, "这个密码已经存在了", len(hashes)
        hashes.append(_encode_password(raw_password))
        with conn:
            _config_set(conn, ACCESS_PASSWORD_KEY, ",".join(hashes))
        return True, None, len(hashes)
    finally:
        conn.close()


def remove_access_password(index):
    """按序号删一个密码，返回 (是否成功, 错误信息, 剩余数量)。"""
    try:
        index = int(index)
    except (TypeError, ValueError):
        return False, "密码序号不合法", 0

    conn = get_conn()
    try:
        hashes = [
            item for item in _config_get(conn, ACCESS_PASSWORD_KEY, "").split(",") if item
        ]
        if index < 0 or index >= len(hashes):
            return False, "密码不存在", len(hashes)
        hashes.pop(index)
        with conn:
            _config_set(conn, ACCESS_PASSWORD_KEY, ",".join(hashes))
            # 删到没有密码时清掉全部会话，站点立刻回到免密状态
            if not hashes:
                conn.execute("DELETE FROM access_sessions")
        return True, None, len(hashes)
    finally:
        conn.close()


def set_access_timeout(minutes):
    """改验证超时（10 分钟 ~ 1 天），返回 (是否成功, 错误信息, 分钟数)。"""
    try:
        minutes = int(minutes)
    except (TypeError, ValueError):
        return False, "超时时间必须是整数分钟", 0
    if minutes < MIN_VERIFY_TIMEOUT_MINUTES or minutes > MAX_VERIFY_TIMEOUT_MINUTES:
        return False, "超时时间要在 %d ~ %d 分钟之间" % (
            MIN_VERIFY_TIMEOUT_MINUTES,
            MAX_VERIFY_TIMEOUT_MINUTES,
        ), 0

    conn = get_conn()
    try:
        with conn:
            _config_set(conn, ACCESS_TIMEOUT_KEY, minutes)
        return True, None, minutes
    finally:
        conn.close()


def create_access_session():
    """验证成功后发 token，返回 token 字符串。"""
    import secrets

    token = secrets.token_urlsafe(24)
    now = datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    conn = get_conn()
    try:
        with conn:
            # 顺手清掉一天前的会话，避免表无限长
            conn.execute(
                "DELETE FROM access_sessions WHERE created_at < ?",
                ((datetime.datetime.now() - datetime.timedelta(days=1)).strftime(
                    "%Y-%m-%d %H:%M:%S"
                ),),
            )
            conn.execute(
                "INSERT INTO access_sessions (token, created_at) VALUES (?, ?)",
                (token, now),
            )
        return token
    finally:
        conn.close()


def get_access_session_age(token):
    """返回 token 已存在的秒数；token 不存在返回 None。"""
    token = str(token or "").strip()
    if not token:
        return None
    conn = get_conn()
    try:
        row = conn.execute(
            "SELECT created_at FROM access_sessions WHERE token = ?", (token,)
        ).fetchone()
        if row is None:
            return None
        try:
            created = datetime.datetime.strptime(row["created_at"], "%Y-%m-%d %H:%M:%S")
        except ValueError:
            return None
        return max(0, int((datetime.datetime.now() - created).total_seconds()))
    finally:
        conn.close()


def check_access_session(token, timeout_minutes=None):
    """token 是否仍在验证有效期内。"""
    if timeout_minutes is None:
        timeout_minutes = get_access_config()["timeout_minutes"]
    age = get_access_session_age(token)
    if age is None:
        return False
    return age < timeout_minutes * 60


def revoke_access_session(token):
    token = str(token or "").strip()
    if not token:
        return
    conn = get_conn()
    try:
        with conn:
            conn.execute("DELETE FROM access_sessions WHERE token = ?", (token,))
    finally:
        conn.close()


# ---------------- 提示文案库（v0.14.0，后台 Tips 管理） ----------------

# toast() 的状态类型白名单：success / error / info / warn。
# 前三种是需求定的；warn 是 v0.11.4 起就存在的黄色提醒，允许后台补文案，前端有内置兜底。
TIP_TYPES = ("success", "error", "info", "warn")
DEFAULT_TIP_TYPE = "success"
MAX_TIP_LENGTH = 80

# 首次建表时的默认颜文字文案（严禁 Emoji，全部用 Kaomoji）。
# 与 static/script.js 里的 TOAST_COPY 保底池保持同一套话术，接口挂了也不会变味。
# 每条：(type, content, location)。location 是「场景位置」短标签（≤20 字），
# 后台提示文案管理用来分场景定位文案；文案本身沿用原来的 6 条原文，一字不改。
DEFAULT_SYSTEM_TIPS = (
    ("success", r"0v0 记账成功，又存下了一笔！", "记账成功"),
    ("success", r"(≧∇≦)ﾉ 保存成功啦！", "保存"),
    ("success", r"(๑•̀ㅂ•́)و✧ 数据已安全同步至云端！", "云同步"),
    ("error", r">_< 网络开小差了，请稍后再试", "网络"),
    ("error", r"(´･ω･\) 操作失败了，检查一下网络吧", "网络"),
    ("info", r"(・ω・)ノ 正在为您拉取最新数据...", "通用"),
)


# 场景位置标签上限：后台输入框 maxlength 也是 20，服务端再兜一层
MAX_TIP_LOCATION_LENGTH = 20


def _row_to_tip(row):
    return {
        "id": row["id"],
        "type": row["type"],
        "content": row["content"],
        "location": row["location"] or "",
        "is_active": int(row["is_active"] or 0),
        "created_at": row["created_at"] or "",
    }


def _seed_system_tips(conn):
    """提示文案表为空时灌入默认颜文字文案。只在空表时灌，管理员删光也不会复活。"""
    count = conn.execute("SELECT COUNT(*) AS n FROM system_tips").fetchone()["n"]
    if count:
        return
    now = datetime.datetime.now().strftime("%Y-%m-%d %H:%M")
    for tip_type, content, location in DEFAULT_SYSTEM_TIPS:
        conn.execute(
            "INSERT INTO system_tips (type, content, location, is_active, created_at) "
            "VALUES (?, ?, ?, 1, ?)",
            (tip_type, content, location, now),
        )


def _backfill_tip_locations(conn):
    """v0.14.0：给「先于 location 列存在」的 6 条默认文案补场景位置。

    老库升级时 location 列是 ALTER 出来的、已有行全是空串，后台表格会显示一片「—」。
    这里只按默认文案原文精确匹配、且只在 location 为空时回填：
    - 管理员改过的文案不会被动到；
    - 管理员删掉的文案也不会复活（本函数不插行）；
    - 重复执行幂等（已有 location 的行不再 matches 空条件）。
    """
    updated = 0
    for _tip_type, content, location in DEFAULT_SYSTEM_TIPS:
        cursor = conn.execute(
            "UPDATE system_tips SET location = ? "
            " WHERE content = ? AND (location IS NULL OR TRIM(location) = '')",
            (location, content),
        )
        updated += cursor.rowcount or 0
    if updated:
        print("[v0.14.0] 提示文案场景位置回填：%d 条" % updated)
    return updated


def list_system_tips(active_only=False):
    """提示文案列表（后台管理看全量，前端只看启用中的）。按类型 + id 排序，顺序稳定。"""
    sql = "SELECT id, type, content, location, is_active, created_at FROM system_tips"
    if active_only:
        sql += " WHERE is_active = 1"
    sql += " ORDER BY type, id"
    conn = get_conn()
    try:
        return [_row_to_tip(row) for row in conn.execute(sql).fetchall()]
    finally:
        conn.close()


def active_tips_by_type():
    """前端 toast() 用的结构：{"success": [...], "error": [...], "info": [...], "warn": [...]}。

    只返回 is_active=1 的文案；某个类型一条都没有时给空列表，前端自动回退内置保底池。
    """
    grouped = {tip_type: [] for tip_type in TIP_TYPES}
    for tip in list_system_tips(active_only=True):
        grouped.setdefault(tip["type"], []).append(tip["content"])
    return grouped


def _normalize_tip_input(tip_type, content, is_active, location=""):
    tip_type = str(tip_type or DEFAULT_TIP_TYPE).strip()
    if tip_type not in TIP_TYPES:
        raise RecordError("提示类型只能是 success / error / info / warn")
    content = str(content or "").strip()
    if not content:
        raise RecordError("提示文案不能为空")
    if len(content) > MAX_TIP_LENGTH:
        raise RecordError("提示文案最多 %d 个字" % MAX_TIP_LENGTH)
    # 场景位置是可选短标签：去空白后截断到 20 字，不填就是空串（后台显示为空）
    location = str(location or "").strip()[:MAX_TIP_LOCATION_LENGTH]
    try:
        active = 1 if int(is_active) else 0
    except (TypeError, ValueError):
        active = 1
    return tip_type, content, active, location


def create_system_tip(tip_type="success", content="", is_active=1, location=""):
    """新增一条提示文案，返回入库后的字典。类型 / 空文案 / 长度都在这里校验。"""
    tip_type, content, active, location = _normalize_tip_input(
        tip_type, content, is_active, location
    )
    now = datetime.datetime.now().strftime("%Y-%m-%d %H:%M")
    conn = get_conn()
    try:
        with conn:
            cursor = conn.execute(
                "INSERT INTO system_tips (type, content, location, is_active, created_at) "
                "VALUES (?, ?, ?, ?, ?)",
                (tip_type, content, location, active, now),
            )
            new_id = cursor.lastrowid
        row = conn.execute(
            "SELECT id, type, content, location, is_active, created_at "
            "FROM system_tips WHERE id = ?",
            (new_id,),
        ).fetchone()
        return _row_to_tip(row)
    finally:
        conn.close()


def update_system_tip(tip_id, tip_type=None, content=None, is_active=None, location=None):
    """按 id 局部更新提示文案；字段传 None 表示不改。找不到返回 None。"""
    conn = get_conn()
    try:
        row = conn.execute(
            "SELECT id, type, content, location, is_active FROM system_tips WHERE id = ?",
            (tip_id,),
        ).fetchone()
        if row is None:
            return None
        next_type = row["type"] if tip_type is None else tip_type
        next_content = row["content"] if content is None else content
        next_active = row["is_active"] if is_active is None else is_active
        next_location = row["location"] if location is None else location
        next_type, next_content, next_active, next_location = _normalize_tip_input(
            next_type, next_content, next_active, next_location
        )
        with conn:
            conn.execute(
                "UPDATE system_tips SET type = ?, content = ?, location = ?, "
                "is_active = ? WHERE id = ?",
                (next_type, next_content, next_location, next_active, tip_id),
            )
        updated = conn.execute(
            "SELECT id, type, content, location, is_active, created_at "
            "FROM system_tips WHERE id = ?",
            (tip_id,),
        ).fetchone()
        return _row_to_tip(updated)
    finally:
        conn.close()


def delete_system_tip(tip_id):
    """按 id 删除提示文案，返回是否真的删掉了一条。"""
    conn = get_conn()
    try:
        with conn:
            cursor = conn.execute("DELETE FROM system_tips WHERE id = ?", (tip_id,))
        return cursor.rowcount > 0
    finally:
        conn.close()


# ---------------- 帮助内容配置 + 用户反馈（v0.14.0） ----------------

# app_settings 里的四个帮助内容键；后台「帮助与反馈内容配置」直接编辑这四段文本
HELP_FAQ_KEY = "help_faq"
HELP_SHORTCUTS_KEY = "help_shortcuts"
HELP_CONTACT_KEY = "help_contact"
HELP_PLACEHOLDER_KEY = "help_feedback_placeholder"
MAX_HELP_TEXT_LENGTH = 8000

# 默认帮助内容（只在该 key 还不存在时灌入，管理员改过就永久保留自己的版本）。
# 多行文本行格式：FAQ「问题|答案」、快捷键「按键|说明」、联系方式「名称|值」。
_DEFAULT_HELP_FAQ = "\n".join(
    (
        "如何快速记一笔？|按一下键盘 N，或点右下角钢笔悬浮球，填写金额与分类后回车即可保存。",
        "账单记错了怎么改？|在账单列表里右键该条账单，选择「编辑」，改完保存即可。",
        "数据会丢吗？|账本已安全同步云端；也可以在「我的 → 导入/导出账单」里随时导出 CSV/XLSX 备份。",
        "支持哪些导入格式？|支持微信、支付宝导出的 CSV / XLSX 账单，导入前会先预览、重复项默认不勾选。",
    )
)
_DEFAULT_HELP_SHORTCUTS = "\n".join(
    (
        "N|新建账单",
        "Ctrl+K|搜索账单",
        "Ctrl+S|保存当前弹窗（如记账）",
        "Esc|关闭当前弹窗",
    )
)
_DEFAULT_HELP_CONTACT = "\n".join(
    (
        "客服邮箱|support@zhihuizhang.example.com",
        "客服 QQ|800100000",
        "工作时间|工作日 9:00 - 18:00",
    )
)
_DEFAULT_HELP_PLACEHOLDER = "抱歉，工程师是小呆呆，有什么问题和诉求请在这里留言！(・ω・)ノ"

HELP_SETTING_DEFAULTS = (
    (HELP_FAQ_KEY, _DEFAULT_HELP_FAQ),
    (HELP_SHORTCUTS_KEY, _DEFAULT_HELP_SHORTCUTS),
    (HELP_CONTACT_KEY, _DEFAULT_HELP_CONTACT),
    (HELP_PLACEHOLDER_KEY, _DEFAULT_HELP_PLACEHOLDER),
)


def _seed_help_settings(conn):
    """帮助内容只在缺 key 时灌默认值；管理员改过的内容不会被默认值覆盖。"""
    for key, value in HELP_SETTING_DEFAULTS:
        conn.execute(
            "INSERT OR IGNORE INTO app_settings (key, value) VALUES (?, ?)", (key, value)
        )


def get_app_setting(key, default=""):
    """读 app_settings 里的单个配置；没有这个 key 时返回 default。"""
    conn = get_conn()
    try:
        row = conn.execute(
            "SELECT value FROM app_settings WHERE key = ?", (str(key),)
        ).fetchone()
    finally:
        conn.close()
    if row is None:
        return default
    value = row["value"]
    return default if value is None else value


def set_app_setting(key, value):
    """写单个配置（有则覆盖、无则新增），返回写入后的字符串值。"""
    key = str(key or "").strip()
    if not key:
        raise RecordError("配置键不能为空")
    value = "" if value is None else str(value)
    conn = get_conn()
    try:
        with conn:
            conn.execute(
                "INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)",
                (key, value),
            )
            # 同步钩子：个性化设置 → sync_meta。主题由 set_user_theme 以 theme
            # 实体单独同步，这里跳过 user_theme:* 避免 setting / theme 重复。
            if not key.startswith("user_theme:"):
                uid = _uid()
                _sync_write_meta(
                    conn,
                    "setting",
                    _sync_entity_key(uid, key),
                    key,
                    "upsert",
                    {"user_id": uid, "key": key, "value": value},
                    user_id=uid,
                )
    finally:
        conn.close()
    return value


def get_help_raw():
    """后台编辑用的帮助内容原文：FAQ / 快捷键 / 联系方式 / 反馈占位文案。"""
    return {
        "faq": get_app_setting(HELP_FAQ_KEY, _DEFAULT_HELP_FAQ),
        "shortcuts": get_app_setting(HELP_SHORTCUTS_KEY, _DEFAULT_HELP_SHORTCUTS),
        "contact": get_app_setting(HELP_CONTACT_KEY, _DEFAULT_HELP_CONTACT),
        "feedback_placeholder": get_app_setting(
            HELP_PLACEHOLDER_KEY, _DEFAULT_HELP_PLACEHOLDER
        ),
    }


def _parse_help_rows(raw):
    """把「A|B」多行文本解析成 [(A, B)]：空行忽略，| 只切第一次。"""
    rows = []
    for line in str(raw or "").splitlines():
        line = line.strip()
        if not line:
            continue
        left, _, right = line.partition("|")
        rows.append((left.strip(), right.strip()))
    return rows


def get_help_content():
    """设置弹窗「帮助与反馈」用的结构化内容，前端直接按字段渲染。"""
    raw = get_help_raw()
    return {
        "faq": [
            {"q": question, "a": answer}
            for question, answer in _parse_help_rows(raw["faq"])
        ],
        "shortcuts": [
            {"keys": keys, "desc": desc}
            for keys, desc in _parse_help_rows(raw["shortcuts"])
        ],
        "contact": [
            {"label": label, "value": value}
            for label, value in _parse_help_rows(raw["contact"])
        ],
        "feedback_placeholder": raw["feedback_placeholder"],
    }


def update_help_content(
    faq=None, shortcuts=None, contact=None, feedback_placeholder=None
):
    """后台保存帮助内容：只更新传入项（None=不改），每项上限 8000 字，返回最新原文。"""
    updates = (
        (HELP_FAQ_KEY, faq),
        (HELP_SHORTCUTS_KEY, shortcuts),
        (HELP_CONTACT_KEY, contact),
        (HELP_PLACEHOLDER_KEY, feedback_placeholder),
    )
    conn = get_conn()
    try:
        with conn:
            for key, value in updates:
                if value is None:
                    continue
                if not isinstance(value, str):
                    raise RecordError("帮助内容必须是文本")
                value = value.strip()
                if len(value) > MAX_HELP_TEXT_LENGTH:
                    raise RecordError("帮助内容最多 %d 个字" % MAX_HELP_TEXT_LENGTH)
                conn.execute(
                    "INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)",
                    (key, value),
                )
    finally:
        conn.close()
    return get_help_raw()


# ---------------- v0.15.4：主题跨设备同步 + 历史登录设备（复用 app_settings，零 DDL） ----------------
#
# 存储方案是既定契约：只用现有的 app_settings(key TEXT PRIMARY KEY, value TEXT)，
# 不建表、不加列、不动 records / notifications，也不碰 Base.metadata。
#   user_theme:<uid>                 → {"skin": "amber", "mode": "light"}
#   login_device:<uid>:<指纹 16 位>   → {"device": "...", "browser": "...", "city": "...", "last_at": "..."}
# 指纹 = sha1(device|browser|city)[:16]：同一台设备的 key 恒定，重复登录只刷新 last_at。

THEME_SKINS = ("classic", "amber", "mint", "violet", "midnight")
THEME_MODES = ("light", "dark")
DEFAULT_THEME = {"skin": "classic", "mode": "light"}
MAX_LOGIN_DEVICES = 10


def _theme_key(uid):
    return "user_theme:%d" % int(uid)


def _login_device_prefix(uid):
    return "login_device:%d:" % int(uid)


def login_device_fingerprint(device, browser, city):
    """sha1("设备|浏览器|城市") 前 16 位。"""
    raw = "%s|%s|%s" % (device or "", browser or "", city or "")
    return hashlib.sha1(raw.encode("utf-8")).hexdigest()[:16]


def _load_setting_json(key, default=None):
    """读 app_settings 里的 JSON；缺失 / 脏数据一律回落 default（绝不抛错）。"""
    try:
        raw = get_app_setting(key, "")
    except Exception:
        return default
    if not raw:
        return default
    try:
        data = json.loads(raw)
    except (TypeError, ValueError):
        return default
    return data if isinstance(data, dict) else default


def get_user_theme(uid):
    """读跨设备主题；值缺失 / 非枚举值回落到 classic + light。"""
    data = _load_setting_json(_theme_key(uid), {}) or {}
    skin = data.get("skin")
    mode = data.get("mode")
    return {
        "skin": skin if skin in THEME_SKINS else DEFAULT_THEME["skin"],
        "mode": mode if mode in THEME_MODES else DEFAULT_THEME["mode"],
    }


def set_user_theme(uid, skin, mode):
    """写主题（枚举校验）；非法值抛 RecordError，由路由转 400。"""
    if not isinstance(skin, str) or skin not in THEME_SKINS:
        raise RecordError("skin 只能是 %s" % " / ".join(THEME_SKINS))
    if not isinstance(mode, str) or mode not in THEME_MODES:
        raise RecordError("mode 只能是 %s" % " / ".join(THEME_MODES))
    set_app_setting(
        _theme_key(uid),
        json.dumps({"skin": skin, "mode": mode}, ensure_ascii=False),
    )
    # 同步钩子：主题单独作为 theme 实体同步（与 setting 分开）
    conn = get_conn()
    try:
        with conn:
            _sync_write_meta(
                conn,
                "theme",
                _sync_entity_key(uid, "theme"),
                str(uid),
                "upsert",
                {
                    "user_id": int(uid),
                    "key": _theme_key(uid),
                    "skin": skin,
                    "mode": mode,
                },
                user_id=uid,
            )
    finally:
        conn.close()
    return {"skin": skin, "mode": mode}


def _login_device_rows(uid):
    """读出某用户全部设备记录（含内部 key），按 last_at 倒序。"""
    prefix = _login_device_prefix(uid)
    conn = get_conn()
    try:
        rows = conn.execute(
            "SELECT key, value FROM app_settings WHERE key LIKE ?", (prefix + "%",)
        ).fetchall()
    finally:
        conn.close()

    devices = []
    for row in rows:
        key = row["key"]
        if not str(key)[len(prefix):]:
            continue
        data = _load_setting_json(key, None)
        if data is None:
            continue
        devices.append(
            {
                "key": key,
                "device": str(data.get("device") or "未知设备"),
                "browser": str(data.get("browser") or "未知浏览器"),
                "city": str(data.get("city") or "未知地区"),
                "last_at": str(data.get("last_at") or ""),
            }
        )
    devices.sort(key=lambda item: item["last_at"], reverse=True)
    return devices


def _prune_login_devices(uid, keep=MAX_LOGIN_DEVICES):
    """只留最近 keep 条：避免「每次换城市就多一条」把 app_settings 撑大。"""
    rows = _login_device_rows(uid)
    stale = rows[keep:]
    if not stale:
        return
    conn = get_conn()
    try:
        with conn:
            for row in stale:
                conn.execute("DELETE FROM app_settings WHERE key = ?", (row["key"],))
    finally:
        conn.close()


def record_login_device(uid, device, browser, city):
    """登录成功时记设备：同一指纹只刷新 last_at，不新增记录。"""
    key = _login_device_prefix(uid) + login_device_fingerprint(device, browser, city)
    previous = _load_setting_json(key, {}) or {}
    payload = {
        # 同设备重复登录保留首次识别结果，只把最后登录时间往后推
        "device": previous.get("device") or device,
        "browser": previous.get("browser") or browser,
        "city": previous.get("city") or city,
        "last_at": _feedback_now(),
    }
    set_app_setting(key, json.dumps(payload, ensure_ascii=False))
    _prune_login_devices(uid)
    return payload


def is_valid_login_device_id(device_id):
    """设备 id 只接受 sha1 前缀那样的 16 位十六进制；先校验再拼 key，绝不拼进 SQL。"""
    return isinstance(device_id, str) and bool(
        re.fullmatch(r"[0-9a-fA-F]{16}", device_id)
    )


def delete_login_device(uid, device_id):
    """只删当前 uid 名下的设备：key 由「当前登录 uid + 已校验的 id」拼出，返回是否删到。"""
    if not is_valid_login_device_id(device_id):
        return False
    key = _login_device_prefix(uid) + device_id.lower()
    conn = get_conn()
    try:
        with conn:
            cursor = conn.execute("DELETE FROM app_settings WHERE key = ?", (key,))
        return cursor.rowcount > 0
    finally:
        conn.close()


def list_login_devices(uid, limit=MAX_LOGIN_DEVICES):
    """对外回 id（key 里的指纹段）+ device / browser / city / last_at；绝不带 IP、UA、token。"""
    rows = _login_device_rows(uid)
    prefix = _login_device_prefix(uid)
    try:
        keep = max(1, int(limit))
    except (TypeError, ValueError):
        keep = MAX_LOGIN_DEVICES
    return [
        {
            "id": str(row["key"])[len(prefix):],
            "device": row["device"],
            "browser": row["browser"],
            "city": row["city"],
            "last_at": row["last_at"],
        }
        for row in rows[:keep]
    ]


# 用户反馈：问题描述上限、联系方式类型白名单、10 秒防刷
MAX_FEEDBACK_LENGTH = 2000
MAX_FEEDBACK_CONTACT_LENGTH = 100
FEEDBACK_CONTACT_TYPES = ("", "qq", "wechat", "phone")
FEEDBACK_COOLDOWN_SECONDS = 10


def _feedback_now():
    """反馈时间统一用「YYYY-MM-DD HH:MM:SS」：列表可读，10 秒防刷也算得准。"""
    return datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def _row_int(row, key, default=0):
    """从 Row 里安全取整数：列不存在 / NULL / 脏值都回落默认值，绝不 KeyError。"""
    try:
        if key not in row.keys():
            return default
        value = row[key]
        return default if value is None else int(value)
    except (TypeError, ValueError, KeyError, IndexError, AttributeError):
        return default


def _row_to_user_feedback(row):
    return {
        "id": row["id"],
        "user_id": row["user_id"],
        # 后台卡片用 uid 展示，等价于 user_id，语义跟用户管理保持一致
        "uid": row["user_id"],
        "email": row["email"] or "",
        "nickname": row["nickname"] or "",
        "issue_description": row["issue_description"] or "",
        "occur_date": row["occur_date"] or "",
        "image_path": row["image_path"] or "",
        "contact_type": row["contact_type"] or "",
        "contact_info": row["contact_info"] or "",
        "created_at": row["created_at"] or "",
        # v0.14.1 工单：老 SELECT 没带这两列时按默认值兜底，绝不 KeyError
        "status": (
            (row["status"] if "status" in row.keys() else "pending") or "pending"
        ),
        "admin_reply": (
            (row["admin_reply"] if "admin_reply" in row.keys() else "") or ""
        ),
        # v0.14.2 工单三态；老库 / 老 SELECT 没带这些列时按默认值兜底
        "read_status": _row_int(row, "read_status", 0),
        "process_status": _row_int(row, "process_status", 0),
        "cc_email": _row_int(row, "cc_email", 0),
    }


def create_user_feedback(
    issue_description,
    occur_date="",
    image_path="",
    contact_type="",
    contact_info="",
    email="",
    nickname="",
    cc_email=0,
):
    """新增一条用户反馈，返回入库后的字典。

    v0.14.2：cc_email 为抄送开关（0 关闭 / 1 开启），非法值一律回落 0。
    user_id 一律取当前登录用户上下文（app.py 的 JWT 守卫已注入）；
    issue 必填且 ≤2000 字；occur_date 可空，非空要求 YYYY-MM-DD；
    contact_type 只允许 ""/qq/wechat/phone；联系方式 ≤100 字。
    服务端兜底 10 秒防刷：同一用户最近一条反馈距今不足 10 秒直接抛 RecordError。
    """
    user_id = current_user_id()
    issue = str(issue_description or "").strip()
    if not issue:
        raise RecordError("反馈内容不能为空")
    if len(issue) > MAX_FEEDBACK_LENGTH:
        raise RecordError("反馈内容最多 %d 个字" % MAX_FEEDBACK_LENGTH)

    occur_date = str(occur_date or "").strip()
    if occur_date:
        try:
            datetime.datetime.strptime(occur_date, "%Y-%m-%d")
        except ValueError:
            raise RecordError("发生日期格式应为 YYYY-MM-DD")

    contact_type = str(contact_type or "").strip().lower()
    if contact_type not in FEEDBACK_CONTACT_TYPES:
        raise RecordError("联系方式类型只能是 qq / wechat / phone")

    contact_info = str(contact_info or "").strip()
    if len(contact_info) > MAX_FEEDBACK_CONTACT_LENGTH:
        raise RecordError("联系方式最多 %d 个字" % MAX_FEEDBACK_CONTACT_LENGTH)

    image_path = str(image_path or "").strip()
    email = str(email or "").strip()
    nickname = str(nickname or "").strip()
    try:
        cc_flag = 1 if int(cc_email or 0) == 1 else 0
    except (TypeError, ValueError):
        cc_flag = 0
    # 前端没带邮箱/昵称时按 user_id 回表兜底，保证后台卡片一定能看到联系方式
    if not email or not nickname:
        user = get_user(user_id)
        if user:
            email = email or (user.get("email") or "")
            nickname = nickname or (user.get("nickname") or "")

    now = datetime.datetime.now()
    conn = get_conn()
    try:
        last = conn.execute(
            "SELECT created_at FROM user_feedback WHERE user_id = ? "
            "ORDER BY created_at DESC, id DESC LIMIT 1",
            (user_id,),
        ).fetchone()
        if last is not None and last["created_at"]:
            try:
                last_time = datetime.datetime.strptime(
                    last["created_at"], "%Y-%m-%d %H:%M:%S"
                )
            except ValueError:
                last_time = None
            if (
                last_time is not None
                and (now - last_time).total_seconds() < FEEDBACK_COOLDOWN_SECONDS
            ):
                raise RecordError("发送太频繁，请 10 秒后再试")

        with conn:
            cursor = conn.execute(
                "INSERT INTO user_feedback "
                "(user_id, email, nickname, issue_description, occur_date, image_path, "
                " contact_type, contact_info, created_at, cc_email) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    user_id,
                    email,
                    nickname,
                    issue,
                    occur_date,
                    image_path,
                    contact_type,
                    contact_info,
                    now.strftime("%Y-%m-%d %H:%M:%S"),
                    cc_flag,
                ),
            )
            new_id = cursor.lastrowid
        row = conn.execute(
            "SELECT id, user_id, email, nickname, issue_description, occur_date, "
            "       image_path, contact_type, contact_info, created_at, "
            "       status, admin_reply, read_status, process_status, cc_email "
            "  FROM user_feedback WHERE id = ?",
            (new_id,),
        ).fetchone()
        return _row_to_user_feedback(row)
    finally:
        conn.close()


def list_user_feedback(read_status=None, process_status=None, keyword=None, limit=500):
    """后台「用户反馈」列表：多参数过滤 + 动态 reply_status（v0.14.2）。

    管理员专用（app.py 里 RBAC 守卫），不带 user_id 过滤。
    * read_status / process_status：精确过滤，None 表示不过滤；
    * keyword：模糊搜工单编号 / UID / 邮箱 / 昵称，参数化防注入；
    * reply_status：feedback_replies 里存在 sender_type='admin' 的行即为 1，
      由 SQL 相关子查询动态算出，不落库、不会和主表状态不一致。
    """
    where = []
    params = []
    if read_status is not None:
        where.append("f.read_status = ?")
        params.append(int(read_status))
    if process_status is not None:
        where.append("f.process_status = ?")
        params.append(int(process_status))
    if keyword and str(keyword).strip():
        like = "%" + str(keyword).strip() + "%"
        where.append(
            "(f.id LIKE ? OR f.user_id LIKE ? OR f.email LIKE ? "
            " OR u.email LIKE ? OR f.nickname LIKE ?)"
        )
        params.extend([like, like, like, like, like])

    sql = (
        "SELECT f.id, f.user_id, f.email, f.nickname, f.issue_description, "
        "       f.occur_date, f.image_path, f.contact_type, f.contact_info, "
        "       f.created_at, f.status, f.admin_reply, "
        "       f.read_status, f.process_status, f.cc_email, "
        "       CASE WHEN EXISTS ("
        "           SELECT 1 FROM feedback_replies r "
        "            WHERE r.feedback_id = f.id AND r.sender_type = 'admin'"
        "       ) THEN 1 ELSE 0 END AS reply_status, "
        "       (SELECT COUNT(*) FROM feedback_replies r2 "
        "         WHERE r2.feedback_id = f.id) AS reply_count, "
        "       u.email AS user_email, u.nickname AS user_nickname "
        "  FROM user_feedback f LEFT JOIN users u ON u.id = f.user_id "
    )
    if where:
        sql += " WHERE " + " AND ".join(where)
    sql += " ORDER BY f.created_at DESC, f.id DESC LIMIT ?"
    params.append(int(limit))

    conn = get_conn()
    try:
        rows = conn.execute(sql, tuple(params)).fetchall()
        items = []
        for row in rows:
            item = _row_to_user_feedback(row)
            item["email"] = row["email"] or row["user_email"] or ""
            item["nickname"] = row["nickname"] or row["user_nickname"] or ""
            item["reply_status"] = _row_int(row, "reply_status", 0)
            item["reply_count"] = _row_int(row, "reply_count", 0)
            items.append(item)
        return items
    finally:
        conn.close()


def list_my_feedback(user_id, limit=200):
    """v0.14.1 工单系统：用户查「自己的」反馈与官方回复。

    强制 user_id 过滤，管理员也不能借这个接口看别人的单；SQLAlchemy 未安装时
    sqlalchemy_db.list_my_feedback() 会回落到这个原生实现。
    """
    uid = _resolve_user_id(user_id)
    conn = get_conn()
    try:
        rows = conn.execute(
            "SELECT id, user_id, email, nickname, issue_description, occur_date, "
            "       image_path, contact_type, contact_info, created_at, "
            "       status, admin_reply "
            "  FROM user_feedback WHERE user_id = ? "
            " ORDER BY created_at DESC, id DESC LIMIT ?",
            (uid, int(limit)),
        ).fetchall()
        return [_row_to_user_feedback(row) for row in rows]
    finally:
        conn.close()


def reply_user_feedback(feedback_id, reply, status="replied"):
    """v0.14.1 工单系统：管理员写回复。工单不存在返回 None。

    只 UPDATE 两个工单字段，不碰 issue_description / user_id 等原始内容，
    也不触发任何账单 / 余额逻辑。SQLAlchemy 未安装时作为 ORM 的降级实现。
    """
    conn = get_conn()
    try:
        with conn:
            cursor = conn.execute(
                "UPDATE user_feedback SET admin_reply = ?, status = ? WHERE id = ?",
                (reply, status, int(feedback_id)),
            )
            hit = cursor.rowcount > 0
        if not hit:
            return None
        row = conn.execute(
            "SELECT id, user_id, email, nickname, issue_description, occur_date, "
            "       image_path, contact_type, contact_info, created_at, "
            "       status, admin_reply "
            "  FROM user_feedback WHERE id = ?",
            (int(feedback_id),),
        ).fetchone()
        return _row_to_user_feedback(row) if row else None
    finally:
        conn.close()


# ---------------- v0.14.2 RBAC ----------------

def is_admin(user_id):
    """按 uid 查管理员标记；用户不存在 / 列还没迁移都安全返回 False。"""
    try:
        uid = int(user_id)
    except (TypeError, ValueError):
        return False
    conn = get_conn()
    try:
        row = conn.execute(
            "SELECT is_admin FROM users WHERE id = ?", (uid,)
        ).fetchone()
        return bool(row is not None and _row_int(row, "is_admin", 0) == 1)
    finally:
        conn.close()


def set_admin(user_id, value):
    """设置管理员标记，返回是否命中用户。

    防呆由 app 层负责（禁止移除 uid=1），这里只做最小写操作；
    1 号超管另有 _ensure_v0142_schema() 的启动自愈兜底。
    """
    try:
        uid = int(user_id)
    except (TypeError, ValueError):
        return False
    flag = 1 if int(value) == 1 else 0
    conn = get_conn()
    try:
        with conn:
            cursor = conn.execute(
                "UPDATE users SET is_admin = ? WHERE id = ?", (flag, uid)
            )
            return cursor.rowcount > 0
    finally:
        conn.close()


def list_admins():
    """列出全部管理员（后台核对用），不返回任何密码哈希。"""
    conn = get_conn()
    try:
        rows = conn.execute(
            "SELECT id, email, nickname, avatar, is_admin FROM users "
            " WHERE is_admin = 1 ORDER BY id"
        ).fetchall()
        return [
            {
                "id": row["id"],
                "email": row["email"] or "",
                "nickname": row["nickname"] or "",
                "avatar": row["avatar"] or "",
                "is_admin": _row_int(row, "is_admin", 0),
            }
            for row in rows
        ]
    finally:
        conn.close()


# ---------------- v0.14.2 快捷语录（管理员回复话术库） ----------------

def list_quick_replies():
    """列出全部快捷语录，按 id 升序（后台话术库，与管理员一一对应，无需按 uid 隔离）。"""
    conn = get_conn()
    try:
        rows = conn.execute(
            "SELECT id, content, created_at FROM quick_replies ORDER BY id"
        ).fetchall()
        return [
            {
                "id": row["id"],
                "content": row["content"] or "",
                "created_at": row["created_at"] or "",
            }
            for row in rows
        ]
    finally:
        conn.close()


def add_quick_reply(content):
    """新增一条快捷语录，返回入库字典。content 必填且 ≤500 字。"""
    text = str(content or "").strip()
    if not text:
        raise RecordError("语录内容不能为空")
    if len(text) > 500:
        raise RecordError("语录内容最多 500 个字")
    created_at = _feedback_now()
    conn = get_conn()
    try:
        with conn:
            cursor = conn.execute(
                "INSERT INTO quick_replies (content, created_at) VALUES (?, ?)",
                (text, created_at),
            )
            new_id = cursor.lastrowid
        row = conn.execute(
            "SELECT id, content, created_at FROM quick_replies WHERE id = ?",
            (new_id,),
        ).fetchone()
        return {
            "id": row["id"],
            "content": row["content"] or "",
            "created_at": row["created_at"] or "",
        }
    finally:
        conn.close()


def delete_quick_reply(reply_id):
    """删除一条快捷语录，返回是否命中（用于前端 404 判定）。"""
    try:
        rid = int(reply_id)
    except (TypeError, ValueError):
        return False
    conn = get_conn()
    try:
        with conn:
            cursor = conn.execute(
                "DELETE FROM quick_replies WHERE id = ?", (rid,)
            )
            return cursor.rowcount > 0
    finally:
        conn.close()


# ---------------- v0.14.2 工单对话流 / 状态联动 ----------------

def get_feedback_owner(feedback_id):
    """取工单归属 uid；不存在返回 None（用户追加反馈的越权校验用）。"""
    conn = get_conn()
    try:
        row = conn.execute(
            "SELECT user_id FROM user_feedback WHERE id = ?", (int(feedback_id),)
        ).fetchone()
        return int(row["user_id"]) if row else None
    finally:
        conn.close()


def get_feedback_detail(feedback_id):
    """工单主记录（含三态字段），不存在返回 None。"""
    conn = get_conn()
    try:
        row = conn.execute(
            "SELECT id, user_id, email, nickname, issue_description, occur_date, "
            "       image_path, contact_type, contact_info, created_at, "
            "       status, admin_reply, read_status, process_status, cc_email "
            "  FROM user_feedback WHERE id = ?",
            (int(feedback_id),),
        ).fetchone()
        return _row_to_user_feedback(row) if row else None
    finally:
        conn.close()


def mark_feedback_read(feedback_id):
    """管理员查看 detail 时立刻置已读，返回是否命中。"""
    conn = get_conn()
    try:
        with conn:
            cursor = conn.execute(
                "UPDATE user_feedback SET read_status = 1 WHERE id = ?",
                (int(feedback_id),),
            )
            return cursor.rowcount > 0
    finally:
        conn.close()


def add_feedback_reply(
    feedback_id, sender_type, sender_uid, content, image_url=""
):
    """往对话流写一条回复/补充，返回入库字典。

    sender_type 只允许 user / admin；content 必填且 ≤2000 字。
    """
    if sender_type not in FEEDBACK_SENDER_TYPES:
        raise RecordError("sender_type 只能是 user / admin")
    text = str(content or "").strip()
    if not text:
        raise RecordError("内容不能为空")
    if len(text) > 2000:
        raise RecordError("内容最多 2000 个字")
    image = str(image_url or "").strip()
    if len(image) > 500:
        raise RecordError("图片地址过长")

    created_at = _feedback_now()
    conn = get_conn()
    try:
        with conn:
            cursor = conn.execute(
                "INSERT INTO feedback_replies "
                "(feedback_id, sender_type, sender_uid, content, image_url, created_at) "
                "VALUES (?, ?, ?, ?, ?, ?)",
                (
                    int(feedback_id),
                    sender_type,
                    int(sender_uid or 0),
                    text,
                    image,
                    created_at,
                ),
            )
            new_id = cursor.lastrowid
        row = conn.execute(
            "SELECT id, feedback_id, sender_type, sender_uid, content, "
            "       image_url, created_at FROM feedback_replies WHERE id = ?",
            (new_id,),
        ).fetchone()
        return _row_to_reply(row)
    finally:
        conn.close()


def _row_to_reply(row):
    return {
        "id": row["id"],
        "feedback_id": row["feedback_id"],
        "sender_type": row["sender_type"] or "",
        "sender_uid": _row_int(row, "sender_uid", 0),
        "content": row["content"] or "",
        "image_url": row["image_url"] or "",
        "created_at": row["created_at"] or "",
    }


def list_feedback_replies(feedback_id):
    """按时间正序返回某工单的全部对话（用户补充 + 管理员回复）。"""
    conn = get_conn()
    try:
        rows = conn.execute(
            "SELECT id, feedback_id, sender_type, sender_uid, content, "
            "       image_url, created_at FROM feedback_replies "
            " WHERE feedback_id = ? ORDER BY created_at ASC, id ASC",
            (int(feedback_id),),
        ).fetchall()
        return [_row_to_reply(row) for row in rows]
    finally:
        conn.close()


def reset_feedback_on_supplement(feedback_id):
    """用户追加反馈的强制状态联动（最高优先级）：

    无论当前已读/已解决/已忽略，一律 read_status=0（未读）、
    process_status=0（待处理），让后台重新看到这张单。
    """
    conn = get_conn()
    try:
        with conn:
            cursor = conn.execute(
                "UPDATE user_feedback SET read_status = 0, process_status = 0 "
                " WHERE id = ?",
                (int(feedback_id),),
            )
            return cursor.rowcount > 0
    finally:
        conn.close()


def set_feedback_process_status(feedback_id, value):
    """更新工单处理状态（0 待处理 / 1 已解决 / 2 已忽略），返回是否命中。"""
    if value not in FEEDBACK_PROCESS_STATUSES:
        raise RecordError("处理状态取值非法")
    conn = get_conn()
    try:
        with conn:
            cursor = conn.execute(
                "UPDATE user_feedback SET process_status = ? WHERE id = ?",
                (int(value), int(feedback_id)),
            )
            return cursor.rowcount > 0
    finally:
        conn.close()


def sync_admin_reply_to_legacy(feedback_id, content):
    """只把最新官方回复同步到 user_feedback.admin_reply，供已有前端「我的工单」显示。

    刻意**不改 status**：保持 'pending' 时前端 normalizeTicket 会显示「待处理」，
    与「管理员回复后 process_status 仍为 0」的语义一致，不会出现前后端打架。
    """
    conn = get_conn()
    try:
        with conn:
            conn.execute(
                "UPDATE user_feedback SET admin_reply = ? WHERE id = ?",
                (str(content or ""), int(feedback_id)),
            )
    finally:
        conn.close()


# ---------------- v0.14.2 问题日志（独立于工单） ----------------

def create_issue_log(content, feedback_id=None, user_uid=0, status=0):
    """新增一条问题日志；feedback_id 可为空（日志可独立于工单）。"""
    text = str(content or "").strip()
    if not text:
        raise RecordError("日志内容不能为空")
    if len(text) > 2000:
        raise RecordError("日志内容最多 2000 个字")
    try:
        flag = int(status)
    except (TypeError, ValueError):
        flag = 0
    if flag not in ISSUE_LOG_STATUSES:
        flag = 0
    fid = None
    if feedback_id not in (None, ""):
        try:
            fid = int(feedback_id)
        except (TypeError, ValueError):
            raise RecordError("feedback_id 必须是整数")
    try:
        uid = int(user_uid or 0)
    except (TypeError, ValueError):
        uid = 0

    created_at = _feedback_now()
    conn = get_conn()
    try:
        with conn:
            cursor = conn.execute(
                "INSERT INTO issue_logs "
                "(feedback_id, user_uid, content, status, created_at) "
                "VALUES (?, ?, ?, ?, ?)",
                (fid, uid, text, flag, created_at),
            )
            new_id = cursor.lastrowid
        row = conn.execute(
            "SELECT id, feedback_id, user_uid, content, status, created_at "
            "  FROM issue_logs WHERE id = ?",
            (new_id,),
        ).fetchone()
        return _row_to_issue_log(row)
    finally:
        conn.close()


def _row_to_issue_log(row):
    return {
        "id": row["id"],
        "feedback_id": row["feedback_id"],
        "user_uid": _row_int(row, "user_uid", 0),
        "content": row["content"] or "",
        "status": _row_int(row, "status", 0),
        "created_at": row["created_at"] or "",
    }


def list_issue_logs(status=None, feedback_id=None, keyword=None, limit=200):
    """问题日志查询：状态 / 关联工单 / 关键字（内容、UID）过滤，时间倒序。"""
    where = []
    params = []
    if status is not None:
        where.append("status = ?")
        params.append(int(status))
    if feedback_id is not None:
        where.append("feedback_id = ?")
        params.append(int(feedback_id))
    if keyword and str(keyword).strip():
        like = "%" + str(keyword).strip() + "%"
        where.append("(content LIKE ? OR user_uid LIKE ?)")
        params.extend([like, like])
    sql = (
        "SELECT id, feedback_id, user_uid, content, status, created_at "
        "  FROM issue_logs "
    )
    if where:
        sql += " WHERE " + " AND ".join(where)
    sql += " ORDER BY created_at DESC, id DESC LIMIT ?"
    params.append(int(limit))

    conn = get_conn()
    try:
        rows = conn.execute(sql, tuple(params)).fetchall()
        return [_row_to_issue_log(row) for row in rows]
    finally:
        conn.close()


def update_issue_log_status(log_id, status):
    """v0.15：切换问题日志状态（0 未解决 / 1 已解决）。

    只更新 status 一列，不重建既有表结构。返回更新后的完整记录；
    日志不存在返回 None，非法状态抛 RecordError 由路由转成 400。
    """
    try:
        flag = int(status)
    except (TypeError, ValueError):
        flag = -1
    if flag not in ISSUE_LOG_STATUSES:
        raise RecordError("状态必须是 0（未解决）或 1（已解决）")
    try:
        row_id = int(log_id)
    except (TypeError, ValueError):
        raise RecordError("日志编号必须是整数")
    conn = get_conn()
    try:
        exists = conn.execute(
            "SELECT id FROM issue_logs WHERE id = ?", (row_id,)
        ).fetchone()
        if exists is None:
            return None
        with conn:
            conn.execute(
                "UPDATE issue_logs SET status = ? WHERE id = ?", (flag, row_id)
            )
        updated = conn.execute(
            "SELECT id, feedback_id, user_uid, content, status, created_at "
            "  FROM issue_logs WHERE id = ?", (row_id,)
        ).fetchone()
        return _row_to_issue_log(updated)
    finally:
        conn.close()

# ---------------- v0.15：临时滚动通知（全局跑马灯） ----------------
#
# 与 notifications 的区别：
#   notifications 是「一条一条点开看的公告」，有草稿/发布状态、封面图、详情；
#   temp_notices 是「挂在页面顶部一直滚的那句话」，只有一个时间窗 + 开关。
# 两者互不影响，后台也分两个面板。

TEMP_NOTICE_MAX_LENGTH = 200
# 预置的维护文案：后台第一次打开就有这条；服务重启时也会把它拉起来播 5 分钟。
TEMP_NOTICE_DEFAULT_CONTENT = (
    "当前服务器正常维护更新，云同步以及登录注册功能暂时无法使用，请稍后"
)
# 服务启动后默认维护通知的生效时长（分钟）
TEMP_NOTICE_BOOT_MINUTES = 5

TEMP_NOTICE_STATUS_LABELS = {
    "playing": "播放中",
    "upcoming": "未开始",
    "expired": "已过期",
    "paused": "已停用",
}


def _temp_notice_now_text():
    """统一用「YYYY-MM-DD HH:MM:SS」比较：字符串序 = 时间序，SQLite / MySQL 都成立。"""
    return datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def _normalize_notice_time(value, label):
    """把前端 datetime-local / 手写文本统一成秒级时间串。非法输入抛 RecordError。"""
    text = str(value or "").strip().replace("T", " ")
    if not text:
        raise RecordError("%s不能为空" % label)
    for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%d %H:%M", "%Y-%m-%d"):
        try:
            return datetime.datetime.strptime(text, fmt).strftime("%Y-%m-%d %H:%M:%S")
        except ValueError:
            continue
    raise RecordError("%s格式不正确（示例：2026-11-09 03:00）" % label)


def _normalize_notice_content(content):
    text = str(content or "").strip()
    if not text:
        raise RecordError("通知内容不能为空")
    if len(text) > TEMP_NOTICE_MAX_LENGTH:
        raise RecordError("通知内容最多 %d 个字" % TEMP_NOTICE_MAX_LENGTH)
    return text


def _temp_notice_status(row, now_text):
    """播放中 / 未开始 / 已过期 / 已停用 —— 后台列表和前台过滤共用同一套判定。"""
    if not int(row["is_active"] or 0):
        return "paused"
    start_time = str(row["start_time"] or "")
    end_time = str(row["end_time"] or "")
    if start_time and start_time > now_text:
        return "upcoming"
    if end_time and end_time < now_text:
        return "expired"
    return "playing"


def _row_to_temp_notice(row, now_text=None):
    now_text = now_text or _temp_notice_now_text()
    status = _temp_notice_status(row, now_text)
    return {
        "id": row["id"],
        "content": row["content"] or "",
        "start_time": row["start_time"] or "",
        "end_time": row["end_time"] or "",
        "is_active": int(row["is_active"] or 0),
        "created_at": row["created_at"] or "",
        "updated_at": row["updated_at"] or "",
        "status": status,
        "status_label": TEMP_NOTICE_STATUS_LABELS.get(status, status),
    }


def _ensure_temp_notice_schema(conn):
    """建 temp_notices（新独立表，不改任何既有表）。

    TEXT 列一律不带 DEFAULT：MySQL 8.0 的 TEXT 不接受字面量默认值，
    与 _ensure_v0142_schema 保持同一条约束，插入时显式给值。
    """
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS temp_notices (
            id         INTEGER PRIMARY KEY AUTOINCREMENT,
            content    TEXT NOT NULL,
            start_time VARCHAR(32) NOT NULL,
            end_time   VARCHAR(32) NOT NULL,
            is_active  INTEGER NOT NULL DEFAULT 1,
            created_at VARCHAR(32) NOT NULL,
            updated_at VARCHAR(32) NOT NULL
        )
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_temp_notices_window "
        "ON temp_notices (is_active, start_time, end_time)"
    )


def _boot_temp_notices(conn):
    """启动时把默认维护通知拉到「现在 → 5 分钟后」。

    * 表里没有这条文案 → 插入（也就是「默认预置一条」）；
    * 已经有 → 只刷新时间窗并重新启用，**不会每次重启多出一行**。

    之所以用「文案精确匹配」而不是加一列 source：需求只要求 5 个字段，
    文案是这条通知的身份标识；管理员改过文案后会被当成另一条，原行保留不动。
    """
    now = datetime.datetime.now()
    start_text = now.strftime("%Y-%m-%d %H:%M:%S")
    end_text = (now + datetime.timedelta(minutes=TEMP_NOTICE_BOOT_MINUTES)).strftime(
        "%Y-%m-%d %H:%M:%S"
    )
    row = conn.execute(
        "SELECT id FROM temp_notices WHERE content = ? ORDER BY id ASC LIMIT 1",
        (TEMP_NOTICE_DEFAULT_CONTENT,),
    ).fetchone()
    if row is None:
        conn.execute(
            "INSERT INTO temp_notices "
            "(content, start_time, end_time, is_active, created_at, updated_at) "
            "VALUES (?, ?, ?, 1, ?, ?)",
            (TEMP_NOTICE_DEFAULT_CONTENT, start_text, end_text, start_text, start_text),
        )
        print("[v0.15] 已预置默认维护通知（%d 分钟）" % TEMP_NOTICE_BOOT_MINUTES, flush=True)
        return
    conn.execute(
        "UPDATE temp_notices SET start_time = ?, end_time = ?, is_active = 1, "
        "updated_at = ? WHERE id = ?",
        (start_text, end_text, start_text, row["id"]),
    )


def get_temp_notice(notice_id):
    conn = get_conn()
    try:
        row = conn.execute(
            "SELECT id, content, start_time, end_time, is_active, created_at, updated_at "
            "FROM temp_notices WHERE id = ?",
            (int(notice_id),),
        ).fetchone()
        return _row_to_temp_notice(row) if row is not None else None
    finally:
        conn.close()


def list_temp_notices():
    """后台列表：全量，按 id 倒序（最新建的排最上面），带 status。"""
    conn = get_conn()
    try:
        rows = conn.execute(
            "SELECT id, content, start_time, end_time, is_active, created_at, updated_at "
            "FROM temp_notices ORDER BY id DESC"
        ).fetchall()
    finally:
        conn.close()
    now_text = _temp_notice_now_text()
    return [_row_to_temp_notice(row, now_text) for row in rows]


def list_active_temp_notices():
    """前台跑马灯：只回「启用 + 已到开始时间 + 未过结束时间」的条目，按创建顺序。"""
    now_text = _temp_notice_now_text()
    conn = get_conn()
    try:
        rows = conn.execute(
            "SELECT id, content, start_time, end_time, is_active, created_at, updated_at "
            "FROM temp_notices "
            "WHERE is_active = 1 "
            "  AND (start_time = '' OR start_time <= ?) "
            "  AND (end_time = '' OR end_time >= ?) "
            "ORDER BY id ASC",
            (now_text, now_text),
        ).fetchall()
    finally:
        conn.close()
    return [_row_to_temp_notice(row, now_text) for row in rows]


def create_temp_notice(content, start_time, end_time, is_active=1):
    content = _normalize_notice_content(content)
    start_text = _normalize_notice_time(start_time, "开始时间")
    end_text = _normalize_notice_time(end_time, "结束时间")
    if end_text <= start_text:
        raise RecordError("结束时间必须晚于开始时间")
    active = 1 if int(is_active or 0) else 0
    now_text = _temp_notice_now_text()
    conn = get_conn()
    try:
        with conn:
            cursor = conn.execute(
                "INSERT INTO temp_notices "
                "(content, start_time, end_time, is_active, created_at, updated_at) "
                "VALUES (?, ?, ?, ?, ?, ?)",
                (content, start_text, end_text, active, now_text, now_text),
            )
            new_id = cursor.lastrowid
        row = conn.execute(
            "SELECT id, content, start_time, end_time, is_active, created_at, updated_at "
            "FROM temp_notices WHERE id = ?",
            (new_id,),
        ).fetchone()
        return _row_to_temp_notice(row)
    finally:
        conn.close()


def update_temp_notice(notice_id, content=None, start_time=None, end_time=None,
                       is_active=None):
    """局部更新：字段传 None 表示不改。找不到返回 None。"""
    conn = get_conn()
    try:
        row = conn.execute(
            "SELECT id, content, start_time, end_time, is_active FROM temp_notices "
            "WHERE id = ?",
            (int(notice_id),),
        ).fetchone()
        if row is None:
            return None
        next_content = (
            row["content"] if content is None else _normalize_notice_content(content)
        )
        next_start = (
            row["start_time"] if start_time is None
            else _normalize_notice_time(start_time, "开始时间")
        )
        next_end = (
            row["end_time"] if end_time is None
            else _normalize_notice_time(end_time, "结束时间")
        )
        if next_end <= next_start:
            raise RecordError("结束时间必须晚于开始时间")
        next_active = (
            int(row["is_active"] or 0) if is_active is None
            else (1 if int(is_active or 0) else 0)
        )
        with conn:
            conn.execute(
                "UPDATE temp_notices SET content = ?, start_time = ?, end_time = ?, "
                "is_active = ?, updated_at = ? WHERE id = ?",
                (next_content, next_start, next_end, next_active,
                 _temp_notice_now_text(), int(notice_id)),
            )
        updated = conn.execute(
            "SELECT id, content, start_time, end_time, is_active, created_at, updated_at "
            "FROM temp_notices WHERE id = ?",
            (int(notice_id),),
        ).fetchone()
        return _row_to_temp_notice(updated)
    finally:
        conn.close()


def delete_temp_notice(notice_id):
    conn = get_conn()
    try:
        with conn:
            cursor = conn.execute(
                "DELETE FROM temp_notices WHERE id = ?", (int(notice_id),)
            )
            return cursor.rowcount > 0
    finally:
        conn.close()


# ==========================================================================
# v0.14.4：持仓行情价同步（K 线弹窗 / 定时行情）
#
# 红线：只写 holdings.current_price 这一列。份额、成本、账户余额一律不碰，
# 不写 records，不改表结构 / 外键 / 索引；所有 SQL 都带 user_id 隔离。
# ==========================================================================


def list_holding_tickers(account_name):
    """某投资账户下所有持仓的标的清单（去重前保序），给行情同步用。

    返回 (items, 错误信息)，items = [{ticker, name, asset_type}]。
    刻意不返回金额 / 份额：同步链路只需要「要查哪些代码」。
    """
    conn = get_conn()
    try:
        with conn:
            account, error = _require_invest_account(conn, account_name, _uid())
            if error is not None:
                return None, error
            rows = conn.execute(
                "SELECT h.ticker, h.name, h.asset_type FROM holdings h "
                "JOIN invest_platforms p ON p.id = h.platform_id "
                "WHERE h.user_id = ? AND p.user_id = ? AND p.account = ? "
                "ORDER BY h.id",
                (_uid(), _uid(), account["name"]),
            ).fetchall()
            items = []
            seen = set()
            for row in rows:
                ticker = (row["ticker"] or "").strip()
                key = ticker or ("name:" + (row["name"] or ""))
                if key in seen:
                    continue
                seen.add(key)
                items.append(
                    {
                        "ticker": ticker,
                        "name": row["name"] or "",
                        "asset_type": row["asset_type"] or DEFAULT_ASSET_TYPE,
                    }
                )
            return items, None
    finally:
        conn.close()


def apply_holding_quotes(account_name, price_map, user_id=None):
    """把行情价写回 holdings.current_price，返回 (updated, skipped, 错误信息)。

    price_map: {ticker: price}；没有价格 / 价格非法（<= 0）的持仓计入 skipped，
    保持原值不动（宁可不更新，也不写 0 把市值打回成本价）。
    """
    uid = _resolve_user_id(user_id)
    if not isinstance(price_map, dict) or not price_map:
        return 0, 0, None
    normalized = {}
    for key, value in price_map.items():
        ticker = str(key or "").strip()
        try:
            price = round(float(value), 4)
        except (TypeError, ValueError):
            continue
        if ticker and price > 0:
            normalized[ticker] = price
    if not normalized:
        return 0, len(price_map), None

    conn = get_conn()
    try:
        with conn:
            account, error = _require_invest_account(conn, account_name, uid)
            if error is not None:
                return 0, 0, error
            rows = conn.execute(
                "SELECT h.id, h.ticker FROM holdings h "
                "JOIN invest_platforms p ON p.id = h.platform_id "
                "WHERE h.user_id = ? AND p.user_id = ? AND p.account = ?",
                (uid, uid, account["name"]),
            ).fetchall()
            updated = 0
            skipped = 0
            for row in rows:
                price = normalized.get((row["ticker"] or "").strip())
                if price is None:
                    skipped += 1
                    continue
                conn.execute(
                    "UPDATE holdings SET current_price = ?, updated_at = CURRENT_TIMESTAMP "
                    "WHERE id = ? AND user_id = ?",
                    (price, int(row["id"]), uid),
                )
                updated += 1
            return updated, skipped, None
    finally:
        conn.close()


# ==================== BIZ-V0151 业务专项（G）：月度结账 / 周期模板 / 报销进阶 ====================
# 边界：本段由 Agent G 追加，全部 SQL 带 user_id，不改任何既有表结构。
# 复用 get_statistics / _RECORD_SELECT / reimburse_record 的口径，绝不另起一套财务规则。


def monthly_settlement(month, user_id=None):
    """月度结账单卡：按月汇总收支、分类支出占比、可翻月的月份列表。

    口径与 get_statistics 完全一致：只算 type in ('income','expense')、
    deleted_at IS NULL、按 user_id 过滤；transfer 不计收支。
    month 形如 'YYYY-MM'，非法输入返回 None（路由层转 400）。
    """
    uid = _resolve_user_id(user_id)
    if not isinstance(month, str) or not re.match(r"^\d{4}-\d{2}$", month):
        return None
    year, mon = int(month[:4]), int(month[5:7])
    if not (1 <= mon <= 12):
        return None
    if year < 1970 or year > 2999:
        return None
    start = "%04d-%02d-01 00:00" % (year, mon)
    if mon == 12:
        end = "%04d-01-01 00:00" % (year + 1)
    else:
        end = "%04d-%02d-01 00:00" % (year, mon + 1)

    conn = get_conn()
    try:
        total = conn.execute(
            "SELECT "
            "  COALESCE(SUM(CASE WHEN type='income' THEN amount ELSE 0 END),0) AS income, "
            "  COALESCE(SUM(CASE WHEN type='expense' THEN amount ELSE 0 END),0) AS expense, "
            "  SUM(CASE WHEN type IN ('income','expense') THEN 1 ELSE 0 END) AS cnt "
            "FROM records WHERE user_id = ? AND deleted_at IS NULL "
            "  AND type IN ('income','expense') AND date >= ? AND date < ? "
            "  AND (exclude_from_stats IS NULL OR exclude_from_stats = 0)",
            (uid, start, end),
        ).fetchone()
        cat_rows = conn.execute(
            "SELECT COALESCE(category,'未分类') AS name, SUM(amount) AS amt, COUNT(*) AS cnt "
            "FROM records WHERE user_id = ? AND deleted_at IS NULL AND type = 'expense' "
            "  AND date >= ? AND date < ? "
            "  AND (exclude_from_stats IS NULL OR exclude_from_stats = 0) "
            "GROUP BY COALESCE(category,'未分类') ORDER BY amt DESC",
            (uid, start, end),
        ).fetchall()
        month_rows = conn.execute(
            "SELECT DISTINCT substr(date,1,7) AS ym FROM records "
            "WHERE user_id = ? AND deleted_at IS NULL AND type IN ('income','expense') "
            "  AND date IS NOT NULL AND date <> '' "
            "  AND (exclude_from_stats IS NULL OR exclude_from_stats = 0) ORDER BY ym DESC",
            (uid,),
        ).fetchall()
    finally:
        conn.close()

    income = round(float(total["income"] or 0), 2)
    expense = round(float(total["expense"] or 0), 2)
    categories = []
    for row in cat_rows:
        amt = round(float(row["amt"] or 0), 2)
        categories.append({
            "name": row["name"] or "未分类",
            "amount": amt,
            "count": int(row["cnt"] or 0),
            "pct": round(amt / expense * 100, 2) if expense > 0 else 0.0,
        })
    return {
        "month": month,
        "income": income,
        "expense": expense,
        "net": round(income - expense, 2),
        "count": int(total["cnt"] or 0),
        "categories": categories,
        "available_months": [r["ym"] for r in month_rows if r["ym"]],
    }


def _biz_tpl_row(row):
    """周期模板行 -> 前端字典（bool 用 int，日期字段一律字符串兜底）。"""
    keys = row.keys()
    return {
        "id": row["id"],
        "user_id": row["user_id"] if "user_id" in keys else _uid(),
        "name": row["name"] or "",
        "record_type": row["record_type"] or "expense",
        "amount": round(float(row["amount"] or 0), 2),
        "category_id": row["category_id"],
        "account": row["account"] or "",
        "note": row["note"] or "",
        "day_of_month": int(row["day_of_month"] or 1),
        "last_posted_at": row["last_posted_at"] or "",
        "is_active": int(row["is_active"] or 0),
        "created_at": row["created_at"] or "",
    }


def list_recurring_templates(user_id=None):
    """列出当前用户的周期模板，按 到期日 -> id 排序。"""
    uid = _resolve_user_id(user_id)
    conn = get_conn()
    try:
        rows = conn.execute(
            "SELECT * FROM recurring_templates WHERE user_id = ? "
            "ORDER BY day_of_month ASC, id ASC",
            (uid,),
        ).fetchall()
        return [_biz_tpl_row(r) for r in rows]
    finally:
        conn.close()


def _biz_clamp_day(day, year, mon):
    """把 29-31 夹到短月最后一天（设计文档 D11 的月末溢出坑）。"""
    import calendar
    day = max(1, min(31, int(day)))
    return min(day, calendar.monthrange(year, mon)[1])


def create_recurring_template(data, user_id=None):
    """新增周期模板，返回 (字典, 错误)。只提醒 + 手动生成，绝不自动写账/改余额。"""
    uid = _resolve_user_id(user_id)
    data = data or {}
    name = str(data.get("name") or "").strip()
    if not name:
        return None, "模板名称不能为空"
    record_type = str(data.get("record_type") or "expense").strip()
    if record_type not in ("expense", "income"):
        return None, "record_type 只能是 expense / income"
    try:
        amount = round(float(data.get("amount") or 0), 2)
    except (TypeError, ValueError):
        return None, "金额不是有效数字"
    if amount <= 0:
        return None, "金额必须大于 0"
    try:
        day = int(data.get("day_of_month") or 1)
    except (TypeError, ValueError):
        return None, "到期日不是有效数字"
    if day < 1 or day > 31:
        return None, "到期日必须在 1-31 之间"
    category_id = data.get("category_id")
    if category_id in ("", None):
        category_id = None
    else:
        try:
            category_id = int(category_id)
        except (TypeError, ValueError):
            return None, "分类 id 不是有效数字"
        c = get_conn()
        try:
            row = c.execute(
                "SELECT id FROM categories WHERE id = ? AND user_id = ?",
                (category_id, uid),
            ).fetchone()
            if row is None:
                return None, "分类不存在"
        finally:
            c.close()
    account = str(data.get("account") or "").strip()
    note = str(data.get("note") or "").strip()
    conn = get_conn()
    try:
        with conn:
            cur = conn.execute(
                "INSERT INTO recurring_templates "
                " (user_id, name, record_type, amount, category_id, account, note, day_of_month, "
                "  last_posted_at, is_active, created_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', 1, datetime('now','localtime'))",
                (uid, name, record_type, amount, category_id, account, note, day),
            )
            tid = cur.lastrowid
            _sync_write_meta(
                conn, "recurring", _sync_entity_key(uid, tid), str(tid), "upsert",
                _sync_row_payload(
                    conn, "recurring_templates", "id = ? AND user_id = ?", (tid, uid)
                ) or {"user_id": uid, "id": tid}, user_id=uid,
            )
        row = conn.execute(
            "SELECT * FROM recurring_templates WHERE id = ? AND user_id = ?", (tid, uid)
        ).fetchone()
        return _biz_tpl_row(row), None
    finally:
        conn.close()


def update_recurring_template(template_id, data, user_id=None):
    """编辑周期模板；只改传入字段，全部带 user_id。返回 (字典, 错误)。"""
    uid = _resolve_user_id(user_id)
    data = data or {}
    allowed = ("name", "record_type", "amount", "category_id", "account", "note",
               "day_of_month", "is_active")
    fields, params = [], []
    if "name" in data:
        name = str(data.get("name") or "").strip()
        if not name:
            return None, "模板名称不能为空"
        fields.append("name = ?")
        params.append(name)
    if "record_type" in data:
        rt = str(data.get("record_type") or "").strip()
        if rt not in ("expense", "income"):
            return None, "record_type 只能是 expense / income"
        fields.append("record_type = ?")
        params.append(rt)
    if "amount" in data:
        try:
            amt = round(float(data.get("amount") or 0), 2)
        except (TypeError, ValueError):
            return None, "金额不是有效数字"
        if amt <= 0:
            return None, "金额必须大于 0"
        fields.append("amount = ?")
        params.append(amt)
    if "day_of_month" in data:
        try:
            day = int(data.get("day_of_month") or 0)
        except (TypeError, ValueError):
            return None, "到期日不是有效数字"
        if day < 1 or day > 31:
            return None, "到期日必须在 1-31 之间"
        fields.append("day_of_month = ?")
        params.append(day)
    if "category_id" in data:
        cid = data.get("category_id")
        if cid in ("", None):
            cid = None
        else:
            try:
                cid = int(cid)
            except (TypeError, ValueError):
                return None, "分类 id 不是有效数字"
        fields.append("category_id = ?")
        params.append(cid)
    if "account" in data:
        fields.append("account = ?")
        params.append(str(data.get("account") or "").strip())
    if "note" in data:
        fields.append("note = ?")
        params.append(str(data.get("note") or "").strip())
    if "is_active" in data:
        fields.append("is_active = ?")
        params.append(1 if data.get("is_active") else 0)
    if not fields:
        return None, "没有可更新的字段"

    conn = get_conn()
    try:
        with conn:
            params.extend([template_id, uid])
            cur = conn.execute(
                "UPDATE recurring_templates SET " + ", ".join(fields) +
                " WHERE id = ? AND user_id = ?",
                params,
            )
            if cur.rowcount <= 0:
                return None, "模板不存在"
            _sync_write_meta(
                conn, "recurring", _sync_entity_key(uid, template_id), str(template_id),
                "upsert",
                _sync_row_payload(
                    conn, "recurring_templates", "id = ? AND user_id = ?", (template_id, uid)
                ) or {"user_id": uid, "id": template_id}, user_id=uid,
            )
        row = conn.execute(
            "SELECT * FROM recurring_templates WHERE id = ? AND user_id = ?",
            (template_id, uid),
        ).fetchone()
        return _biz_tpl_row(row), None
    finally:
        conn.close()


def delete_recurring_template(template_id, user_id=None):
    """删除周期模板（仅删模板，不碰任何账目与余额）。返回是否命中。"""
    uid = _resolve_user_id(user_id)
    conn = get_conn()
    try:
        with conn:
            deleted_payload = _sync_row_payload(
                conn, "recurring_templates", "id = ? AND user_id = ?", (template_id, uid)
            )
            if deleted_payload is None:
                return False
            _sync_write_meta(
                conn, "recurring", _sync_entity_key(uid, template_id), str(template_id),
                "delete", deleted_payload, user_id=uid,
            )
            conn.execute(
                "DELETE FROM recurring_templates WHERE id = ? AND user_id = ?",
                (template_id, uid),
            )
            return True
    finally:
        conn.close()


def recurring_due_reminders(user_id=None):
    """到期提醒：到期日 <= 今天 且 本月尚未手动生成的启用模板。

    只回读数、不写库、不改余额；由路由层合并进通知中心列表。
    """
    uid = _resolve_user_id(user_id)
    today = datetime.date.today()
    ym = today.strftime("%Y-%m")
    conn = get_conn()
    try:
        rows = conn.execute(
            "SELECT * FROM recurring_templates WHERE user_id = ? AND is_active = 1 "
            "ORDER BY day_of_month ASC, id ASC",
            (uid,),
        ).fetchall()
    finally:
        conn.close()
    reminders = []
    for row in rows:
        tpl = _biz_tpl_row(row)
        due = _biz_clamp_day(tpl["day_of_month"], today.year, today.month)
        posted = str(tpl["last_posted_at"] or "")[:7] == ym
        if today.day >= due and not posted:
            reminders.append({
                "id": "biz-recurring-%d-%s" % (tpl["id"], ym),
                "title": "周期账单到期提醒",
                "content": "「%s」本月 %d 日应记 ¥%.2f，还没手动生成。点这里去处理。" %
                           (tpl["name"], due, tpl["amount"]),
                "publish_date": datetime.datetime.now().strftime("%Y-%m-%d %H:%M"),
                "visible_at": datetime.datetime.now().strftime("%Y-%m-%d %H:%M"),
                "image_url": "",
                "status": "published",
                "template_id": tpl["id"],
                "kind": "recurring_due",
            })
    return reminders


def generate_recurring_bill(template_id, data, user_id=None):
    """手动生成账单：走 add_record() 统一写账 + 联动 accounts.balance。

    这是唯一会动余额的入口，且必须由用户点击触发（路由层不提供任何自动定时器）。
    data 可覆盖 account / date / amount / note；date 为空时取本月到期日（已夹短月）。
    生成成功后把模板 last_posted_at 记成本月，避免重复提醒。
    返回 (新账目字典, 错误)。
    """
    uid = _resolve_user_id(user_id)
    data = data or {}
    conn = get_conn()
    try:
        row = conn.execute(
            "SELECT * FROM recurring_templates WHERE id = ? AND user_id = ? "
            "AND is_active = 1",
            (template_id, uid),
        ).fetchone()
    finally:
        conn.close()
    if row is None:
        return None, "模板不存在或已停用"
    tpl = _biz_tpl_row(row)
    account = str(data.get("account") or tpl["account"] or "").strip()
    if not account:
        return None, "请指定入账账户"
    today = datetime.date.today()
    due = _biz_clamp_day(tpl["day_of_month"], today.year, today.month)
    date_text = str(data.get("date") or "").strip() or \
        "%04d-%02d-%02d 00:00" % (today.year, today.month, due)
    amount = tpl["amount"]
    if "amount" in data and data.get("amount") not in (None, ""):
        try:
            amount = round(float(data.get("amount")), 2)
        except (TypeError, ValueError):
            return None, "金额不是有效数字"
        if amount <= 0:
            return None, "金额必须大于 0"
    note = str(data.get("note") or tpl["note"] or "").strip()
    if not note:
        note = "周期账单 · " + tpl["name"]
    cat_name = "其他"
    if tpl["category_id"] is not None:
        c = get_conn()
        try:
            crow = c.execute(
                "SELECT name FROM categories WHERE id = ? AND user_id = ?",
                (tpl["category_id"], uid),
            ).fetchone()
            if crow is not None:
                cat_name = crow["name"]
        finally:
            c.close()

    # 统一走 add_record —— 它内部在同一事务里 _apply_effects 联动余额。
    new_id, err = add_record(
        amount, cat_name, note, date_text, account=account,
        record_type=tpl["record_type"], category_id=tpl["category_id"],
    )
    if err is not None:
        return None, err
    # 记录本次手动生成，仅更新模板表，不碰账目/余额
    stamp_conn = get_conn()
    try:
        with stamp_conn:
            stamp_conn.execute(
                "UPDATE recurring_templates SET last_posted_at = ? "
                "WHERE id = ? AND user_id = ?",
                (datetime.datetime.now().strftime("%Y-%m-%d %H:%M"), template_id, uid),
            )
    finally:
        stamp_conn.close()
    record = get_record(new_id)
    return record, None


def set_reimbursement_archived(record_id, archived=True):
    """归档 / 取消归档报销账目；只有已报销完（已报 >= 应报 > 0）的账目可以归档。"""
    conn = get_conn()
    try:
        with conn:
            row = conn.execute(
                "SELECT type, is_reimbursable, total_reimbursement, reimbursed_amount "
                "FROM records WHERE id = ? AND user_id = ? AND deleted_at IS NULL",
                (record_id, _uid()),
            ).fetchone()
            if row is None:
                return False, "账目不存在"
            if row["type"] != "expense" or not row["is_reimbursable"]:
                return False, "只有报销账目可以归档"
            total = round(float(row["total_reimbursement"] or 0), 2)
            paid = round(float(row["reimbursed_amount"] or 0), 2)
            if archived and not (total > 0 and paid >= total - 0.005):
                return False, "只有已报销完的账目才能归档"
            conn.execute(
                "UPDATE records SET reimbursement_archived = ? WHERE id = ? AND user_id = ?",
                (1 if archived else 0, record_id, _uid()),
            )
            uid = _uid()
            _sync_write_meta(
                conn, "record", _sync_entity_key(uid, record_id), str(record_id), "upsert",
                _sync_row_payload(conn, "records", "id = ? AND user_id = ?", (record_id, uid))
                or {"user_id": uid, "id": record_id}, user_id=uid,
            )
    finally:
        conn.close()
    return True, None


def list_reimbursements(contact_id=None, status=None, user_id=None, archived=False):
    """报销进阶列表：带进度（已报 / 应报）与报销人，可按报销人 / 状态 / 归档筛选。

    口径对齐 get_statistics 的报销聚合：user_id + type='expense'
    + is_reimbursable=1 + deleted_at IS NULL。status: all/pending/partial/done。
    archived: False（默认）只看未归档；True 只看已归档；None / "all" 不过滤。
    """
    uid = _resolve_user_id(user_id)
    sql = _RECORD_SELECT + " WHERE r.deleted_at IS NULL AND r.user_id = ? " \
        "AND r.type = 'expense' AND r.is_reimbursable = 1"
    params = [uid]
    if contact_id not in (None, ""):
        try:
            params.append(int(contact_id))
        except (TypeError, ValueError):
            return []
        sql += " AND r.reimbursement_contact_id = ?"
    if archived is None or archived == "all":
        pass
    elif archived in (True, 1, "1", "true", "yes"):
        sql += " AND COALESCE(r.reimbursement_archived, 0) = 1"
    else:
        sql += " AND COALESCE(r.reimbursement_archived, 0) = 0"
    conn = get_conn()
    try:
        rows = conn.execute(sql + " ORDER BY r.id DESC", params).fetchall()
    finally:
        conn.close()
    out = []
    for row in rows:
        rec = dict(row)
        rec["date"] = normalize_date(rec.get("date"))
        total = round(float(rec.get("total_reimbursement") or 0), 2)
        paid = round(float(rec.get("reimbursed_amount") or 0), 2)
        remaining = round(max(total - paid, 0), 2)
        if total <= 0:
            state = "pending"
            pct = 0.0
        elif paid <= 0:
            state = "pending"
            pct = 0.0
        elif remaining <= 0.005:
            state = "done"
            pct = 100.0
        else:
            state = "partial"
            pct = round(paid / total * 100, 2)
        rec["reimburse_total"] = total
        rec["reimburse_paid"] = paid
        rec["reimburse_remaining"] = remaining
        rec["reimburse_pct"] = pct
        rec["reimburse_state"] = state
        rec["reimburse_archived"] = bool(rec.get("reimbursement_archived"))
        if status and status != "all" and state != status:
            continue
        out.append(rec)
    return out


def list_reimbursement_contacts(user_id=None):
    """报销人下拉：本用户所有报销账目涉及的联系人，按名字去重。"""
    uid = _resolve_user_id(user_id)
    conn = get_conn()
    try:
        rows = conn.execute(
            "SELECT DISTINCT c.id, c.name FROM contacts c "
            "JOIN records r ON r.reimbursement_contact_id = c.id AND r.user_id = c.user_id "
            "WHERE r.user_id = ? AND r.deleted_at IS NULL AND r.type = 'expense' "
            "  AND r.is_reimbursable = 1 ORDER BY c.name",
            (uid,),
        ).fetchall()
        return [{"id": r["id"], "name": r["name"] or ""} for r in rows]
    finally:
        conn.close()


# ==================== v0.15.2 截图去重（D）：L1 字节级 + L2 交易指纹 ====================
# 判据来源：docs/prompts/50-v0152-vision-accuracy.md 第十节 + temp/ai-qa-v0152-vision/FINDINGS-dedup.md
# 实测铁证：整图感知哈希在本场景不可用（同一笔 dHash=4，不同笔 dHash=0），故**绝不用图片相似度**。
# 指纹一律带 user_id：跨用户绝不比对；命中也不静默丢数据（possible 交前端确认，默认不写）。

DUP_KIND_EXACT = "exact"
DUP_KIND_POSSIBLE = "possible"

# 只查去重要用的列：不复用 _RECORD_SELECT，避免把新列顺带塞进所有账单响应，
# 影响前端与既有用例的字段断言。
_DUP_SELECT = (
    "SELECT r.id, r.user_id, r.amount, r.date, r.note, r.category, r.account, "
    "       r.to_account, r.type, r.image_path, "
    "       COALESCE(r.image_hash, '') AS image_hash, "
    "       COALESCE(r.trade_no, '') AS trade_no "
    "  FROM records r "
)

# 归一化要剔除的标点（含中英文与全角符号）：商户名在不同渠道的写法差异全出在这儿
_DUP_PUNCTUATION = " \t\r\n-—_·•,，.。:：;；()（）[]【】<>《》\"'“”‘’/\\|+&*~!！?？、"


def image_fingerprint(raw):
    """L1 指纹：原图字节的 sha256（十六进制）。同一份文件必然同值，零误判。"""
    if not raw:
        return ""
    return hashlib.sha256(raw).hexdigest()


def normalize_counterparty(value):
    """商户/对方名归一化：全角转半角 → 去空白与标点 → 小写。

    只对齐「同一商户的不同书写」（`拼多多` / `拼 多 多` / `拼多多！`），
    绝不引入模糊相似度：模糊匹配会把「淘宝」和「淘宝买菜」并成一笔。
    """
    text = str(value or "")
    if not text:
        return ""
    out = []
    for ch in text:
        code = ord(ch)
        if 0xFF01 <= code <= 0xFF5E:  # 全角 ASCII → 半角
            ch = chr(code - 0xFEE0)
        if ch in _DUP_PUNCTUATION or ch.isspace():
            continue
        out.append(ch.lower())
    return "".join(out)


def _counterparty_tokens(value):
    """把 str / list 统一成归一化后的非空 token 列表（note、to_account、contact_name 都算）。"""
    items = value if isinstance(value, (list, tuple, set)) else [value]
    tokens = []
    for item in items:
        normalized = normalize_counterparty(item)
        if normalized:
            tokens.append(normalized)
    return tokens


def find_record_by_image_hash(image_hash, user_id=None):
    """L1：同 uid 下按原图 sha256 找未删除账目；命中即刻可判 exact。"""
    digest = str(image_hash or "").strip()
    if len(digest) < 32:
        return None
    uid = _resolve_user_id(user_id)
    conn = get_conn()
    try:
        row = conn.execute(
            _DUP_SELECT
            + " WHERE r.deleted_at IS NULL AND r.user_id = ?"
            + "   AND COALESCE(r.image_hash, '') = ?"
            + " ORDER BY r.id DESC LIMIT 1",
            (uid, digest),
        ).fetchone()
        return dict(row) if row is not None else None
    finally:
        conn.close()


def find_record_by_trade_no(trade_no, user_id=None):
    """L2 单号优先：同 uid 下交易单号相同 = 同一笔（第二段接入 VISION 单号后自动生效）。

    单号可能被 OCR 出空格/换行，先剔空白再比；长度 < 8 一律不认，避免把偶然数字当单号。
    """
    digits = re.sub(r"\s+", "", str(trade_no or ""))
    if len(digits) < 8:
        return None
    uid = _resolve_user_id(user_id)
    conn = get_conn()
    try:
        row = conn.execute(
            _DUP_SELECT
            + " WHERE r.deleted_at IS NULL AND r.user_id = ?"
            + "   AND COALESCE(r.trade_no, '') = ?"
            + " ORDER BY r.id DESC LIMIT 1",
            (uid, digits),
        ).fetchone()
        return dict(row) if row is not None else None
    finally:
        conn.close()


def find_possible_duplicate(amount, date_text, counterparty, user_id=None, exclude_id=None):
    """L2 无单号版：三元组 `(金额两位小数, 支付时间到分钟, 商户/对方归一化)` 全等才算。

    三项缺任意一项直接返回 None——宁可漏判也不误判，这是「不静默丢数据」的前提。
    """
    try:
        amount_value = round(float(amount), 2)
    except (TypeError, ValueError):
        return None
    date_min = normalize_date(date_text)
    if len(date_min) < 16:
        return None
    date_min = date_min[:16]

    wanted = set(_counterparty_tokens(counterparty))
    if not wanted:
        return None

    uid = _resolve_user_id(user_id)
    sql = (
        _DUP_SELECT
        + " WHERE r.deleted_at IS NULL"
        + "   AND r.user_id = ?"
        + "   AND ABS(r.amount - ?) < 0.005"
        + "   AND substr(r.date, 1, 16) = ?"
    )
    params = [uid, amount_value, date_min]
    if exclude_id:
        sql += " AND r.id <> ?"
        params.append(exclude_id)
    sql += " ORDER BY r.id DESC LIMIT 20"

    conn = get_conn()
    try:
        rows = [dict(row) for row in conn.execute(sql, params).fetchall()]
    finally:
        conn.close()

    for record in rows:
        existing = set(_counterparty_tokens([record.get("note"), record.get("to_account")]))
        if existing & wanted:
            return record
    return None


def find_duplicate_record(
    image_hash="",
    amount=None,
    date_text="",
    counterparty=None,
    trade_no="",
    user_id=None,
):
    """去重总入口：先 L1（字节级），再 L2（单号 → 三元组）。

    返回 `(record, kind, matched_by)`；未命中返回 None。
    kind ∈ {exact, possible}，matched_by ∈ {image_hash, trade_no, triple}。
    """
    record = find_record_by_image_hash(image_hash, user_id=user_id)
    if record is not None:
        return record, DUP_KIND_EXACT, "image_hash"
    record = find_record_by_trade_no(trade_no, user_id=user_id)
    if record is not None:
        return record, DUP_KIND_POSSIBLE, "trade_no"
    record = find_possible_duplicate(
        amount, date_text, counterparty, user_id=user_id, exclude_id=None
    )
    if record is not None:
        return record, DUP_KIND_POSSIBLE, "triple"
    return None


def set_record_fingerprint(record_id, image_hash="", trade_no="", user_id=None):
    """给账目补写去重指纹（只改这两列，不动余额、不碰其它字段）。返回是否命中。"""
    uid = _resolve_user_id(user_id)
    conn = get_conn()
    try:
        with conn:
            cur = conn.execute(
                "UPDATE records SET image_hash = ?, trade_no = ? "
                " WHERE id = ? AND user_id = ?",
                (str(image_hash or ""), str(trade_no or ""), record_id, uid),
            )
            if cur.rowcount > 0:
                _sync_write_meta(
                    conn, "record", _sync_entity_key(uid, record_id), str(record_id),
                    "upsert",
                    _sync_row_payload(
                        conn, "records", "id = ? AND user_id = ?", (record_id, uid)
                    ) or {"user_id": uid, "id": record_id}, user_id=uid,
                )
            return cur.rowcount > 0
    finally:
        conn.close()


# ===================================================================
# 同步协议 v1 · 云端旁路同步表 / 合并与冲突（契约 §2.1 §3 §4）
# -------------------------------------------------------------------
# 红线：
#   * sync_meta / sync_state 均为旁路表，CREATE TABLE IF NOT EXISTS 幂等建表；
#     绝不 ALTER / DROP 任何业务表，业务表结构与数据零改动。
#   * 契约 2.1 的全部字段原样保留；sync_meta 额外增加 user_id 列用于红线 3
#     的强制隔离（旁路表加列不触碰业务表），所有 SQL 均带 user_id 过滤。
#   * JWT sub 在 app.py 层保证为字符串；这里只把 user_id 归一成字符串存储。
# ===================================================================
import logging as _sync_logging
import uuid as _sync_uuid

_sync_logger = _sync_logging.getLogger("zhz.sync")

# 契约 2.2 实体白名单：防止客户端推送任意 entity_type 污染旁路表
SYNC_ENTITY_TYPES = frozenset(
    {
        "record", "account", "category", "contact", "debt", "holding",
        "invest_platform", "recurring", "icon_setting", "setting", "theme",
    }
)
SYNC_OPS = frozenset({"upsert", "delete"})

_META_COLUMNS = (
    "entity_type", "entity_key", "local_id", "device_id",
    "rev", "updated_at", "op", "payload", "user_id",
)
_META_PUBLIC_COLUMNS = (
    "entity_type", "entity_key", "local_id", "device_id",
    "rev", "updated_at", "op", "payload",
)
_SYNC_RUNTIME_DEVICE_ID = ""


def _ensure_sync_schema(conn):
    """幂等建同步旁路表；绝不 ALTER 任何业务表。"""
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS sync_meta (
          entity_type TEXT NOT NULL,
          entity_key  TEXT NOT NULL,
          local_id    TEXT,
          device_id   TEXT NOT NULL,
          rev         INTEGER NOT NULL,
          updated_at  INTEGER NOT NULL,
          op          TEXT NOT NULL,
          payload     TEXT NOT NULL,
          user_id     TEXT NOT NULL DEFAULT '',
          PRIMARY KEY (entity_type, entity_key)
        )
        """
    )
    # v1.1：旧库已存在无 user_id 列的 sync_meta 时幂等补列（旁路表，不碰业务表）
    meta_cols = {row["name"] for row in conn.execute("PRAGMA table_info(sync_meta)")}
    if "user_id" not in meta_cols:
        conn.execute("ALTER TABLE sync_meta ADD COLUMN user_id TEXT NOT NULL DEFAULT ''")
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_sync_meta_updated ON sync_meta(updated_at)"
    )
    # user_id 隔离查询的旁路索引（不碰任何业务表索引）
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_sync_meta_user ON sync_meta(user_id, updated_at)"
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS sync_state (
          user_id      TEXT PRIMARY KEY,
          last_pull_at INTEGER NOT NULL DEFAULT 0,
          device_id    TEXT NOT NULL
        )
        """
    )


def init_sync_db():
    """幂等建同步表。app.py 启动时调用；隔离库测试脚本也可直接调用。"""
    conn = get_conn()
    try:
        with conn:
            _ensure_sync_schema(conn)
    finally:
        conn.close()


def _sync_cloud_device_id():
    """云端设备 ID（稳定、非硬编码）：env > .jwt_secret 派生 > 内存随机。"""
    override = (os.getenv("ZHZ_CLOUD_DEVICE_ID") or "").strip()
    if override:
        return override
    secret = (os.getenv("JWT_SECRET") or "").strip()
    if not secret:
        try:
            with open(
                Path(__file__).resolve().parent / ".jwt_secret", "r", encoding="utf-8"
            ) as fh:
                secret = fh.read().strip()
        except OSError:
            secret = ""
    if secret:
        digest = hashlib.sha256(secret.encode("utf-8")).hexdigest()[:32]
        return str(_sync_uuid.UUID(digest))
    global _SYNC_RUNTIME_DEVICE_ID
    if not _SYNC_RUNTIME_DEVICE_ID:
        _SYNC_RUNTIME_DEVICE_ID = str(_sync_uuid.uuid4())
    return _SYNC_RUNTIME_DEVICE_ID


def _sync_json(payload):
    if isinstance(payload, str):
        return payload
    try:
        return json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    except (TypeError, ValueError):
        return json.dumps(str(payload), ensure_ascii=False)


def _sync_entity_key(uid, local_id):
    """云端本地写操作产生的全局键：设备前缀 + 用户前缀 + 本地主键。

    客户端推送的 entity_key（device_id:local_id）由云端原样保存，不走这里。
    """
    return "%s:%s:%s" % (_sync_cloud_device_id(), _resolve_user_id(uid), local_id)


def _sync_row_payload(conn, table, where_sql, params):
    """读一行业务数据的完整 JSON（字段名=业务表列名）。table 仅来自代码常量。"""
    row = conn.execute(
        "SELECT * FROM %s WHERE %s" % (table, where_sql), params
    ).fetchone()
    if row is None:
        return None
    return {k: row[k] for k in row.keys()}


def _sync_insert_meta(conn, row):
    conn.execute(
        "INSERT INTO sync_meta (" + ",".join(_META_COLUMNS) + ") VALUES ("
        + ",".join("?" for _ in _META_COLUMNS) + ")",
        tuple(row[c] for c in _META_COLUMNS),
    )


def _sync_update_meta(conn, row):
    conn.execute(
        "UPDATE sync_meta SET local_id = ?, device_id = ?, rev = ?, updated_at = ?, "
        "op = ?, payload = ? WHERE entity_type = ? AND entity_key = ? AND user_id = ?",
        (
            row["local_id"], row["device_id"], row["rev"], row["updated_at"],
            row["op"], row["payload"],
            row["entity_type"], row["entity_key"], row["user_id"],
        ),
    )


def _sync_write_meta(
    conn, entity_type, entity_key, local_id, op, payload, user_id=None, device_id=None
):
    """在既有业务事务内写一条 sync_meta（写操作钩子）。

    钩子失败只记日志，绝不因同步元数据问题让业务写入回滚。
    """
    try:
        uid = str(_resolve_user_id(user_id))
        key = str(entity_key)
        existing = conn.execute(
            "SELECT rev FROM sync_meta WHERE entity_type = ? AND entity_key = ? "
            "AND user_id = ?",
            (entity_type, key, uid),
        ).fetchone()
        row = {
            "entity_type": entity_type,
            "entity_key": key,
            "local_id": None if local_id is None else str(local_id),
            "device_id": str(device_id or _sync_cloud_device_id()),
            "rev": (int(existing["rev"]) + 1) if existing is not None else 1,
            "updated_at": int(time.time() * 1000),
            "op": op if op in SYNC_OPS else "upsert",
            "payload": _sync_json(payload),
            "user_id": uid,
        }
        if existing is None:
            _sync_insert_meta(conn, row)
        else:
            _sync_update_meta(conn, row)
    except Exception:
        _sync_logger.warning(
            "sync_meta hook failed: %s / %s", entity_type, entity_key, exc_info=True
        )


def _sync_bulk_upsert(conn, entity_type, table, where_sql, params, local_id_column="id", uid=None):
    """为一批业务行写 upsert meta（旁路表，失败只记日志、不回滚业务）。

    用于级联改名/合并等会同时改动多行的旁路路径；table / where_sql / 列名
    均来自代码常量，不拼接任何用户输入。
    """
    try:
        owner = str(_resolve_user_id(uid)) if uid is not None else str(_uid())
        rows = conn.execute(
            "SELECT * FROM %s WHERE %s" % (table, where_sql), params
        ).fetchall()
        for row in rows:
            local_id = row[local_id_column] if local_id_column in row.keys() else None
            _sync_write_meta(
                conn,
                entity_type,
                _sync_entity_key(owner, local_id),
                str(local_id),
                "upsert",
                {k: row[k] for k in row.keys()},
                user_id=owner,
            )
    except Exception:
        _sync_logger.warning(
            "sync bulk upsert failed: %s/%s", entity_type, table, exc_info=True
        )


def _normalize_meta_row(raw, user_id):
    """校验并归一客户端推送的一行 sync_meta，返回 (行字典, 错误信息)。"""
    if not isinstance(raw, dict):
        return None, "changes 元素必须是 JSON 对象"
    entity_type = str(raw.get("entity_type") or "").strip()
    entity_key = str(raw.get("entity_key") or "").strip()
    if entity_type not in SYNC_ENTITY_TYPES:
        return None, "未知 entity_type: %s" % entity_type
    if not entity_key:
        return None, "entity_key 不能为空"
    try:
        rev = int(raw.get("rev"))
    except (TypeError, ValueError):
        return None, "rev 必须是整数"
    if rev < 0:
        return None, "rev 不能为负"
    op = str(raw.get("op") or "upsert").strip()
    if op not in SYNC_OPS:
        return None, "op 只能是 upsert / delete"
    payload = _sync_json(raw.get("payload"))
    try:
        payload_obj = json.loads(payload)
    except (TypeError, ValueError):
        payload_obj = None
    # 越权防护：归属必须与当前登录用户一致。
    # 优先取 payload.user_id；用户私有设置（app_settings）无该列时，
    # 按契约 v1.1 从 u{uid}_ 前缀的 key 解析归属。
    if isinstance(payload_obj, dict):
        p_uid = payload_obj.get("user_id")
        if p_uid is None:
            key_value = payload_obj.get("key")
            if isinstance(key_value, str):
                matched = re.match(r"^u(\d+)_", key_value)
                if matched:
                    p_uid = matched.group(1)
        if p_uid is not None and str(p_uid) != str(user_id):
            return None, "归属与登录用户不一致"
    try:
        updated_at = int(raw.get("updated_at"))
    except (TypeError, ValueError):
        updated_at = int(time.time() * 1000)
    local_id = raw.get("local_id")
    return {
        "entity_type": entity_type,
        "entity_key": entity_key,
        "local_id": None if local_id is None else str(local_id),
        "device_id": str(raw.get("device_id") or _sync_cloud_device_id()),
        "rev": rev,
        "updated_at": updated_at,
        "op": op,
        "payload": payload,
        "user_id": str(user_id),
    }, None


def _meta_public(row):
    """返回契约 2.1 定义的公开字段（不含内部隔离列 user_id）。"""
    data = {c: row[c] for c in _META_PUBLIC_COLUMNS}
    data["rev"] = int(data["rev"])
    data["updated_at"] = int(data["updated_at"])
    return data


def _ensure_sync_state(conn, uid, device_id=""):
    dev = str(device_id or _sync_cloud_device_id())
    row = conn.execute(
        "SELECT device_id FROM sync_state WHERE user_id = ?", (uid,)
    ).fetchone()
    if row is None:
        conn.execute(
            "INSERT INTO sync_state (user_id, last_pull_at, device_id) VALUES (?, 0, ?)",
            (uid, dev),
        )
    elif dev and row["device_id"] != dev:
        conn.execute(
            "UPDATE sync_state SET device_id = ? WHERE user_id = ?", (dev, uid)
        )


def sync_status(user_id):
    """契约 3.1：{server_time, last_change_at, device_id, pending_count}。"""
    uid = str(user_id)
    conn = get_conn()
    try:
        now = int(time.time() * 1000)
        change = conn.execute(
            "SELECT MAX(updated_at) AS m FROM sync_meta WHERE user_id = ?", (uid,)
        ).fetchone()
        last_change = int(change["m"] or 0)
        state = conn.execute(
            "SELECT last_pull_at, device_id FROM sync_state WHERE user_id = ?", (uid,)
        ).fetchone()
        last_pull = int(state["last_pull_at"] or 0) if state else 0
        device = (state["device_id"] if state else "") or _sync_cloud_device_id()
        pending = conn.execute(
            "SELECT COUNT(*) AS c FROM sync_meta WHERE user_id = ? AND updated_at > ?",
            (uid, last_pull),
        ).fetchone()["c"]
        return {
            "server_time": now,
            "last_change_at": last_change,
            "device_id": device,
            "pending_count": int(pending),
        }
    finally:
        conn.close()


def sync_pull(user_id, since=0, entity_types=None, limit=500, cursor=None):
    """契约 3.2：返回 updated_at > since 的该用户全部变更（升序、分页）。"""
    uid = str(user_id)
    try:
        since_ms = int(since)
    except (TypeError, ValueError):
        since_ms = 0
    try:
        page_size = max(1, min(int(limit or 500), 1000))
    except (TypeError, ValueError):
        page_size = 500

    conditions = ["user_id = ?", "updated_at > ?"]
    params = [uid, since_ms]
    if entity_types:
        types = [str(t) for t in entity_types if t in SYNC_ENTITY_TYPES]
        if types:
            conditions.append("entity_type IN (%s)" % ",".join("?" * len(types)))
            params.extend(types)
    if cursor:
        parts = str(cursor).split("|", 2)
        if len(parts) == 3:
            try:
                c_at = int(parts[0])
                c_type, c_key = parts[1], parts[2]
                conditions.append(
                    "(updated_at > ? OR (updated_at = ? AND "
                    "(entity_type > ? OR (entity_type = ? AND entity_key > ?))))"
                )
                params.extend([c_at, c_at, c_type, c_type, c_key])
            except ValueError:
                pass

    sql = (
        "SELECT " + ",".join(_META_PUBLIC_COLUMNS) + " FROM sync_meta WHERE "
        + " AND ".join(conditions)
        + " ORDER BY updated_at, entity_type, entity_key LIMIT ?"
    )
    params.append(page_size + 1)
    conn = get_conn()
    try:
        rows = conn.execute(sql, params).fetchall()
        has_more = len(rows) > page_size
        changes = [_meta_public(r) for r in rows[:page_size]]
        next_cursor = ""
        if changes and has_more:
            last = changes[-1]
            next_cursor = "%d|%s|%s" % (
                last["updated_at"], last["entity_type"], last["entity_key"]
            )
        return {
            "server_time": int(time.time() * 1000),
            "changes": changes,
            "has_more": has_more,
            "cursor": next_cursor,
        }
    finally:
        conn.close()


def sync_push(user_id, changes, device_id=""):
    """契约 3.3 + 第 4 节：增量合并不覆盖，rev 冲突记 conflict。"""
    uid = str(user_id)
    accepted, conflicts, invalid, id_map = [], [], [], []
    if not isinstance(changes, list):
        return {
            "accepted": [], "conflicts": [], "id_map": [],
            "invalid": ["changes 必须是数组"],
            "server_time": int(time.time() * 1000),
        }
    conn = get_conn()
    try:
        with conn:
            for raw in changes:
                row, err = _normalize_meta_row(raw, uid)
                if err:
                    invalid.append(err)
                    continue
                entity_type, key = row["entity_type"], row["entity_key"]
                existing = conn.execute(
                    "SELECT rev, payload, op, updated_at, device_id FROM sync_meta "
                    "WHERE entity_type = ? AND entity_key = ? AND user_id = ?",
                    (entity_type, key, uid),
                ).fetchone()
                if existing is None:
                    # 新增：直接插入，绝不覆盖
                    _sync_insert_meta(conn, row)
                    accepted.append(key)
                    # v1.1：云端不落业务表，沿用客户端 local_id 作为映射结果，
                    # 保证多设备新增的 local_id 不互相覆盖。
                    id_map.append(
                        {
                            "entity_key": key,
                            "remote_local_id": row["local_id"] or key.rsplit(":", 1)[-1],
                        }
                    )
                    continue
                old_rev = int(existing["rev"])
                if row["rev"] > old_rev:
                    # 编辑 / 删除墓碑：本地 rev 更大 → 回写云端
                    _sync_update_meta(conn, row)
                    accepted.append(key)
                elif row["rev"] == old_rev and row["payload"] != existing["payload"]:
                    # rev 相同但内容不同：冲突，不覆盖，交用户裁决
                    # v1.1 补充5：固定 10 字段，供冲突弹窗显示双方时间戳与内容摘要
                    conflicts.append(
                        {
                            "entity_type": entity_type,
                            "entity_key": key,
                            "local_rev": row["rev"],
                            "remote_rev": old_rev,
                            "local_updated_at": row["updated_at"],
                            "remote_updated_at": int(existing["updated_at"]),
                            "local_device_id": row["device_id"],
                            "remote_device_id": existing["device_id"],
                            "local_payload": row["payload"],
                            "remote_payload": existing["payload"],
                        }
                    )
                else:
                    # rev 相同且 payload 相同（重复推送）或 rev 更小：幂等去重，不覆盖
                    accepted.append(key)
        with conn:
            _ensure_sync_state(conn, uid, device_id)
        return {
            "accepted": accepted,
            "conflicts": conflicts,
            "id_map": id_map,
            "invalid": invalid,
            "server_time": int(time.time() * 1000),
        }
    finally:
        conn.close()


def sync_resolve(user_id, resolutions):
    """契约 3.4：用户选 local / remote / merge 后写入最终版本。"""
    uid = str(user_id)
    resolved, skipped = [], []
    if not isinstance(resolutions, list):
        return {
            "resolved": [], "skipped": ["resolutions 必须是数组"],
            "server_time": int(time.time() * 1000),
        }
    conn = get_conn()
    try:
        with conn:
            for item in resolutions:
                if not isinstance(item, dict):
                    skipped.append("元素必须是 JSON 对象")
                    continue
                key = str(item.get("entity_key") or "").strip()
                choice = str(item.get("choice") or "").strip()
                if not key or choice not in ("local", "remote", "merge"):
                    skipped.append(key or "空 entity_key")
                    continue
                row = conn.execute(
                    "SELECT rev FROM sync_meta WHERE entity_key = ? AND user_id = ?",
                    (key, uid),
                ).fetchone()
                if row is None:
                    skipped.append(key)
                    continue
                if choice == "remote":
                    # 保留云端版本，不写库
                    resolved.append(key)
                    continue
                if "payload" not in item or item.get("payload") is None:
                    skipped.append(key)
                    continue
                payload = _sync_json(item.get("payload"))
                try:
                    payload_obj = json.loads(payload)
                except (TypeError, ValueError):
                    payload_obj = None
                candidate_rev = 0
                if isinstance(payload_obj, dict):
                    try:
                        candidate_rev = int(payload_obj.get("rev", 0))
                    except (TypeError, ValueError):
                        candidate_rev = 0
                try:
                    candidate_rev = max(candidate_rev, int(item.get("rev", 0)))
                except (TypeError, ValueError):
                    pass
                # v1.2：若选中的是删除墓碑，保持 op=delete 语义并提升 rev，
                # 绝不能因为 resolve 把墓碑变成 upsert。
                op = str(item.get("op") or "")
                if not op and isinstance(payload_obj, dict):
                    op = str(payload_obj.get("op") or "")
                if op not in SYNC_OPS:
                    op = "upsert"
                conn.execute(
                    "UPDATE sync_meta SET payload = ?, rev = ?, updated_at = ?, "
                    "op = ?, device_id = ? WHERE entity_key = ? AND user_id = ?",
                    (
                        payload,
                        max(int(row["rev"] or 0), candidate_rev) + 1,
                        int(time.time() * 1000),
                        op,
                        str(item.get("device_id") or _sync_cloud_device_id()),
                        key,
                        uid,
                    ),
                )
                resolved.append(key)
        return {
            "resolved": resolved,
            "skipped": skipped,
            "server_time": int(time.time() * 1000),
        }
    finally:
        conn.close()


# ==========================================================================================
# v0.16 Phase 2：竞品功能对齐的数据层
#   （标签 / 预算 / 分账 / 分期 / 退款 / 合并 / 首页卡片偏好）
# ==========================================================================================
#
# 本节按 temp/apk-reverse/Phase2-落地契约.md 第三节实现，全部代码**只追加在文件末尾**，
# 不改任何既有函数、不碰 records / accounts / categories 等既有表（init_db 里只加了一行调用）。
#
# 四条硬约束（违反即返工）：
#   1. **records 表零改动**：6 项功能的新数据全部落在下面 7 张独立新表里，records 不加列、
#      不改列、不改索引。分期 / 退款 / 合并只存「展示标记」，**不参与任何既有统计口径**
#      （get_statistics / 近 7 天 / 图表聚合一行都没动，统计口径增强留给后续迭代）。
#   2. **禁 create_all()**：只用 CREATE TABLE / CREATE INDEX IF NOT EXISTS +
#      schema_migrations 标记 `phase2_mutong_v1`，与 _migrate_v0153_new_categories 同款增量迁移。
#   3. **多用户隔离**：每张新表都有 user_id 且建索引，每条 SQL 都强制 WHERE user_id = ?；
#      跨用户取不到 = 取不到（返回 None / False / []，或抛 Phase2NotFoundError）。
#   4. 索引与表名严格沿用契约，避免前后端 / QA 对不上。
#
# 约定：
#   * 时间字段统一 "YYYY-MM-DD HH:MM:SS"（复用既有 _feedback_now），金额统一 round(x, 2)；
#   * 业务校验失败抛 RecordError（既有约定，路由转 400），"不存在 / 越权" 抛
#     Phase2NotFoundError（RecordError 的子类，路由可直接当 404 处理，只 catch
#     RecordError 也能退化成 400，不丢兜底）；
#   * 短字符串列一律 VARCHAR(n) 而不是 TEXT：MySQL 8.0 的 TEXT 不接受字面量默认值，
#     而 get_conn() 在配了 DB_URI 时会走 db_compat 方言层，VARCHAR 才能双引擎一致。

PHASE2_MIGRATION_KEY = "phase2_mutong_v1"

# 标签
PHASE2_TAG_DEFAULT_COLOR = "#5b8def"
PHASE2_TAG_NAME_MAX = 20
PHASE2_TAG_COLOR_RE = re.compile(r"^#[0-9a-fA-F]{3}(?:[0-9a-fA-F]{3})?$")

# 预算：scope 只认 total（总额）/ category（分类）
BUDGET_SCOPES = ("total", "category")
PHASE2_PERIOD_RE = re.compile(r"^(\d{4})-(0[1-9]|1[0-2])$")

# 分账金额守恒容差（契约第六节：members 之和 = 账单 amount，误差 ≤ 0.01）
PHASE2_AMOUNT_EPS = 0.01

# 首页卡片偏好：复用 app_settings，不新建表。
# key = "home_cards_layout:<uid>"，value = JSON 列表 [{id, visible, order}, ...]。
# **必须带 uid 后缀**：app_settings 只有 key/value 两列、没有 user_id 列，用全局单 key
# 会把 A 用户拖出来的顺序窜到 B 用户身上，直接击穿多用户隔离红线。
# 读的时候兼容一次裸 key "home_cards_layout"（只读兼容，写入永远写带 uid 的 key）。
HOME_CARDS_SETTING_KEY = "home_cards_layout"

# 卡片 id ↔ 首页 DOM 对应关系（前端据此找节点，建议用 data-card-id 属性挂上）：
#   hero     → #home-hero-card       本月支出主卡
#   budget   → #home-budget-card     预算卡
#   charts   → #home-charts-panel    近 7 天趋势
#   recent   → #home-recent-panel    最近账单
#   records  → #home-records-panel   本月账单列表
#   calendar → #home-calendar-panel  日历
DEFAULT_HOME_CARDS = (
    {"id": "hero", "visible": True, "order": 0},
    {"id": "recent", "visible": True, "order": 1},
    {"id": "budget", "visible": True, "order": 2},
    {"id": "charts", "visible": True, "order": 3},
    {"id": "records", "visible": True, "order": 4},
    {"id": "calendar", "visible": True, "order": 5},
)
HOME_CARD_IDS = tuple(card["id"] for card in DEFAULT_HOME_CARDS)

# 本进程是否已跑过 Phase 2 建表（首次调用兜底自愈，之后只做一次 bool 判断）
_PHASE2_TABLES_READY = False


class Phase2NotFoundError(RecordError):
    """「账单不存在 / 不属于当前用户」这类查不到的情况。

    继承 RecordError：路由哪怕只 `except RecordError` 也能拿到 400，
    想区分 404 时单独 `except database.Phase2NotFoundError` 即可。
    """


# ---------------- 小工具（一律不抛奇怪异常，脏值走默认值或 RecordError） ----------------


def _phase2_int(value, default=0):
    """宽松取整数：None / 空串 / 脏值回落 default，绝不抛异常。"""
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


def _phase2_bool(value):
    """宽松取布尔：兼容 True / 1 / "1" / "true" / "yes"（前端 JSON 两种都可能传）。"""
    if isinstance(value, str):
        return value.strip().lower() in ("1", "true", "yes", "y", "on")
    return bool(value)


def _phase2_money(value, field="金额", allow_zero=True):
    """把金额洗成两位小数；非法值 / 负数直接抛 RecordError（路由转 400）。"""
    try:
        amount = round(float(value), 2)
    except (TypeError, ValueError):
        raise RecordError("%s必须是数字" % field)
    if amount != amount:  # NaN 自比不等，防住 float("nan")
        raise RecordError("%s必须是数字" % field)
    if amount < 0:
        raise RecordError("%s不能为负数" % field)
    if not allow_zero and amount <= 0:
        raise RecordError("%s必须大于 0" % field)
    return amount


def _phase2_period(period=None):
    """把 period 归一成 YYYY-MM。空值取当月；脏值抛 RecordError（写接口必须严格）。"""
    text = "" if period is None else str(period).strip()
    if not text:
        return datetime.datetime.now().strftime("%Y-%m")
    if not PHASE2_PERIOD_RE.match(text):
        raise RecordError("period 必须是 YYYY-MM 格式（例如 2026-10）")
    return text


def _phase2_id_list(values):
    """把前端传来的 id 列表洗成「正整数 + 去重 + 保序」的 list，脏值静默丢弃。"""
    if values is None:
        return []
    if isinstance(values, (int, float, str)):
        values = [values]
    cleaned = []
    for item in values:
        value = _phase2_int(item, 0)
        if value > 0 and value not in cleaned:
            cleaned.append(value)
    return cleaned


def _phase2_color(color):
    """颜色只接受 #rgb / #rrggbb，其他一律回落默认蓝（不报错，前端不必处理异常）。"""
    text = "" if color is None else str(color).strip()
    return text if PHASE2_TAG_COLOR_RE.match(text) else PHASE2_TAG_DEFAULT_COLOR


def _phase2_exec_ddl(conn, sql):
    """执行一条幂等 DDL。

    为什么要有这层：SQLite 支持 `CREATE INDEX IF NOT EXISTS`，但 MySQL 不支持
    （db_compat 的方言层会把 IF NOT EXISTS 剥掉），重复启动时索引已存在会报 1061。
    这里只吞「已存在 / 重名」这一类错误，其余错误照抛，绝不吃掉真正的建表失败。
    """
    try:
        conn.execute(sql)
    except Exception as exc:  # noqa: BLE001 - 只对「已存在」放行
        message = str(exc).lower()
        if "exist" in message or "duplicate" in message:
            return
        raise


def _phase2_invalidate_caches():
    """写操作后清统计缓存（契约第一节第 4 条）。

    本期退款 / 分期 / 合并**不进统计口径**，理论上不清也不会算错；但标签、分账
    会改变账单的展示形态，清一次是零成本的保险。cache_ext 缺失或未初始化时静默跳过。
    """
    try:
        import cache_ext

        cache_ext.invalidate_record_caches()
    except Exception:  # noqa: BLE001 - 缓存层不可用绝不影响写库
        return


def _phase2_record_amount(conn, uid, record_id):
    """取账单金额（同时完成「存在 + 属于本用户 + 未删除」三重校验）。

    返回 None 表示这笔账单压根不属于当前用户（或已删），调用方一律转 NotFound。
    **只读 records，绝不写。**
    """
    row = conn.execute(
        "SELECT amount FROM records WHERE id = ? AND user_id = ? AND deleted_at IS NULL",
        (int(record_id), int(uid)),
    ).fetchone()
    if row is None:
        return None
    try:
        return round(float(row["amount"] or 0), 2)
    except (TypeError, ValueError):
        return 0.0


def _phase2_ready(conn):
    """进程内只跑一次建表；之后每次调用只是一个 bool 判断（不产生 DDL 开销）。"""
    global _PHASE2_TABLES_READY
    if _PHASE2_TABLES_READY:
        return
    ensure_phase2_tables(conn)
    _PHASE2_TABLES_READY = True


# ---------------- 迁移：ensure_phase2_tables ----------------


def ensure_phase2_tables(conn):
    """幂等建 Phase 2 的 7 张新表 + 索引，并写迁移标记 phase2_mutong_v1。

    * 只用 CREATE TABLE / CREATE INDEX **IF NOT EXISTS**，不 ALTER、不 DROP、不重建；
    * 不碰 records：本节没有任何一条 SQL 指向 records 的结构（只有 SELECT 金额的读）；
    * 反复调用零副作用（既能当启动迁移，也能当自愈：表被误删重启即补回）。
    """
    _phase2_exec_ddl(
        conn,
        "CREATE TABLE IF NOT EXISTS schema_migrations ("
        "  name TEXT PRIMARY KEY, applied_at TEXT DEFAULT CURRENT_TIMESTAMP)",
    )

    statements = [
        # ---- 标签：软删除，deleted_at 非空即视为已删 ----------------
        """
        CREATE TABLE IF NOT EXISTS tags (
            id         INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id    INTEGER NOT NULL,
            name       TEXT    NOT NULL,
            color      VARCHAR(32) NOT NULL DEFAULT '#5b8def',
            created_at VARCHAR(32) NOT NULL DEFAULT '',
            updated_at VARCHAR(32) NOT NULL DEFAULT '',
            deleted_at VARCHAR(32)
        )
        """,
        "CREATE INDEX IF NOT EXISTS idx_tags_user ON tags(user_id)",
        # ---- 账单 ↔ 标签：多对多关系表（打标 = 先清后插，天然幂等） ----
        """
        CREATE TABLE IF NOT EXISTS bill_tag_rel (
            id         INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id    INTEGER NOT NULL,
            record_id  INTEGER NOT NULL,
            tag_id     INTEGER NOT NULL,
            created_at VARCHAR(32) NOT NULL DEFAULT ''
        )
        """,
        "CREATE INDEX IF NOT EXISTS idx_bill_tag_user ON bill_tag_rel(user_id, record_id)",
        "CREATE INDEX IF NOT EXISTS idx_bill_tag_tag ON bill_tag_rel(user_id, tag_id)",
        # 同一账单同一标签只允许一条，重复打标不会堆垃圾（契约外的加法，纯防呆）
        "CREATE UNIQUE INDEX IF NOT EXISTS uq_bill_tag_rel "
        "ON bill_tag_rel(user_id, record_id, tag_id)",
        # ---- 账单 ↔ 分账成员：amount 是「该成员承担多少」，不是账单金额拆分冗余 ----
        """
        CREATE TABLE IF NOT EXISTS bill_member_rel (
            id          INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id     INTEGER NOT NULL,
            record_id   INTEGER NOT NULL,
            contact_id  INTEGER,
            member_name TEXT,
            amount      REAL    NOT NULL DEFAULT 0,
            is_payer    INTEGER NOT NULL DEFAULT 0,
            created_at  VARCHAR(32) NOT NULL DEFAULT ''
        )
        """,
        "CREATE INDEX IF NOT EXISTS idx_bill_member_user ON bill_member_rel(user_id, record_id)",
        # ---- 预算：scope=total 时 category_id 为 NULL；按 (user, period) 取整月预算 ----
        """
        CREATE TABLE IF NOT EXISTS budgets (
            id          INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id     INTEGER NOT NULL,
            scope       VARCHAR(16) NOT NULL,
            category_id INTEGER,
            period      VARCHAR(16) NOT NULL,
            amount      REAL    NOT NULL,
            created_at  VARCHAR(32) NOT NULL DEFAULT '',
            updated_at  VARCHAR(32) NOT NULL DEFAULT ''
        )
        """,
        "CREATE INDEX IF NOT EXISTS idx_budgets_user_period ON budgets(user_id, period)",
        # ---- 分期：一笔账单最多一条分期配置（只展示，不进统计） ----
        """
        CREATE TABLE IF NOT EXISTS record_installments (
            id             INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id        INTEGER NOT NULL,
            record_id      INTEGER NOT NULL,
            total_periods  INTEGER NOT NULL DEFAULT 0,
            paid_periods   INTEGER NOT NULL DEFAULT 0,
            monthly_amount REAL    NOT NULL DEFAULT 0,
            created_at     VARCHAR(32) NOT NULL DEFAULT '',
            updated_at     VARCHAR(32) NOT NULL DEFAULT ''
        )
        """,
        "CREATE INDEX IF NOT EXISTS idx_inst_user ON record_installments(user_id, record_id)",
        # ---- 退款：一笔账单最多一条退款记录（只展示，不进统计） ----
        """
        CREATE TABLE IF NOT EXISTS record_refunds (
            id            INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id       INTEGER NOT NULL,
            record_id     INTEGER NOT NULL,
            refund_amount REAL    NOT NULL DEFAULT 0,
            refund_date   VARCHAR(32) NOT NULL DEFAULT '',
            created_at    VARCHAR(32) NOT NULL DEFAULT '',
            updated_at    VARCHAR(32) NOT NULL DEFAULT ''
        )
        """,
        "CREATE INDEX IF NOT EXISTS idx_refund_user ON record_refunds(user_id, record_id)",
        # ---- 合并：group_id 把多笔账单串成一组；一笔账单最多属于一个组 ----
        """
        CREATE TABLE IF NOT EXISTS record_combine (
            id         INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id    INTEGER NOT NULL,
            group_id   VARCHAR(64) NOT NULL,
            record_id  INTEGER NOT NULL,
            created_at VARCHAR(32) NOT NULL DEFAULT ''
        )
        """,
        "CREATE INDEX IF NOT EXISTS idx_combine_user ON record_combine(user_id, group_id)",
        # 反查「这笔账单在哪个组」要走 (user_id, record_id)，单独补一条
        "CREATE INDEX IF NOT EXISTS idx_combine_record ON record_combine(user_id, record_id)",
    ]
    for ddl in statements:
        _phase2_exec_ddl(conn, ddl)

    applied = conn.execute(
        "SELECT 1 FROM schema_migrations WHERE name = ?", (PHASE2_MIGRATION_KEY,)
    ).fetchone()
    conn.execute(
        "INSERT OR REPLACE INTO schema_migrations (name) VALUES (?)", (PHASE2_MIGRATION_KEY,)
    )
    # ensure 可能被独立调用（不经 init_db 的 with conn:），这里显式提交一次，
    # 避免「建了表但标记没落库」；重复 commit 无副作用。
    try:
        conn.commit()
    except Exception:  # noqa: BLE001 - 连接不支持 commit 时交给上层事务
        pass
    if applied is None:
        print("[v0.16] Phase2 新表已就绪（标签/预算/分账/分期/退款/合并，标记 %s）"
              % PHASE2_MIGRATION_KEY, flush=True)
    return True


# ---------------- 标签（多对多） ----------------


def list_tags(user_id=None):
    """当前用户全部**未删除**标签：[{id, name, color}]，按创建顺序。"""
    uid = _resolve_user_id(user_id)
    conn = get_conn()
    try:
        _phase2_ready(conn)
        rows = conn.execute(
            "SELECT id, name, color FROM tags "
            " WHERE user_id = ? AND deleted_at IS NULL "
            " ORDER BY id",
            (uid,),
        ).fetchall()
        return [
            {
                "id": int(row["id"]),
                "name": row["name"] or "",
                "color": row["color"] or PHASE2_TAG_DEFAULT_COLOR,
            }
            for row in rows
        ]
    finally:
        conn.close()


def get_tag(user_id, tag_id):
    """按 id 取一个未删除标签；取不到（含跨用户）返回 None。"""
    uid = _resolve_user_id(user_id)
    conn = get_conn()
    try:
        _phase2_ready(conn)
        row = conn.execute(
            "SELECT id, name, color FROM tags "
            " WHERE id = ? AND user_id = ? AND deleted_at IS NULL",
            (_phase2_int(tag_id, 0), uid),
        ).fetchone()
        if row is None:
            return None
        return {
            "id": int(row["id"]),
            "name": row["name"] or "",
            "color": row["color"] or PHASE2_TAG_DEFAULT_COLOR,
        }
    finally:
        conn.close()


def create_tag(user_id, name, color=PHASE2_TAG_DEFAULT_COLOR):
    """新建标签。名称为空 / 超长 / 与未删除标签重名 → RecordError（路由转 400）。"""
    uid = _resolve_user_id(user_id)
    text = "" if name is None else str(name).strip()
    if not text:
        raise RecordError("标签名不能为空")
    if len(text) > PHASE2_TAG_NAME_MAX:
        raise RecordError("标签名最多 %d 个字" % PHASE2_TAG_NAME_MAX)
    color = _phase2_color(color)

    conn = get_conn()
    try:
        _phase2_ready(conn)
        with conn:
            exists = conn.execute(
                "SELECT id FROM tags WHERE user_id = ? AND name = ? AND deleted_at IS NULL",
                (uid, text),
            ).fetchone()
            if exists is not None:
                raise RecordError("标签「%s」已存在" % text)
            now = _feedback_now()
            cursor = conn.execute(
                "INSERT INTO tags (user_id, name, color, created_at, updated_at) "
                "VALUES (?, ?, ?, ?, ?)",
                (uid, text, color, now, now),
            )
            tag_id = cursor.lastrowid
        return {"id": int(tag_id), "name": text, "color": color}
    finally:
        conn.close()


def update_tag(user_id, tag_id, name=None, color=None):
    """改标签名 / 颜色，返回改后的字典；标签不存在或不属于当前用户返回 None。"""
    uid = _resolve_user_id(user_id)
    tid = _phase2_int(tag_id, 0)
    current = get_tag(uid, tid)
    if current is None:
        return None

    new_name = current["name"]
    if name is not None:
        new_name = str(name).strip()
        if not new_name:
            raise RecordError("标签名不能为空")
        if len(new_name) > PHASE2_TAG_NAME_MAX:
            raise RecordError("标签名最多 %d 个字" % PHASE2_TAG_NAME_MAX)
    new_color = current["color"] if color is None else _phase2_color(color)

    conn = get_conn()
    try:
        _phase2_ready(conn)
        with conn:
            if new_name != current["name"]:
                dup = conn.execute(
                    "SELECT id FROM tags WHERE user_id = ? AND name = ? "
                    "  AND deleted_at IS NULL AND id <> ?",
                    (uid, new_name, tid),
                ).fetchone()
                if dup is not None:
                    raise RecordError("标签「%s」已存在" % new_name)
            conn.execute(
                "UPDATE tags SET name = ?, color = ?, updated_at = ? "
                " WHERE id = ? AND user_id = ? AND deleted_at IS NULL",
                (new_name, new_color, _feedback_now(), tid, uid),
            )
        return {"id": tid, "name": new_name, "color": new_color}
    finally:
        conn.close()


def delete_tag(user_id, tag_id):
    """软删标签（写 deleted_at），同时清掉它的打标关系。

    **账单一条都不动**：删标签只是让标记失效，records 里的金额 / 分类 / 归属全不变，
    这是契约第四节「删标签不丢账」的落点。关系行硬删是为了不让孤儿关系无限堆积
    （标签是软删，重建同名标签是新 id，旧关系永远复活不了）。
    """
    uid = _resolve_user_id(user_id)
    tid = _phase2_int(tag_id, 0)
    if tid <= 0:
        return False
    conn = get_conn()
    try:
        _phase2_ready(conn)
        with conn:
            now = _feedback_now()
            cursor = conn.execute(
                "UPDATE tags SET deleted_at = ?, updated_at = ? "
                " WHERE id = ? AND user_id = ? AND deleted_at IS NULL",
                (now, now, tid, uid),
            )
            deleted = cursor.rowcount > 0
            if deleted:
                conn.execute(
                    "DELETE FROM bill_tag_rel WHERE user_id = ? AND tag_id = ?", (uid, tid)
                )
        return deleted
    finally:
        conn.close()


def set_record_tags(user_id, record_id, tag_ids):
    """给账单重设标签（先清后插，天然幂等），返回实际生效的 tag_id 列表。

    * 账单不存在 / 不属于当前用户 → Phase2NotFoundError（路由可转 404）；
    * tag_ids 里不存在 / 不属于当前用户 / 已软删的标签直接丢弃（不报错，避免脏 id 打断整次保存）；
    * 传空列表 = 清空该账单的全部标签。
    """
    uid = _resolve_user_id(user_id)
    rid = _phase2_int(record_id, 0)
    if rid <= 0:
        raise RecordError("账单 id 不合法")
    wanted = _phase2_id_list(tag_ids)

    conn = get_conn()
    try:
        _phase2_ready(conn)
        if _phase2_record_amount(conn, uid, rid) is None:
            raise Phase2NotFoundError("账单不存在")
        applied = []
        with conn:
            if wanted:
                marks = ",".join("?" * len(wanted))
                rows = conn.execute(
                    "SELECT id FROM tags WHERE user_id = ? AND deleted_at IS NULL "
                    "  AND id IN (%s)" % marks,
                    tuple([uid] + wanted),
                ).fetchall()
                applied = sorted(int(row["id"]) for row in rows)
            conn.execute(
                "DELETE FROM bill_tag_rel WHERE user_id = ? AND record_id = ?", (uid, rid)
            )
            now = _feedback_now()
            for tid in applied:
                conn.execute(
                    "INSERT INTO bill_tag_rel (user_id, record_id, tag_id, created_at) "
                    "VALUES (?, ?, ?, ?)",
                    (uid, rid, tid, now),
                )
        _phase2_invalidate_caches()
        return applied
    finally:
        conn.close()


def get_record_tags(user_id, record_id):
    """某账单身上的标签：[{id, name, color}]，按标签 id 升序。"""
    uid = _resolve_user_id(user_id)
    rid = _phase2_int(record_id, 0)
    if rid <= 0:
        return []
    conn = get_conn()
    try:
        _phase2_ready(conn)
        rows = conn.execute(
            "SELECT t.id AS id, t.name AS name, t.color AS color "
            "  FROM bill_tag_rel r "
            "  JOIN tags t ON t.id = r.tag_id AND t.user_id = r.user_id "
            " WHERE r.user_id = ? AND r.record_id = ? AND t.deleted_at IS NULL "
            " ORDER BY t.id",
            (uid, rid),
        ).fetchall()
        return [
            {
                "id": int(row["id"]),
                "name": row["name"] or "",
                "color": row["color"] or PHASE2_TAG_DEFAULT_COLOR,
            }
            for row in rows
        ]
    finally:
        conn.close()


def list_record_ids_by_tag(user_id, tag_id):
    """按标签筛账单 id（只返回**未删除且属于当前用户**的账单），账单页筛选用。"""
    uid = _resolve_user_id(user_id)
    tid = _phase2_int(tag_id, 0)
    if tid <= 0:
        return []
    conn = get_conn()
    try:
        _phase2_ready(conn)
        rows = conn.execute(
            "SELECT r.record_id AS record_id "
            "  FROM bill_tag_rel r "
            "  JOIN tags t ON t.id = r.tag_id AND t.user_id = r.user_id "
            "  JOIN records rec ON rec.id = r.record_id AND rec.user_id = r.user_id "
            " WHERE r.user_id = ? AND r.tag_id = ? "
            "   AND t.deleted_at IS NULL AND rec.deleted_at IS NULL "
            " ORDER BY r.record_id",
            (uid, tid),
        ).fetchall()
        return [int(row["record_id"]) for row in rows]
    finally:
        conn.close()


# ---------------- 预算 ----------------


def _row_to_budget(row):
    """budgets 一行 → 前端字典（category_name 由 LEFT JOIN 带出，缺列时给空串）。"""
    keys = row.keys()
    return {
        "id": int(row["id"]),
        "scope": row["scope"] or "total",
        "category_id": _phase2_int(row["category_id"], 0) or None,
        "category_name": (row["category_name"] or "") if "category_name" in keys else "",
        "period": row["period"] or "",
        "amount": round(float(row["amount"] or 0), 2),
        "created_at": (row["created_at"] or "") if "created_at" in keys else "",
        "updated_at": (row["updated_at"] or "") if "updated_at" in keys else "",
    }


def list_budgets(user_id=None, period=None):
    """某月全部预算（total + 各分类）。period 省略时取当月。"""
    uid = _resolve_user_id(user_id)
    period = _phase2_period(period)
    conn = get_conn()
    try:
        _phase2_ready(conn)
        rows = conn.execute(
            "SELECT b.id, b.scope, b.category_id, b.period, b.amount, "
            "       b.created_at, b.updated_at, COALESCE(c.name, '') AS category_name "
            "  FROM budgets b "
            "  LEFT JOIN categories c ON c.id = b.category_id AND c.user_id = b.user_id "
            " WHERE b.user_id = ? AND b.period = ? "
            " ORDER BY CASE WHEN b.scope = 'total' THEN 0 ELSE 1 END, b.id",
            (uid, period),
        ).fetchall()
        return [_row_to_budget(row) for row in rows]
    finally:
        conn.close()


def get_budget(user_id, budget_id):
    """按 id 取一条预算；跨用户 / 不存在返回 None。"""
    uid = _resolve_user_id(user_id)
    conn = get_conn()
    try:
        _phase2_ready(conn)
        row = conn.execute(
            "SELECT b.id, b.scope, b.category_id, b.period, b.amount, "
            "       b.created_at, b.updated_at, COALESCE(c.name, '') AS category_name "
            "  FROM budgets b "
            "  LEFT JOIN categories c ON c.id = b.category_id AND c.user_id = b.user_id "
            " WHERE b.id = ? AND b.user_id = ?",
            (_phase2_int(budget_id, 0), uid),
        ).fetchone()
        return _row_to_budget(row) if row is not None else None
    finally:
        conn.close()


def upsert_budget(user_id, scope, category_id, period, amount):
    """新增或更新预算（按 user + scope + category + period 定位），返回预算字典。

    * scope 只认 total / category，其他值 RecordError；
    * scope=total 时 category_id 强制清空（总额预算不挂分类）；
    * scope=category 时 category_id 必填且必须属于当前用户；
    * amount 必须 > 0；period 必须 YYYY-MM。
    """
    uid = _resolve_user_id(user_id)
    scope = "" if scope is None else str(scope).strip().lower()
    if scope not in BUDGET_SCOPES:
        raise RecordError("scope 只能是 %s" % " / ".join(BUDGET_SCOPES))
    period = _phase2_period(period)
    money = _phase2_money(amount, "预算金额", allow_zero=False)

    cid = None
    if scope == "category":
        cid = _phase2_int(category_id, 0)
        if cid <= 0:
            raise RecordError("分类预算必须指定 category_id")

    conn = get_conn()
    try:
        _phase2_ready(conn)
        if cid is not None:
            owned = conn.execute(
                "SELECT 1 FROM categories WHERE id = ? AND user_id = ?", (cid, uid)
            ).fetchone()
            if owned is None:
                raise RecordError("分类 %s 不存在" % cid)
        now = _feedback_now()
        with conn:
            row = conn.execute(
                "SELECT id FROM budgets WHERE user_id = ? AND period = ? AND scope = ? "
                "  AND COALESCE(category_id, 0) = COALESCE(?, 0)",
                (uid, period, scope, cid),
            ).fetchone()
            if row is not None:
                budget_id = int(row["id"])
                conn.execute(
                    "UPDATE budgets SET amount = ?, updated_at = ? WHERE id = ? AND user_id = ?",
                    (money, now, budget_id, uid),
                )
            else:
                cursor = conn.execute(
                    "INSERT INTO budgets "
                    "  (user_id, scope, category_id, period, amount, created_at, updated_at) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?)",
                    (uid, scope, cid, period, money, now, now),
                )
                budget_id = int(cursor.lastrowid)
        return get_budget(uid, budget_id)
    finally:
        conn.close()


def delete_budget(user_id, budget_id):
    """硬删一条预算（预算只是配置，不涉及账目，不需要软删），返回是否删到。"""
    uid = _resolve_user_id(user_id)
    bid = _phase2_int(budget_id, 0)
    if bid <= 0:
        return False
    conn = get_conn()
    try:
        _phase2_ready(conn)
        with conn:
            cursor = conn.execute(
                "DELETE FROM budgets WHERE id = ? AND user_id = ?", (bid, uid)
            )
        return cursor.rowcount > 0
    finally:
        conn.close()


def budget_status(user_id=None, period=None):
    """某月的预算执行情况（只读聚合 records，**绝不写 records**）。

    返回：
        {
          "period": "2026-10",
          "total": {"amount", "used", "remaining", "pct", "has_budget"},
          "categories": [{"category_id", "name", "amount", "used", "remaining", "pct", "over"}],
          "unbudgeted_used": 未纳入分类预算的支出合计
        }
    口径说明：
        * used 只算「本月 + 未删除 + type='expense'」的账单，与既有统计口径的支出含义一致；
        * remaining 如实相减，超支为负数（前端进度条自行封顶到 100%），不做截断；
        * pct 四舍五入到 1 位小数，预算金额为 0 时固定 0。
    """
    uid = _resolve_user_id(user_id)
    period = _phase2_period(period)
    prefix = period + "%"

    conn = get_conn()
    try:
        _phase2_ready(conn)
        total_used = round(
            float(
                conn.execute(
                    "SELECT COALESCE(SUM(amount), 0) AS used FROM records "
                    " WHERE user_id = ? AND type = 'expense' AND deleted_at IS NULL "
                    "   AND date LIKE ? "
                    "   AND (exclude_from_stats IS NULL OR exclude_from_stats = 0)",
                    (uid, prefix),
                ).fetchone()["used"]
                or 0
            ),
            2,
        )

        # 分类维度的支出：优先按 category_id 聚合；category_id 为空的老数据按分类名兜底归位
        used_by_cid = {}
        used_by_name = {}
        for row in conn.execute(
            "SELECT COALESCE(category_id, 0) AS cid, COALESCE(category, '') AS cname, "
            "       COALESCE(SUM(amount), 0) AS used "
            "  FROM records "
            " WHERE user_id = ? AND type = 'expense' AND deleted_at IS NULL AND date LIKE ? "
            "   AND (exclude_from_stats IS NULL OR exclude_from_stats = 0) "
            " GROUP BY COALESCE(category_id, 0), COALESCE(category, '')",
            (uid, prefix),
        ).fetchall():
            used = round(float(row["used"] or 0), 2)
            cid = _phase2_int(row["cid"], 0)
            if cid > 0:
                used_by_cid[cid] = round(used_by_cid.get(cid, 0.0) + used, 2)
            else:
                name = (row["cname"] or "").strip()
                if name:
                    used_by_name[name] = round(used_by_name.get(name, 0.0) + used, 2)

        name_to_cid = {}
        for row in conn.execute(
            "SELECT id, name FROM categories WHERE user_id = ? ORDER BY id", (uid,)
        ).fetchall():
            name_to_cid.setdefault(row["name"], int(row["id"]))

        def _used_of(cid, name):
            """分类已用金额：category_id 命中的 + 老数据（category_id 为空）按分类名归位的。

            两个桶天然互斥（cid>0 的行只进 used_by_cid，cid=0 的行只进 used_by_name），
            相加不会重复计数；这样 v0.13 之前没有 category_id 的老账单也能算进分类预算。
            """
            used = 0.0
            if cid:
                used += used_by_cid.get(int(cid), 0.0)
            key = (name or "").strip()
            if key:
                used += used_by_name.get(key, 0.0)
            return round(used, 2)

        def _pct(used, limit):
            if limit <= 0:
                return 0.0
            return round(used / limit * 100, 1)

        total_limit = 0.0
        categories = []
        budgeted_used = 0.0
        for row in conn.execute(
            "SELECT b.id, b.scope, b.category_id, b.period, b.amount, "
            "       b.created_at, b.updated_at, COALESCE(c.name, '') AS category_name "
            "  FROM budgets b "
            "  LEFT JOIN categories c ON c.id = b.category_id AND c.user_id = b.user_id "
            " WHERE b.user_id = ? AND b.period = ? "
            " ORDER BY CASE WHEN b.scope = 'total' THEN 0 ELSE 1 END, b.id",
            (uid, period),
        ).fetchall():
            budget = _row_to_budget(row)
            if budget["scope"] == "total":
                total_limit = round(total_limit + budget["amount"], 2)
                continue
            cid = budget["category_id"]
            name = budget["category_name"] or ""
            used = _used_of(cid, name)
            if not name:
                # 分类被改名 / 停用时仍能显示，取名字兜底，绝不因为 join 不到而空白
                lookup = conn.execute(
                    "SELECT name FROM categories WHERE id = ? AND user_id = ?",
                    (_phase2_int(cid, 0), uid),
                ).fetchone()
                name = (lookup["name"] or "") if lookup is not None else ""
            limit = budget["amount"]
            budgeted_used = round(budgeted_used + used, 2)
            categories.append(
                {
                    "id": budget["id"],
                    "category_id": cid,
                    "name": name,
                    "amount": limit,
                    "used": round(used, 2),
                    "remaining": round(limit - used, 2),
                    "pct": _pct(used, limit),
                    "over": used > limit + PHASE2_AMOUNT_EPS,
                }
            )

        return {
            "period": period,
            "total": {
                "amount": round(total_limit, 2),
                "used": total_used,
                "remaining": round(total_limit - total_used, 2),
                "pct": _pct(total_used, total_limit),
                "has_budget": total_limit > 0,
            },
            "categories": categories,
            "unbudgeted_used": round(max(total_used - budgeted_used, 0.0), 2),
        }
    finally:
        conn.close()


# ---------------- 分账（AA / 多人分摊） ----------------


def _phase2_member_rows(conn, uid, members):
    """把前端传来的成员数组洗成落库行，并做「成员名 / 金额 / 付款人唯一」校验。

    返回 [{contact_id, member_name, amount, is_payer}]（金额已 round 到 2 位）。
    只做**单行校验**，金额守恒（Σ = 账单金额）由 set_record_members 统一校验。
    """
    if not isinstance(members, list):
        raise RecordError("members 必须是数组")
    items = []
    for raw in members:
        if not isinstance(raw, dict):
            continue
        cid = _phase2_int(raw.get("contact_id"), 0) or None
        name = str(raw.get("member_name") or raw.get("name") or "").strip()
        if cid:
            row = conn.execute(
                "SELECT name FROM contacts WHERE id = ? AND user_id = ?", (cid, uid)
            ).fetchone()
            if row is None:
                raise RecordError("联系人 %s 不存在" % cid)
            name = name or (row["name"] or "")
        if not name:
            raise RecordError("分账成员名不能为空")
        items.append(
            {
                "contact_id": cid,
                "member_name": name,
                "amount": _phase2_money(raw.get("amount"), "成员金额"),
                "is_payer": 1 if _phase2_bool(raw.get("is_payer")) else 0,
            }
        )
    if not items:
        raise RecordError("members 里没有有效成员")
    return items


def set_record_members(user_id, record_id, members):
    """重设某账单的分账成员（先清后插），返回落库后的成员列表。

    校验：
      * 账单不存在 / 不属于当前用户 → Phase2NotFoundError；
      * Σ 成员金额 = 账单金额（误差 ≤ 0.01），否则 RecordError（契约第六节第 5 条）；
      * 付款人最多一个（不强制要求，前端可以只做「参与人」）。
    传 [] 或 None = 清空分账（返回 []）。
    """
    uid = _resolve_user_id(user_id)
    rid = _phase2_int(record_id, 0)
    if rid <= 0:
        raise RecordError("账单 id 不合法")

    conn = get_conn()
    try:
        _phase2_ready(conn)
        amount = _phase2_record_amount(conn, uid, rid)
        if amount is None:
            raise Phase2NotFoundError("账单不存在")

        clearing = members is None or (isinstance(members, list) and not members)
        items = [] if clearing else _phase2_member_rows(conn, uid, members)

        if items:
            total = round(sum(item["amount"] for item in items), 2)
            if abs(total - amount) > PHASE2_AMOUNT_EPS:
                raise RecordError(
                    "分账金额之和 %.2f 与账单金额 %.2f 不一致（误差需 ≤ 0.01）"
                    % (total, amount)
                )
            if sum(1 for item in items if item["is_payer"]) > 1:
                raise RecordError("只能指定一个付款人")

        with conn:
            conn.execute(
                "DELETE FROM bill_member_rel WHERE user_id = ? AND record_id = ?", (uid, rid)
            )
            now = _feedback_now()
            for item in items:
                conn.execute(
                    "INSERT INTO bill_member_rel "
                    "  (user_id, record_id, contact_id, member_name, amount, is_payer, created_at) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?)",
                    (
                        uid,
                        rid,
                        item["contact_id"],
                        item["member_name"],
                        item["amount"],
                        item["is_payer"],
                        now,
                    ),
                )
        _phase2_invalidate_caches()
        return get_record_members(uid, rid)
    finally:
        conn.close()


def get_record_members(user_id, record_id):
    """某账单的分账成员：[{contact_id, member_name, amount, is_payer}]，按录入顺序。"""
    uid = _resolve_user_id(user_id)
    rid = _phase2_int(record_id, 0)
    if rid <= 0:
        return []
    conn = get_conn()
    try:
        _phase2_ready(conn)
        rows = conn.execute(
            "SELECT contact_id, member_name, amount, is_payer FROM bill_member_rel "
            " WHERE user_id = ? AND record_id = ? ORDER BY id",
            (uid, rid),
        ).fetchall()
        return [
            {
                "contact_id": _phase2_int(row["contact_id"], 0) or None,
                "member_name": row["member_name"] or "",
                "amount": round(float(row["amount"] or 0), 2),
                "is_payer": 1 if _phase2_int(row["is_payer"], 0) else 0,
            }
            for row in rows
        ]
    finally:
        conn.close()


# ---------------- 分期（只展示，不改统计口径） ----------------


def _row_to_installment(row):
    total = _phase2_int(row["total_periods"], 0)
    paid = _phase2_int(row["paid_periods"], 0)
    return {
        "record_id": _phase2_int(row["record_id"], 0),
        "total_periods": total,
        "paid_periods": paid,
        "monthly_amount": round(float(row["monthly_amount"] or 0), 2),
        "remaining_periods": max(total - paid, 0),
        "progress_pct": round(paid / total * 100, 1) if total > 0 else 0.0,
        "updated_at": (row["updated_at"] or "") if "updated_at" in row.keys() else "",
    }


def set_record_installment(
    user_id, record_id, total_periods, paid_periods=0, monthly_amount=0
):
    """设置 / 覆盖某账单的分期信息（一笔账单只保留一条）。

    * total_periods ≤ 0 视为「取消分期」：删掉配置并返回 None；
    * paid_periods 自动夹到 [0, total_periods]，前端传超不会写脏数据；
    * monthly_amount ≤ 0 时按「账单金额 / 总期数」自动推算，省掉用户手填；
    * **只存展示数据，不动 records、不进统计**（契约第一节第 3 条）。
    """
    uid = _resolve_user_id(user_id)
    rid = _phase2_int(record_id, 0)
    if rid <= 0:
        raise RecordError("账单 id 不合法")
    total = _phase2_int(total_periods, 0)

    conn = get_conn()
    try:
        _phase2_ready(conn)
        amount = _phase2_record_amount(conn, uid, rid)
        if amount is None:
            raise Phase2NotFoundError("账单不存在")

        if total <= 0:
            with conn:
                conn.execute(
                    "DELETE FROM record_installments WHERE user_id = ? AND record_id = ?",
                    (uid, rid),
                )
            _phase2_invalidate_caches()
            return None

        paid = max(0, min(_phase2_int(paid_periods, 0), total))
        monthly = _phase2_money(monthly_amount, "每期金额")
        if monthly <= 0:
            monthly = round(amount / total, 2)
        now = _feedback_now()

        with conn:
            row = conn.execute(
                "SELECT id FROM record_installments WHERE user_id = ? AND record_id = ?",
                (uid, rid),
            ).fetchone()
            if row is not None:
                conn.execute(
                    "UPDATE record_installments SET total_periods = ?, paid_periods = ?, "
                    "  monthly_amount = ?, updated_at = ? WHERE id = ? AND user_id = ?",
                    (total, paid, monthly, now, int(row["id"]), uid),
                )
            else:
                conn.execute(
                    "INSERT INTO record_installments "
                    "  (user_id, record_id, total_periods, paid_periods, monthly_amount, "
                    "   created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
                    (uid, rid, total, paid, monthly, now, now),
                )
        _phase2_invalidate_caches()
        return get_record_installment(uid, rid)
    finally:
        conn.close()


def get_record_installment(user_id, record_id):
    """某账单的分期信息；没有配置返回 None。"""
    uid = _resolve_user_id(user_id)
    rid = _phase2_int(record_id, 0)
    if rid <= 0:
        return None
    conn = get_conn()
    try:
        _phase2_ready(conn)
        row = conn.execute(
            "SELECT record_id, total_periods, paid_periods, monthly_amount, updated_at "
            "  FROM record_installments WHERE user_id = ? AND record_id = ? "
            " ORDER BY id DESC",
            (uid, rid),
        ).fetchone()
        return _row_to_installment(row) if row is not None else None
    finally:
        conn.close()


# ---------------- 退款（只展示，不改统计口径） ----------------


def set_record_refund(user_id, record_id, refund_amount, refund_date=None):
    """设置 / 覆盖某账单的退款信息（一笔账单只保留一条），返回退款字典。

    * refund_amount 必须 > 0 且不超过账单金额（容差 0.01），否则 RecordError；
      一期只支持「一笔账单一条退款汇总」，多次部分退款由前端累加后整体提交；
    * refund_date 省略时取今天，走既有 normalize_date 统一成 YYYY-MM-DD HH:MM；
    * **只存展示数据，不动 records、不进统计**。
    """
    uid = _resolve_user_id(user_id)
    rid = _phase2_int(record_id, 0)
    if rid <= 0:
        raise RecordError("账单 id 不合法")
    money = _phase2_money(refund_amount, "退款金额", allow_zero=False)

    conn = get_conn()
    try:
        _phase2_ready(conn)
        amount = _phase2_record_amount(conn, uid, rid)
        if amount is None:
            raise Phase2NotFoundError("账单不存在")
        if money - amount > PHASE2_AMOUNT_EPS:
            raise RecordError(
                "退款金额 %.2f 不能大于账单金额 %.2f" % (money, amount)
            )

        date_text = (
            normalize_date(refund_date)
            if refund_date
            else datetime.datetime.now().strftime("%Y-%m-%d")
        )
        now = _feedback_now()
        with conn:
            row = conn.execute(
                "SELECT id FROM record_refunds WHERE user_id = ? AND record_id = ?",
                (uid, rid),
            ).fetchone()
            if row is not None:
                conn.execute(
                    "UPDATE record_refunds SET refund_amount = ?, refund_date = ?, "
                    "  updated_at = ? WHERE id = ? AND user_id = ?",
                    (money, date_text, now, int(row["id"]), uid),
                )
            else:
                conn.execute(
                    "INSERT INTO record_refunds "
                    "  (user_id, record_id, refund_amount, refund_date, created_at, updated_at) "
                    "VALUES (?, ?, ?, ?, ?, ?)",
                    (uid, rid, money, date_text, now, now),
                )
        _phase2_invalidate_caches()
        return get_record_refund(uid, rid)
    finally:
        conn.close()


def get_record_refund(user_id, record_id):
    """某账单的退款信息；没有退款返回 None。"""
    uid = _resolve_user_id(user_id)
    rid = _phase2_int(record_id, 0)
    if rid <= 0:
        return None
    conn = get_conn()
    try:
        _phase2_ready(conn)
        row = conn.execute(
            "SELECT record_id, refund_amount, refund_date, updated_at "
            "  FROM record_refunds WHERE user_id = ? AND record_id = ? ORDER BY id DESC",
            (uid, rid),
        ).fetchone()
        if row is None:
            return None
        return {
            "record_id": _phase2_int(row["record_id"], 0),
            "refund_amount": round(float(row["refund_amount"] or 0), 2),
            "refund_date": row["refund_date"] or "",
            "updated_at": row["updated_at"] or "",
        }
    finally:
        conn.close()


def get_records_meta(user_id, record_ids):
    """v0.16.61：3 条 SQL 批量取多条账目的「标签 / 分期 / 退款」。

    前端账单列表原先按每条账目发 3 个独立请求（1000+ 条/首屏），
    这里改成一次 IN 查询按 uid 严格隔离；返回结构与单条接口逐字段一致，
    前端展示零变化。最多 500 条，防止 URL 过长或单次扫描过大。
    """
    uid = _resolve_user_id(user_id)
    ids = []
    seen = set()
    for rid in (record_ids or []):
        try:
            value = int(rid)
        except (TypeError, ValueError):
            continue
        if value > 0 and value not in seen:
            seen.add(value)
            ids.append(value)
    if not ids:
        return {}
    ids = ids[:500]
    marks = ",".join("?" * len(ids))
    params = [uid] + ids
    items = {rid: {"tags": [], "installment": None, "refund": None} for rid in ids}
    conn = get_conn()
    try:
        _phase2_ready(conn)
        for row in conn.execute(
            "SELECT r.record_id, t.id AS id, t.name AS name, t.color AS color "
            "  FROM bill_tag_rel r "
            "  JOIN tags t ON t.id = r.tag_id AND t.user_id = r.user_id "
            " WHERE r.user_id = ? AND r.record_id IN (%s) AND t.deleted_at IS NULL "
            " ORDER BY t.id" % marks,
            params,
        ).fetchall():
            items[int(row["record_id"])]["tags"].append({
                "id": int(row["id"]),
                "name": row["name"] or "",
                "color": row["color"] or PHASE2_TAG_DEFAULT_COLOR,
            })
        for row in conn.execute(
            "SELECT record_id, total_periods, paid_periods, monthly_amount, updated_at "
            "  FROM record_installments WHERE user_id = ? AND record_id IN (%s) "
            " ORDER BY id DESC" % marks,
            params,
        ).fetchall():
            rid = int(row["record_id"])
            if items[rid]["installment"] is None:
                items[rid]["installment"] = _row_to_installment(row)
        for row in conn.execute(
            "SELECT record_id, refund_amount, refund_date, updated_at "
            "  FROM record_refunds WHERE user_id = ? AND record_id IN (%s) "
            " ORDER BY id DESC" % marks,
            params,
        ).fetchall():
            rid = int(row["record_id"])
            if items[rid]["refund"] is None:
                items[rid]["refund"] = {
                    "record_id": rid,
                    "refund_amount": round(float(row["refund_amount"] or 0), 2),
                    "refund_date": row["refund_date"] or "",
                    "updated_at": row["updated_at"] or "",
                }
        return items
    finally:
        conn.close()


# ---------------- 合并账单 ----------------


def combine_records(user_id, record_ids):
    """把多笔账单合成一组，返回 {group_id, record_ids}。

    * 少于 2 笔 → RecordError（合成一组没有意义）；
    * 任意一笔不存在 / 不属于当前用户 → RecordError（整组拒绝，不做部分成功）；
    * 一笔账单**最多属于一个组**：重复合并会先清掉这些账单的旧组关系；
    * 只写 record_combine，records 一行都不动（合并是展示标记，不改统计）。
    """
    uid = _resolve_user_id(user_id)
    ids = _phase2_id_list(record_ids)
    if len(ids) < 2:
        raise RecordError("至少要选择 2 笔账单才能合并")

    conn = get_conn()
    try:
        _phase2_ready(conn)
        marks = ",".join("?" * len(ids))
        rows = conn.execute(
            "SELECT id FROM records WHERE user_id = ? AND deleted_at IS NULL "
            "  AND id IN (%s)" % marks,
            tuple([uid] + ids),
        ).fetchall()
        found = {int(row["id"]) for row in rows}
        missing = [str(rid) for rid in ids if rid not in found]
        if missing:
            raise RecordError("账单 %s 不存在或不属于当前用户" % "、".join(missing))

        group_id = "cg" + os.urandom(8).hex()
        now = _feedback_now()
        with conn:
            conn.execute(
                "DELETE FROM record_combine WHERE user_id = ? AND record_id IN (%s)" % marks,
                tuple([uid] + ids),
            )
            for rid in ids:
                conn.execute(
                    "INSERT INTO record_combine (user_id, group_id, record_id, created_at) "
                    "VALUES (?, ?, ?, ?)",
                    (uid, group_id, rid, now),
                )
        _phase2_invalidate_caches()
        return {"group_id": group_id, "record_ids": list(ids)}
    finally:
        conn.close()


def uncombine_records(user_id, group_id):
    """解散一个合并组（把这组的关系行全删），返回删掉的行数。"""
    uid = _resolve_user_id(user_id)
    gid = "" if group_id is None else str(group_id).strip()
    if not gid:
        return 0
    conn = get_conn()
    try:
        _phase2_ready(conn)
        with conn:
            cursor = conn.execute(
                "DELETE FROM record_combine WHERE user_id = ? AND group_id = ?", (uid, gid)
            )
        deleted = int(cursor.rowcount or 0)
        if deleted:
            _phase2_invalidate_caches()
        return deleted
    finally:
        conn.close()


def get_record_combine_group(user_id, record_id):
    """这笔账单所属的合并组：{group_id, record_ids, size, records}；没有组返回 None。

    records 里带上 id/amount/date/category/type，前端画「合并账单」卡片不用再逐个请求。
    """
    uid = _resolve_user_id(user_id)
    rid = _phase2_int(record_id, 0)
    if rid <= 0:
        return None
    conn = get_conn()
    try:
        _phase2_ready(conn)
        row = conn.execute(
            "SELECT group_id FROM record_combine WHERE user_id = ? AND record_id = ? "
            " ORDER BY id DESC",
            (uid, rid),
        ).fetchone()
        if row is None:
            return None
        group_id = row["group_id"] or ""
        rows = conn.execute(
            "SELECT rec.id AS id, rec.amount AS amount, rec.date AS date, "
            "       rec.category AS category, rec.type AS type, rec.note AS note "
            "  FROM record_combine c "
            "  JOIN records rec ON rec.id = c.record_id AND rec.user_id = c.user_id "
            " WHERE c.user_id = ? AND c.group_id = ? AND rec.deleted_at IS NULL "
            " ORDER BY c.id",
            (uid, group_id),
        ).fetchall()
        records = [
            {
                "id": int(item["id"]),
                "amount": round(float(item["amount"] or 0), 2),
                "date": item["date"] or "",
                "category": item["category"] or "",
                "type": item["type"] or "expense",
                "note": item["note"] or "",
            }
            for item in rows
        ]
        return {
            "group_id": group_id,
            "record_ids": [item["id"] for item in records],
            "size": len(records),
            "records": records,
        }
    finally:
        conn.close()


# ---------------- 首页卡片偏好（复用 app_settings，零 DDL） ----------------


def _home_cards_key(uid):
    """首页卡片偏好的存储 key：**必须带 uid**，否则多用户会互相覆盖。"""
    return "%s:%d" % (HOME_CARDS_SETTING_KEY, int(uid))


def _normalize_home_cards(cards):
    """把任意脏 JSON 洗成「6 张卡齐全 + order 连续 + 去重」的规范列表。

    * 未知 id / 重复 id 直接丢；
    * 缺失的卡按默认顺序补在末尾且 visible=True —— 绝不因为一条脏配置让卡片永久消失；
    * order 归一成 0..n-1，前端照着数组顺序渲染即可，不用自己排序。
    """
    result = []
    seen = set()
    if isinstance(cards, list):
        for index, item in enumerate(cards):
            if not isinstance(item, dict):
                continue
            card_id = str(item.get("id") or "").strip()
            if card_id not in HOME_CARD_IDS or card_id in seen:
                continue
            seen.add(card_id)
            result.append(
                {
                    "id": card_id,
                    "visible": _phase2_bool(item.get("visible", True)),
                    "order": _phase2_int(item.get("order"), index),
                }
            )
    for card in DEFAULT_HOME_CARDS:
        if card["id"] not in seen:
            result.append(
                {"id": card["id"], "visible": True, "order": card["order"]}
            )
    result.sort(key=lambda item: (item["order"], HOME_CARD_IDS.index(item["id"])))
    for index, item in enumerate(result):
        item["order"] = index
    return result


def get_home_cards(user_id=None):
    """读首页卡片布局；没存过 / 脏 JSON 一律返回默认 6 张卡（绝不抛错）。"""
    uid = _resolve_user_id(user_id)
    raw = ""
    for key in (_home_cards_key(uid), HOME_CARDS_SETTING_KEY):
        try:
            raw = get_app_setting(key, "") or ""
        except Exception:  # noqa: BLE001 - 配置表不可用时也要能出默认布局
            raw = ""
        if raw:
            break
    if not raw:
        return [dict(card) for card in DEFAULT_HOME_CARDS]
    try:
        data = json.loads(raw)
    except (TypeError, ValueError):
        return [dict(card) for card in DEFAULT_HOME_CARDS]
    return _normalize_home_cards(data)


def save_home_cards(user_id, cards):
    """保存首页卡片布局（写入 app_settings 的 home_cards_layout:<uid>），返回规范化后的列表。"""
    uid = _resolve_user_id(user_id)
    normalized = _normalize_home_cards(cards)
    set_app_setting(
        _home_cards_key(uid), json.dumps(normalized, ensure_ascii=False)
    )
    return normalized


# ---------------- 攒钱 / 省钱目标（复用 app_settings，零 DDL） ----------------
#
# 存储方案沿用首页卡片偏好 / 主题的既定契约：只用现有 app_settings(key, value)，
# app_settings 没有 user_id 列，所以 **key 必须带 uid**（user_goal:<uid>），
# 否则多用户会互相覆盖。值是一段 JSON：
#   {"type":"savings","name":"旅行基金","targetAmount":100000.0,"updatedAt":"..."}
# type=savings → targetAmount 是攒钱目标金额；type=expense → targetAmount 是月度支出上限。
# 未设置 = key 不存在；get_user_goal 对脏数据一律回落 None，绝不抛错（结单页不可崩）。

USER_GOAL_TYPE_SAVINGS = "savings"
USER_GOAL_TYPE_EXPENSE = "expense"
USER_GOAL_TYPES = (USER_GOAL_TYPE_SAVINGS, USER_GOAL_TYPE_EXPENSE)
USER_GOAL_NAME_MAX = 30
USER_GOAL_AMOUNT_MIN = 0.01
USER_GOAL_AMOUNT_MAX = 99999999.99
_USER_GOAL_DEFAULT_NAME = {
    USER_GOAL_TYPE_SAVINGS: "攒钱目标",
    USER_GOAL_TYPE_EXPENSE: "省钱目标",
}


def _user_goal_key(user_id):
    """目标存储 key，必须带 uid（app_settings 无 user_id 列）。"""
    return "user_goal:%d" % int(user_id)


def get_user_goal(user_id=None):
    """读当前用户目标；未设置 / 脏数据一律返回 None（结单据此隐藏目标区）。"""
    uid = _resolve_user_id(user_id)
    data = _load_setting_json(_user_goal_key(uid), None)
    if not isinstance(data, dict):
        return None
    gtype = data.get("type")
    if gtype not in USER_GOAL_TYPES:
        return None
    try:
        amount = round(float(data.get("targetAmount")), 2)
    except (TypeError, ValueError):
        return None
    if amount != amount or amount in (float("inf"), float("-inf")):
        return None
    if amount < USER_GOAL_AMOUNT_MIN or amount > USER_GOAL_AMOUNT_MAX:
        return None
    name = str(data.get("name") or "").strip()[:USER_GOAL_NAME_MAX]
    if not name:
        name = _USER_GOAL_DEFAULT_NAME[gtype]
    return {
        "type": gtype,
        "name": name,
        "targetAmount": amount,
        "updatedAt": str(data.get("updatedAt") or ""),
    }


def set_user_goal(user_id, goal):
    """校验并写入目标；非法值抛 RecordError（路由转 400）。返回规范化后的目标。"""
    if not isinstance(goal, dict):
        raise RecordError("目标必须是对象")
    gtype = goal.get("type")
    if gtype not in USER_GOAL_TYPES:
        raise RecordError("type 只能是 %s" % " / ".join(USER_GOAL_TYPES))
    try:
        amount = round(float(goal.get("targetAmount")), 2)
    except (TypeError, ValueError):
        raise RecordError("targetAmount 必须是数字")
    if amount != amount or amount in (float("inf"), float("-inf")):
        raise RecordError("targetAmount 必须是有效数字")
    if amount < USER_GOAL_AMOUNT_MIN:
        raise RecordError("targetAmount 必须大于 0")
    if amount > USER_GOAL_AMOUNT_MAX:
        raise RecordError("targetAmount 不能大于 %s" % USER_GOAL_AMOUNT_MAX)
    name = goal.get("name")
    if name is None:
        name = ""
    if not isinstance(name, str):
        raise RecordError("name 必须是字符串")
    name = name.strip()
    if len(name) > USER_GOAL_NAME_MAX:
        raise RecordError("name 不能超过 %d 个字符" % USER_GOAL_NAME_MAX)
    if not name:
        name = _USER_GOAL_DEFAULT_NAME[gtype]
    payload = {
        "type": gtype,
        "name": name,
        "targetAmount": amount,
        "updatedAt": _feedback_now(),
    }
    set_app_setting(
        _user_goal_key(_resolve_user_id(user_id)),
        json.dumps(payload, ensure_ascii=False),
    )
    return payload


def delete_user_goal(user_id):
    """只删当前 uid 自己的目标 key，返回是否删到（幂等：删不到返回 False）。"""
    key = _user_goal_key(_resolve_user_id(user_id))
    conn = get_conn()
    try:
        with conn:
            cursor = conn.execute("DELETE FROM app_settings WHERE key = ?", (key,))
        return cursor.rowcount > 0
    finally:
        conn.close()


# ---------------- Phase 2 数据层到此结束（后续新增功能请继续往下追加，勿插在上方） ----------------


# ============================================================================
# v0.16.24 黄金 / 订阅 / 日程（Z1）
# 三张全新独立表：gold_prices（全局，无 user_id）/ subscriptions / schedules，
# 另加一张订阅审计表 subscription_audit。既有表零改动，全部 CREATE IF NOT EXISTS。
# ============================================================================


def _migrate_v024_features(conn):
    """SQLite 建表：幂等，只 CREATE TABLE / INDEX IF NOT EXISTS。

    gold_prices 是契约明确豁免 user_id 的**全局共享表**（date 唯一）；
    subscriptions / schedules / subscription_audit 全部带 user_id，查询按 uid 过滤。
    """
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS gold_prices (
            date        TEXT PRIMARY KEY,
            price       REAL NOT NULL DEFAULT 0,
            change_pct  REAL NOT NULL DEFAULT 0,
            source      TEXT NOT NULL DEFAULT '',
            source_url  TEXT NOT NULL DEFAULT '',
            fetched_at  TEXT NOT NULL DEFAULT ''
        )
        """
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS subscriptions (
            id                INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id           INTEGER NOT NULL,
            name              TEXT    NOT NULL DEFAULT '',
            amount            REAL    NOT NULL DEFAULT 0,
            account           TEXT    NOT NULL DEFAULT '',
            billing_cycle     TEXT    NOT NULL DEFAULT 'monthly',
            cycle_days        INTEGER NOT NULL DEFAULT 0,
            next_charge_date  TEXT    NOT NULL DEFAULT '',
            last_charge_date  TEXT    NOT NULL DEFAULT '',
            auto_debit        INTEGER NOT NULL DEFAULT 1,
            status            TEXT    NOT NULL DEFAULT 'active',
            reminder_state    TEXT    NOT NULL DEFAULT 'pending',
            note              TEXT    NOT NULL DEFAULT '',
            created_at        TEXT    NOT NULL DEFAULT (datetime('now','localtime')),
            updated_at        TEXT    NOT NULL DEFAULT (datetime('now','localtime'))
        )
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_subscriptions_user_due "
        "ON subscriptions(user_id, next_charge_date)"
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_subscriptions_user_status "
        "ON subscriptions(user_id, status)"
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS subscription_audit (
            id                INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id           INTEGER NOT NULL,
            subscription_id   INTEGER NOT NULL DEFAULT 0,
            subscription_name TEXT    NOT NULL DEFAULT '',
            action            TEXT    NOT NULL DEFAULT '',
            amount            REAL    NOT NULL DEFAULT 0,
            account           TEXT    NOT NULL DEFAULT '',
            record_id         INTEGER,
            due_date          TEXT    NOT NULL DEFAULT '',
            detail            TEXT    NOT NULL DEFAULT '',
            created_at        TEXT    NOT NULL DEFAULT (datetime('now','localtime'))
        )
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_subscription_audit_user "
        "ON subscription_audit(user_id, created_at)"
    )
    # repeat 在 MySQL 8.0 是保留字，库内列名用 repeat_rule，API JSON 仍对外叫 repeat。
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS schedules (
            id            INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id       INTEGER NOT NULL,
            title         TEXT    NOT NULL DEFAULT '',
            date          TEXT    NOT NULL DEFAULT '',
            calendar_type TEXT    NOT NULL DEFAULT 'solar',
            lunar_date    TEXT    NOT NULL DEFAULT '',
            lunar_meta    TEXT    NOT NULL DEFAULT '',
            time          TEXT    NOT NULL DEFAULT '',
            repeat_rule   TEXT    NOT NULL DEFAULT 'none',
            note          TEXT    NOT NULL DEFAULT '',
            holiday_key   TEXT,
            is_holiday    INTEGER NOT NULL DEFAULT 0,
            created_at    TEXT    NOT NULL DEFAULT (datetime('now','localtime'))
        )
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_schedules_user_date ON schedules(user_id, date)"
    )
    # holiday_key 允许 NULL（用户自建日程）, SQLite UNIQUE 允许多个 NULL；
    # 这样默认节日靠 INSERT OR IGNORE 幂等, 用户自己的日程又不受唯一键限制。
    conn.execute(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_schedules_holiday_key "
        "ON schedules(user_id, holiday_key)"
    )
    # v0.16.24 迭代：C2 前端会带 lunar_year/month/day/is_leap/text 原值，
    # 独立列会不停加列，这里统一收进一个 JSON 文本列。已建过表的库幂等补列。
    _v024_ensure_schedule_lunar_meta(conn)


def _v024_ensure_schedule_lunar_meta(conn):
    """幂等补 schedules.lunar_meta（老库 / 本轮早先建的表都能升）。"""
    try:
        columns = [row["name"] for row in conn.execute("PRAGMA table_info(schedules)")]
    except Exception:  # noqa: BLE001 - 表还没建时不补，CREATE 分支会带上
        return
    if "lunar_meta" in columns:
        return
    try:
        conn.execute(
            "ALTER TABLE schedules ADD COLUMN lunar_meta TEXT NOT NULL DEFAULT ''"
            if not sqlalchemy_db.is_mysql_runtime() else
            "ALTER TABLE schedules ADD COLUMN lunar_meta VARCHAR(512) NOT NULL DEFAULT ''"
        )
    except Exception as exc:  # noqa: BLE001 - 已由并发进程补过就放行
        if "exist" not in str(exc).lower() and "duplicate" not in str(exc).lower():
            raise


def _migrate_v024_features_mysql(conn):
    """MySQL 分支建同四张表：VARCHAR 替掉 TEXT DEFAULT ''，时间列显式给值。

    与 _migrate_invoice_mysql 同理，SQLite DDL 直译会被 MySQL 8.0 拒绝。
    """
    _phase2_exec_ddl(
        conn,
        "CREATE TABLE IF NOT EXISTS gold_prices ("
        "  date       VARCHAR(16)  NOT NULL PRIMARY KEY,"
        "  price      DOUBLE       NOT NULL DEFAULT 0,"
        "  change_pct DOUBLE       NOT NULL DEFAULT 0,"
        "  source     VARCHAR(64)  NOT NULL DEFAULT '',"
        "  source_url VARCHAR(512) NOT NULL DEFAULT '',"
        "  fetched_at VARCHAR(32)  NOT NULL DEFAULT ''"
        ")",
    )
    _phase2_exec_ddl(
        conn,
        "CREATE TABLE IF NOT EXISTS subscriptions ("
        "  id               BIGINT       NOT NULL PRIMARY KEY AUTO_INCREMENT,"
        "  user_id          BIGINT       NOT NULL,"
        "  name             VARCHAR(255) NOT NULL DEFAULT '',"
        "  amount           DOUBLE       NOT NULL DEFAULT 0,"
        "  account          VARCHAR(255) NOT NULL DEFAULT '',"
        "  billing_cycle    VARCHAR(16)  NOT NULL DEFAULT 'monthly',"
        "  cycle_days       BIGINT       NOT NULL DEFAULT 0,"
        "  next_charge_date VARCHAR(16)  NOT NULL DEFAULT '',"
        "  last_charge_date VARCHAR(16)  NOT NULL DEFAULT '',"
        "  auto_debit       BIGINT       NOT NULL DEFAULT 1,"
        "  status           VARCHAR(16)  NOT NULL DEFAULT 'active',"
        "  reminder_state   VARCHAR(16)  NOT NULL DEFAULT 'pending',"
        "  note             VARCHAR(255) NOT NULL DEFAULT '',"
        "  created_at       VARCHAR(32)  NOT NULL DEFAULT '',"
        "  updated_at       VARCHAR(32)  NOT NULL DEFAULT ''"
        ")",
    )
    _phase2_exec_ddl(
        conn,
        "CREATE INDEX IF NOT EXISTS idx_subscriptions_user_due "
        "ON subscriptions(user_id, next_charge_date)",
    )
    _phase2_exec_ddl(
        conn,
        "CREATE INDEX IF NOT EXISTS idx_subscriptions_user_status "
        "ON subscriptions(user_id, status)",
    )
    _phase2_exec_ddl(
        conn,
        "CREATE TABLE IF NOT EXISTS subscription_audit ("
        "  id                BIGINT       NOT NULL PRIMARY KEY AUTO_INCREMENT,"
        "  user_id           BIGINT       NOT NULL,"
        "  subscription_id   BIGINT       NOT NULL DEFAULT 0,"
        "  subscription_name VARCHAR(255) NOT NULL DEFAULT '',"
        "  action            VARCHAR(32)  NOT NULL DEFAULT '',"
        "  amount            DOUBLE       NOT NULL DEFAULT 0,"
        "  account           VARCHAR(255) NOT NULL DEFAULT '',"
        "  record_id         BIGINT,"
        "  due_date          VARCHAR(16)  NOT NULL DEFAULT '',"
        "  detail            VARCHAR(255) NOT NULL DEFAULT '',"
        "  created_at        VARCHAR(32)  NOT NULL DEFAULT ''"
        ")",
    )
    _phase2_exec_ddl(
        conn,
        "CREATE INDEX IF NOT EXISTS idx_subscription_audit_user "
        "ON subscription_audit(user_id, created_at)",
    )
    _phase2_exec_ddl(
        conn,
        "CREATE TABLE IF NOT EXISTS schedules ("
        "  id            BIGINT       NOT NULL PRIMARY KEY AUTO_INCREMENT,"
        "  user_id       BIGINT       NOT NULL,"
        "  title         VARCHAR(255) NOT NULL DEFAULT '',"
        "  date          VARCHAR(16)  NOT NULL DEFAULT '',"
        "  calendar_type VARCHAR(16)  NOT NULL DEFAULT 'solar',"
        "  lunar_date    VARCHAR(64)  NOT NULL DEFAULT '',"
        "  lunar_meta    VARCHAR(512) NOT NULL DEFAULT '',"
        "  time          VARCHAR(16)  NOT NULL DEFAULT '',"
        "  repeat_rule   VARCHAR(16)  NOT NULL DEFAULT 'none',"
        "  note          VARCHAR(255) NOT NULL DEFAULT '',"
        "  holiday_key   VARCHAR(64)  NULL DEFAULT NULL,"
        "  is_holiday    BIGINT       NOT NULL DEFAULT 0,"
        "  created_at    VARCHAR(32)  NOT NULL DEFAULT ''"
        ")",
    )
    _phase2_exec_ddl(
        conn, "CREATE INDEX IF NOT EXISTS idx_schedules_user_date ON schedules(user_id, date)"
    )
    _phase2_exec_ddl(
        conn,
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_schedules_holiday_key "
        "ON schedules(user_id, holiday_key)",
    )
    _v024_ensure_schedule_lunar_meta(conn)


def _migrate_v024_account_kinds(conn):
    """幂等补 accounts 的账户类型列（**只 ADD COLUMN，既有列/索引零改动**）。

    usage_month 是额度月度重置的锚：记录了上次的年月，读列表或消费时发现
    跨月就把 used_this_month 归零。比「只在每月 1 日跑定时器」稳健——用户
    1 号没打开 App 也不会漏重置。
    """
    columns = [row["name"] for row in conn.execute("PRAGMA table_info(accounts)")]
    mysql = sqlalchemy_db.is_mysql_runtime()
    definitions = [
        ("account_type", "VARCHAR(16) NOT NULL DEFAULT 'normal'"),
        ("credit_limit", "DOUBLE NOT NULL DEFAULT 0" if mysql
         else "REAL NOT NULL DEFAULT 0"),
        ("monthly_limit", "DOUBLE NOT NULL DEFAULT 0" if mysql
         else "REAL NOT NULL DEFAULT 0"),
        ("used_this_month", "DOUBLE NOT NULL DEFAULT 0" if mysql
         else "REAL NOT NULL DEFAULT 0"),
        ("bill_day", "BIGINT NOT NULL DEFAULT 0" if mysql
         else "INTEGER NOT NULL DEFAULT 0"),
        ("repay_day", "BIGINT NOT NULL DEFAULT 0" if mysql
         else "INTEGER NOT NULL DEFAULT 0"),
        ("giver", "VARCHAR(255) NOT NULL DEFAULT ''"),
        ("usage_month", "VARCHAR(16) NOT NULL DEFAULT ''"),
    ]
    for name, definition in definitions:
        if name in columns:
            continue
        try:
            conn.execute("ALTER TABLE accounts ADD COLUMN %s %s" % (name, definition))
            print("[v0.16.24] accounts 已补列 %s" % name, flush=True)
        except Exception as exc:  # noqa: BLE001 - 并发进程已补过则放行
            if "exist" not in str(exc).lower() and "duplicate" not in str(exc).lower():
                raise


def _v024_str(value, limit=255):
    """外部入参归一成安全字符串：非字符串 / None 一律空串，杜绝 500。"""
    if value is None:
        return ""
    return str(value).strip()[:limit]


def _v024_day(value):
    """对外日期统一 YYYY-MM-DD（10 位），不做 datetime 语义解析。"""
    return _v024_str(value, 16)[:10]


def _v024_parse_day(value):
    try:
        return datetime.date.fromisoformat(_v024_day(value))
    except (TypeError, ValueError):
        return None


# ---------------- v0.16.24-A 黄金：全局金价表 / 每日缓存 / 陈旧降级 ----------------

GOLD_CACHE_MAX_AGE_SECONDS = 24 * 3600  # 契约：每日首次请求或超过 24h 才重新抓


def _gold_row_to_payload(row, history, stale=False, fetch_error=""):
    price = round(float(row["price"] or 0), 2) if row else 0.0
    payload = {
        "date": _v024_day(row["date"]) if row else "",
        "price": price,
        "changePct": round(float(row["change_pct"] or 0), 2) if row else 0.0,
        "source": _v024_str(row["source"], 64) if row else "",
        "sourceUrl": _v024_str(row["source_url"], 512) if row else "",
        "fetchedAt": _v024_str(row["fetched_at"], 32) if row else "",
        # v0.16.24 前端兼容别名：A2 适配层读 priceCNYPerGram / updatedAt
        "priceCNYPerGram": price,
        "updatedAt": _v024_str(row["fetched_at"], 32) if row else "",
        "stale": bool(stale),
        "history": history,
    }
    if fetch_error:
        payload["fetchError"] = fetch_error
    return payload


def get_latest_gold_price():
    """取最近一次成功抓取（全局表，无 uid 过滤——契约明确豁免）。"""
    conn = get_conn()
    try:
        row = conn.execute(
            "SELECT * FROM gold_prices ORDER BY date DESC, fetched_at DESC LIMIT 1"
        ).fetchone()
        history_rows = conn.execute(
            "SELECT date, price, change_pct FROM gold_prices "
            "ORDER BY date DESC LIMIT 7"
        ).fetchall()
        history = [
            {
                "date": _v024_day(r["date"]),
                "price": round(float(r["price"] or 0), 2),
                "changePct": round(float(r["change_pct"] or 0), 2),
            }
            for r in reversed(history_rows)
        ]
        return row, history
    finally:
        conn.close()


def _gold_is_fresh(row):
    """24h 内抓过就算新鲜；fetched_at 脏值一律当过期（宁可多抓一次，不给旧价）。"""
    if row is None:
        return False
    fetched = _v024_str(row["fetched_at"], 32).replace("T", " ")
    try:
        moment = datetime.datetime.strptime(fetched[:19], "%Y-%m-%d %H:%M:%S")
    except (TypeError, ValueError):
        return False
    age = (datetime.datetime.now() - moment).total_seconds()
    return -60 <= age <= GOLD_CACHE_MAX_AGE_SECONDS  # 允许 60s 时钟回拨


def list_gold_history(days=7):
    """近 N 日金价走势（升序）；独立给 /api/gold/history 用，不触发上游抓取。"""
    size = max(1, min(int(days or 7), 31))
    conn = get_conn()
    try:
        rows = conn.execute(
            "SELECT date, price, change_pct FROM gold_prices "
            "ORDER BY date DESC LIMIT ?", (size,)
        ).fetchall()
        return [
            {
                "date": _v024_day(r["date"]),
                "price": round(float(r["price"] or 0), 2),
                "priceCNYPerGram": round(float(r["price"] or 0), 2),
                "changePct": round(float(r["change_pct"] or 0), 2),
            }
            for r in reversed(rows)
        ]
    finally:
        conn.close()


def get_gold_price(force_refresh=False):
    """对外金价查询：命中 24h 缓存直接回；否则抓一次，失败降级为旧值 + stale:true。

    返回 (payload, error)：error 非空表示「一条历史都没有且抓取失败」，上层转 503。
    注意本函数**不**用 cache_ext：gold_prices 表本身就是跨进程共享的持久缓存，
    比进程内 memoize 更适合「每日一次」语义，且天然满足多 worker 一致。
    """
    import gold_service  # 局部 import：测试可直接 monkeypatch 该模块的 fetch 函数计数

    row, history = get_latest_gold_price()
    if not force_refresh and _gold_is_fresh(row):
        return _gold_row_to_payload(row, history, stale=False), None

    fetch_error = ""
    try:
        result = gold_service.fetch_gold_price_cny()
        target_date = _v024_day(result.get("asOf")) or datetime.date.today().isoformat()
        fetched_at = _feedback_now()
        conn = get_conn()
        try:
            with conn:
                # INSERT OR IGNORE + UPDATE 代替 UPSERT：MySQL 方言层对 ON CONFLICT 支持不一致
                conn.execute(
                    "INSERT OR IGNORE INTO gold_prices "
                    "(date, price, change_pct, source, source_url, fetched_at) "
                    "VALUES (?, ?, ?, ?, ?, ?)",
                    (
                        target_date,
                        round(float(result["price"]), 2),
                        round(float(result.get("changePct") or 0), 2),
                        _v024_str(result.get("source"), 64),
                        _v024_str(result.get("sourceUrl"), 512),
                        fetched_at,
                    ),
                )
                conn.execute(
                    "UPDATE gold_prices SET price = ?, change_pct = ?, source = ?, "
                    "source_url = ?, fetched_at = ? WHERE date = ?",
                    (
                        round(float(result["price"]), 2),
                        round(float(result.get("changePct") or 0), 2),
                        _v024_str(result.get("source"), 64),
                        _v024_str(result.get("sourceUrl"), 512),
                        fetched_at,
                        target_date,
                    ),
                )
        finally:
            conn.close()
        row, history = get_latest_gold_price()
        return _gold_row_to_payload(row, history, stale=False), None
    except Exception as exc:  # noqa: BLE001 - 外部依赖任何异常都必须降级，绝不 500
        fetch_error = str(exc)[:200] or exc.__class__.__name__
        if row is not None:
            return _gold_row_to_payload(row, history, stale=True, fetch_error=fetch_error), None
        return None, "金价数据暂不可用：%s" % fetch_error


# ---------------- v0.16.24-B 订阅：CRUD / 到期扣款 / 提醒状态机 / 审计 ----------------

SUBSCRIPTION_BILLING_CYCLES = ("monthly", "quarterly", "yearly", "custom")
SUBSCRIPTION_STATUSES = ("active", "paused", "cancelled")
SUBSCRIPTION_REMINDER_STATES = ("pending", "kept", "cancelled")
SUBSCRIPTION_REMINDER_DAYS = 5
SUBSCRIPTION_AUDIT_ACTIONS = (
    "create", "update", "delete", "debit", "kept", "cancelled", "no_debit", "remind",
)
DEFAULT_BILLING_CYCLE = "monthly"


def _row_to_subscription(row):
    if row is None:
        return None
    d = dict(row)
    d["amount"] = round(float(d.get("amount") or 0), 2)
    d["cycle_days"] = int(d.get("cycle_days") or 0)
    d["auto_debit"] = 1 if int(d.get("auto_debit") or 0) == 1 else 0
    d["is_overdue"] = _days_until(d.get("next_charge_date")) < 0
    d["days_until_charge"] = _days_until(d.get("next_charge_date"))
    return d


def _days_until(date_value):
    """距下次扣款天数：负数=已逾期；日期脏值按 9999 处理（不触发提醒/扣款）。"""
    target = _v024_parse_day(date_value)
    if target is None:
        return 9999
    return (target - datetime.date.today()).days


def _audit_subscription(conn, uid, sub_id, sub_name, action, **extra):
    """写订阅审计。调用方必须在同一个 with conn: 事务里，失败一起回滚。"""
    conn.execute(
        "INSERT INTO subscription_audit "
        "(user_id, subscription_id, subscription_name, action, amount, account, "
        " record_id, due_date, detail, created_at) "
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (
            int(uid),
            int(sub_id or 0),
            _v024_str(sub_name, 255),
            _v024_str(action, 32),
            round(float(extra.get("amount") or 0), 2),
            _v024_str(extra.get("account"), 255),
            extra.get("record_id"),
            _v024_day(extra.get("due_date")),
            _v024_str(extra.get("detail"), 255),
            _feedback_now(),
        ),
    )


def list_subscriptions(status=None):
    """按 uid 列出订阅；可选 status 过滤。绝不返回别人的订阅。"""
    conn = get_conn()
    try:
        sql = "SELECT * FROM subscriptions WHERE user_id = ?"
        params = [_uid()]
        if status:
            sql += " AND status = ?"
            params.append(status)
        sql += " ORDER BY next_charge_date ASC, id DESC"
        return [_row_to_subscription(r) for r in conn.execute(sql, params).fetchall()]
    finally:
        conn.close()


def get_subscription(subscription_id):
    conn = get_conn()
    try:
        row = conn.execute(
            "SELECT * FROM subscriptions WHERE id = ? AND user_id = ?",
            (int(subscription_id), _uid()),
        ).fetchone()
        return _row_to_subscription(row)
    finally:
        conn.close()


def _subscription_values(data, creating=False, existing=None):
    """把外部 payload 归一成列值；未给的字段沿用一个字段或合法默认。"""
    base = existing or {}
    billing_cycle = _v024_str(data.get("billing_cycle"), 16)
    if billing_cycle not in SUBSCRIPTION_BILLING_CYCLES:
        billing_cycle = _v024_str(base.get("billing_cycle"), 16)
        if billing_cycle not in SUBSCRIPTION_BILLING_CYCLES:
            billing_cycle = DEFAULT_BILLING_CYCLE
    status = _v024_str(data.get("status"), 16)
    if status not in SUBSCRIPTION_STATUSES:
        status = _v024_str(base.get("status"), 16)
        if status not in SUBSCRIPTION_STATUSES:
            status = "active"
    reminder_state = _v024_str(data.get("reminder_state"), 16)
    if reminder_state not in SUBSCRIPTION_REMINDER_STATES:
        reminder_state = _v024_str(base.get("reminder_state"), 16)
        if reminder_state not in SUBSCRIPTION_REMINDER_STATES:
            reminder_state = "pending"
    if "auto_debit" in data:
        auto_debit = 1 if data.get("auto_debit") in (1, True, "1", "true", "True", "on") else 0
    else:
        auto_debit = int(base.get("auto_debit") or 0) if existing else 1

    if "amount" in data and data.get("amount") is not None:
        amount = round(float(data.get("amount") or 0), 2)
    else:
        amount = round(float(base.get("amount") or 0), 2) if existing else 0.0

    next_date = (
        _v024_day(data.get("next_charge_date"))
        if "next_charge_date" in data
        else _v024_day(base.get("next_charge_date"))
    )
    values = {
        "name": _v024_str(data.get("name"), 255) if "name" in data else _v024_str(base.get("name"), 255),
        "amount": amount,
        "account": _v024_str(data.get("account"), 255) if "account" in data else _v024_str(base.get("account"), 255),
        "billing_cycle": billing_cycle,
        "cycle_days": (
            int(data.get("cycle_days") or 0)
            if "cycle_days" in data
            else int(base.get("cycle_days") or 0)
        ),
        "next_charge_date": next_date,
        "status": status,
        "auto_debit": auto_debit,
        "reminder_state": reminder_state,
        "note": _v024_str(data.get("note"), 255) if "note" in data else _v024_str(base.get("note"), 255),
    }
    if not values["account"]:
        values["account"] = DEFAULT_ACCOUNT
    # 改了扣款日期 = 新的一轮，提醒状态回 pending（否则 kept 会永久吃掉提醒）
    if existing and "next_charge_date" in data and _v024_day(base.get("next_charge_date")) != next_date:
        values["reminder_state"] = "pending"
    return values


def create_subscription(data):
    uid = _uid()
    values = _subscription_values(data, creating=True)
    now = _feedback_now()
    conn = get_conn()
    try:
        with conn:
            cur = conn.execute(
                "INSERT INTO subscriptions "
                "(user_id, name, amount, account, billing_cycle, cycle_days, "
                " next_charge_date, status, auto_debit, reminder_state, note, "
                " created_at, updated_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    uid, values["name"], values["amount"], values["account"],
                    values["billing_cycle"], values["cycle_days"], values["next_charge_date"],
                    values["status"], values["auto_debit"], values["reminder_state"],
                    values["note"], now, now,
                ),
            )
            _audit_subscription(
                conn, uid, cur.lastrowid, values["name"], "create",
                amount=values["amount"], account=values["account"],
                due_date=values["next_charge_date"], detail="创建订阅",
            )
            sid = int(cur.lastrowid)
        return get_subscription(sid)
    finally:
        conn.close()


def update_subscription(subscription_id, data):
    uid = _uid()
    sid = int(subscription_id)
    conn = get_conn()
    try:
        row = conn.execute(
            "SELECT * FROM subscriptions WHERE id = ? AND user_id = ?", (sid, uid)
        ).fetchone()
        if row is None:
            return None
        values = _subscription_values(data, creating=False, existing=dict(row))
        with conn:
            conn.execute(
                "UPDATE subscriptions SET name = ?, amount = ?, account = ?, "
                "billing_cycle = ?, cycle_days = ?, next_charge_date = ?, status = ?, "
                "auto_debit = ?, reminder_state = ?, note = ?, updated_at = ? "
                "WHERE id = ? AND user_id = ?",
                (
                    values["name"], values["amount"], values["account"],
                    values["billing_cycle"], values["cycle_days"], values["next_charge_date"],
                    values["status"], values["auto_debit"], values["reminder_state"],
                    values["note"], _feedback_now(), sid, uid,
                ),
            )
            _audit_subscription(
                conn, uid, sid, values["name"], "update",
                amount=values["amount"], account=values["account"],
                due_date=values["next_charge_date"], detail="编辑订阅",
            )
        return get_subscription(sid)
    finally:
        conn.close()


def delete_subscription(subscription_id):
    """只删订阅本身，**绝不删历史账单**（契约红线）。审计留痕。"""
    uid = _uid()
    sid = int(subscription_id)
    conn = get_conn()
    try:
        row = conn.execute(
            "SELECT name FROM subscriptions WHERE id = ? AND user_id = ?", (sid, uid)
        ).fetchone()
        if row is None:
            return False
        with conn:
            conn.execute(
                "DELETE FROM subscriptions WHERE id = ? AND user_id = ?", (sid, uid)
            )
            _audit_subscription(
                conn, uid, sid, row["name"], "delete", detail="删除订阅（历史账单保留）"
            )
        return True
    finally:
        conn.close()


def respond_subscription(subscription_id, action):
    """用户对提醒的响应：kept=本次不再提醒、到期照扣；cancelled=彻底停扣。"""
    uid = _uid()
    sid = int(subscription_id)
    action = _v024_str(action, 16).lower()
    if action not in ("kept", "cancelled"):
        return None
    conn = get_conn()
    try:
        row = conn.execute(
            "SELECT * FROM subscriptions WHERE id = ? AND user_id = ?", (sid, uid)
        ).fetchone()
        if row is None:
            return None
        with conn:
            if action == "kept":
                conn.execute(
                    "UPDATE subscriptions SET reminder_state = 'kept', updated_at = ? "
                    "WHERE id = ? AND user_id = ?",
                    (_feedback_now(), sid, uid),
                )
            else:
                # 关自动续费：auto_debit=0 + status=cancelled，历史 records 一律不动
                conn.execute(
                    "UPDATE subscriptions SET auto_debit = 0, status = 'cancelled', "
                    "reminder_state = 'cancelled', updated_at = ? "
                    "WHERE id = ? AND user_id = ?",
                    (_feedback_now(), sid, uid),
                )
            _audit_subscription(
                conn, uid, sid, row["name"], action,
                amount=row["amount"], account=row["account"],
                due_date=row["next_charge_date"],
                detail="用户选择还需要（本次不再提醒）" if action == "kept"
                else "用户关闭自动续费（历史账单保留，需到 App/银行卡手动关闭服务）",
            )
        return get_subscription(sid)
    finally:
        conn.close()


def list_subscription_audit(limit=50):
    """审计日志（用户只能看自己的），供前端「扣款记录」展示与排障。"""
    conn = get_conn()
    try:
        size = max(1, min(int(limit or 50), 200))
        rows = conn.execute(
            "SELECT * FROM subscription_audit WHERE user_id = ? "
            "ORDER BY id DESC LIMIT ?",
            (_uid(), size),
        ).fetchall()
        return [dict(r) for r in rows]
    finally:
        conn.close()


def _add_months(day, months):
    """日期加月，31 号溢出自动落到月末（1/31 + 1 月 = 2/28）。"""
    month_index = day.month - 1 + months
    year = day.year + month_index // 12
    month = month_index % 12 + 1
    import calendar
    return datetime.date(year, month, min(day.day, calendar.monthrange(year, month)[1]))


def _next_charge_after(current_date, billing_cycle, cycle_days=0):
    """推进到严格晚于今天的下一次扣款日（最多 120 步，挡住脏数据死循环）。"""
    today = datetime.date.today()
    day = _v024_parse_day(current_date) or today
    for _ in range(120):
        if billing_cycle == "monthly":
            day = _add_months(day, 1)
        elif billing_cycle == "quarterly":
            day = _add_months(day, 3)
        elif billing_cycle == "yearly":
            day = _add_months(day, 12)
        else:
            step = int(cycle_days or 0) or 30
            day = day + datetime.timedelta(days=max(1, min(step, 3650)))
        if day > today:
            break
    return day.isoformat()


def process_subscription_dues(today=None):
    """登录/打开页面时的到期扫描（不做后台常驻任务）。

    契约核心：**先写审计 → 裸插 records → 联动余额 → 推进 next_charge_date**，
    四件事在同一个 with conn: 事务里，任何一步失败整单回滚，绝不出现
    「扣了钱但下次还扣」或「推进了日期但没账单」。

    返回值 {"debited": [...], "reminders": [...], "skipped": [...]}，
    skipped 供前端/排障看「关了自动续费所以没扣」的订阅，证明没有悄悄扣钱。
    """
    uid = _uid()
    today_text = _v024_day(today) or datetime.date.today().isoformat()
    conn = get_conn()
    debited, reminders, skipped = [], [], []
    try:
        rows = conn.execute(
            "SELECT * FROM subscriptions WHERE user_id = ? "
            "AND status IN ('active', 'paused') ORDER BY id ASC",
            (uid,),
        ).fetchall()
        with conn:
            for row in rows:
                sub = _row_to_subscription(row)
                due = sub["next_charge_date"]
                days_left = sub["days_until_charge"]
                sid = int(row["id"])

                # 已关闭自动续费 / 暂停：绝不扣款，写一条 no_debit 审计，绝静默
                if not sub["auto_debit"] or sub["status"] == "paused":
                    skipped.append({
                        "id": sid, "name": sub["name"], "reason": "auto_debit_off"
                        if not sub["auto_debit"] else "paused",
                    })
                    if sub["auto_debit"] == 0 and sub["status"] == "cancelled":
                        continue  # 已主动取消的不重复写审计
                    _audit_subscription(
                        conn, uid, sid, sub["name"], "no_debit",
                        amount=sub["amount"], account=sub["account"], due_date=due,
                        detail="自动扣款已关闭 / 订阅已暂停，本次未扣款",
                    )
                    continue

                # 到期扣款
                if due and days_left <= 0:
                    # 1) 审计先行（同事务；失败则连同扣款一起回滚）
                    _audit_subscription(
                        conn, uid, sid, sub["name"], "debit",
                        amount=sub["amount"], account=sub["account"], due_date=due,
                        detail="订阅到期自动扣款（账单与下次扣款日同事务落库）",
                    )
                    # 2) 分类兜底为「订阅 / 其他」
                    cat = conn.execute(
                        "SELECT id, name FROM categories WHERE user_id = ? AND name = ? "
                        "ORDER BY (parent_id IS NOT NULL), id LIMIT 1",
                        (uid, "订阅"),
                    ).fetchone()
                    if cat is None:
                        cat = conn.execute(
                            "SELECT id, name FROM categories WHERE user_id = ? AND name = ? "
                            "ORDER BY (parent_id IS NOT NULL), id LIMIT 1",
                            (uid, DEFAULT_CATEGORY),
                        ).fetchone()
                    category_name = cat["name"] if cat is not None else DEFAULT_CATEGORY
                    category_id = int(cat["id"]) if cat is not None else None
                    note_text = "订阅自动扣款 · %s" % sub["name"]
                    # 3) 裸插 records（与 add_record 同列同口径，但共用一个 conn/事务）
                    cur = conn.execute(
                        "INSERT INTO records "
                        "(user_id, amount, category, category_id, note, date, account, type, "
                        " formula, to_account, fee, is_reimbursable, reimbursed_amount, "
                        " total_reimbursement, image_path, exclude_from_stats, source, created_at) "
                        "VALUES (?, ?, ?, ?, ?, ?, ?, 'expense', '', '', 0, 0, 0, 0, '', 0, "
                        "'subscription', datetime('now','localtime'))",
                        (
                            uid, sub["amount"], category_name, category_id, note_text,
                            normalize_date(due), sub["account"],
                        ),
                    )
                    record_id = int(cur.lastrowid)
                    # 4) 联动余额（复用现有 _balance_effects，口径与手动记账完全一致）
                    _v024_apply_record_effects(
                        conn, "expense", sub["account"], "", sub["amount"], 0
                    )
                    # 5) 推进扣款日并重置提醒状态，为下一轮重新提醒
                    next_date = _next_charge_after(
                        due, sub["billing_cycle"], sub["cycle_days"]
                    )
                    conn.execute(
                        "UPDATE subscriptions SET next_charge_date = ?, last_charge_date = ?, "
                        "reminder_state = 'pending', updated_at = ? "
                        "WHERE id = ? AND user_id = ?",
                        (next_date, due, _feedback_now(), sid, uid),
                    )
                    # 6) 同步旁路元数据（失败不影响扣款主流程）
                    try:
                        _sync_write_meta(
                            conn, "record", _sync_entity_key(uid, record_id), str(record_id),
                            "upsert",
                            _sync_row_payload(conn, "records", "id = ?", (record_id,))
                            or {"user_id": uid, "id": record_id},
                            user_id=uid,
                        )
                        _sync_bulk_upsert(
                            conn, "account", "accounts", "user_id = ? AND name = ?",
                            (uid, sub["account"]), local_id_column="name", uid=uid,
                        )
                    except Exception:  # noqa: BLE001 - 旁路同步绝不影响钱
                        pass
                    debited.append({
                        "id": sid, "name": sub["name"], "amount": sub["amount"],
                        "account": sub["account"], "chargedDate": due,
                        "nextChargeDate": next_date, "recordId": record_id,
                    })
                    continue

                # 扣款前 5 天（含已逾期但 auto_debit 关掉的分支由上面 continue 处理）
                if (
                    sub["status"] == "active"
                    and sub["reminder_state"] == "pending"
                    and days_left <= SUBSCRIPTION_REMINDER_DAYS
                ):
                    reminders.append({
                        "id": sid, "name": sub["name"], "amount": sub["amount"],
                        "account": sub["account"], "nextChargeDate": due,
                        "daysUntilCharge": days_left,
                    })
                    _audit_subscription(
                        conn, uid, sid, sub["name"], "remind",
                        amount=sub["amount"], account=sub["account"], due_date=due,
                        detail="扣款前提醒（未响应则每次登录继续提醒）",
                    )
        return {"debited": debited, "reminders": reminders, "skipped": skipped}
    finally:
        conn.close()


# ---------------- v0.16.24-C 日程：CRUD / 按 uid 初始化法定节假日 / 农历原值 ----------------

SCHEDULE_CALENDAR_TYPES = ("solar", "lunar")
SCHEDULE_REPEAT_TYPES = ("yearly", "monthly", "none")

# 固定节假日表：契约要求 2026-2027，绝不调外部日历 API。
# 固定日期（每年同月日）用 (key, 名称, 月, 日)；农历/节气类用查表公历日期。
_HOLIDAY_FIXED = (
    ("newyear", "元旦", 1, 1),
    ("labour", "劳动节", 5, 1),
    ("national", "国庆节", 10, 1),
)
_HOLIDAY_TABLED = (
    ("spring", "春节", {2026: "2026-02-17", 2027: "2027-02-06"}),
    ("qingming", "清明节", {2026: "2026-04-05", 2027: "2027-04-05"}),
    ("dragonboat", "端午节", {2026: "2026-06-19", 2027: "2027-06-09"}),
    ("midautumn", "中秋节", {2026: "2026-09-25", 2027: "2027-09-15"}),
)
_HOLIDAY_YEARS = (2026, 2027)


def _iter_v024_holiday_rows():
    """产出 (holiday_key, 标题, 公历日期)，每年 7 个节日，两年共 14 条/用户。"""
    for year in _HOLIDAY_YEARS:
        for key, title, month, day in _HOLIDAY_FIXED:
            yield ("%s-%d" % (key, year), "%s %d" % (title, year),
                   datetime.date(year, month, day).isoformat())
        for key, title, dates in _HOLIDAY_TABLED:
            value = dates.get(year)
            if value:
                yield ("%s-%d" % (key, year), "%s %d" % (title, year), value)


def _seed_v024_holidays(conn, uid):
    """按 uid 补默认节假日：INSERT OR IGNORE + 唯一键，重复执行零副作用。

    用户手动删掉的某条默认节日不会因重启复活（holiday_key 已被删掉），
    这比「COUNT(*)==0 才补」更尊重用户操作。
    """
    for key, title, day in _iter_v024_holiday_rows():
        conn.execute(
            "INSERT OR IGNORE INTO schedules "
            "(user_id, title, date, calendar_type, lunar_date, time, repeat_rule, "
            " note, holiday_key, is_holiday, created_at) "
            "VALUES (?, ?, ?, 'solar', '', '', 'yearly', ?, ?, 1, ?)",
            (int(uid), title, day, "法定节假日（固定表，非外部接口）", key, _feedback_now()),
        )


def _seed_v024_holidays_for_all_users(conn):
    """init_db() 里给所有已存在用户补节日；新用户由 ensure_holiday_schedules 兜底。"""
    try:
        users = conn.execute("SELECT id FROM users").fetchall()
    except Exception:  # noqa: BLE001 - 老库异常不能挡住建表
        return
    for user in users:
        _seed_v024_holidays(conn, int(user["id"]))


def ensure_holiday_schedules(user_id=None):
    """登录 / 打开日程页时调用：新注册用户也能拿到自己的默认节假日。"""
    uid = _resolve_user_id(user_id)
    conn = get_conn()
    try:
        with conn:
            _seed_v024_holidays(conn, uid)
    finally:
        conn.close()


def _row_to_schedule(row):
    if row is None:
        return None
    d = dict(row)
    keys = row.keys()
    # 库内列叫 repeat_rule（避开 MySQL 保留字），对外契约字段仍是 repeat
    d["repeat"] = d.get("repeat_rule") or "none"
    d.pop("repeat_rule", None)
    # 前端提交用 lunar，库内列叫 lunar_date；两个名字都回，避免前端猜字段名
    d["lunar"] = d.get("lunar_date") or ""
    # C2 前端传来的农历原值整包透传：lunar_year/month/day/is_leap/text
    raw_meta = d.get("lunar_meta") or ""
    if raw_meta:
        try:
            parsed = json.loads(raw_meta)
            if isinstance(parsed, dict):
                for key in ("lunar_year", "lunar_month", "lunar_day",
                            "lunar_is_leap", "lunar_text"):
                    if key in parsed:
                        d[key] = parsed[key]
        except (TypeError, ValueError):
            pass
    d["is_holiday"] = int(d.get("is_holiday") or 0)
    d["user_id"] = int(d.get("user_id") or 0)
    if "holiday_key" not in keys:
        d["holiday_key"] = None
    return d


def list_schedules(date=None, month=None, include_holidays=True):
    """按 uid 列出日程；?date=YYYY-MM-DD / ?month=YYYY-MM 可选过滤。"""
    conn = get_conn()
    try:
        sql = "SELECT * FROM schedules WHERE user_id = ?"
        params = [_uid()]
        if not include_holidays:
            sql += " AND COALESCE(is_holiday, 0) = 0"
        if date:
            sql += " AND date = ?"
            params.append(_v024_day(date))
        if month:
            sql += " AND substr(date, 1, 7) = ?"
            params.append(_v024_str(month, 7)[:7])
        sql += " ORDER BY date ASC, time ASC, id ASC"
        return [_row_to_schedule(r) for r in conn.execute(sql, params).fetchall()]
    finally:
        conn.close()


def list_schedules_for_day(day=None):
    """登录提醒 / 首页日历当天列表：只返回当前 uid 当天的日程。"""
    target = _v024_day(day) or datetime.date.today().isoformat()
    conn = get_conn()
    try:
        rows = conn.execute(
            "SELECT * FROM schedules WHERE user_id = ? AND date = ? "
            "ORDER BY is_holiday DESC, time ASC, id ASC",
            (_uid(), target),
        ).fetchall()
        return [_row_to_schedule(r) for r in rows]
    finally:
        conn.close()


def get_schedule(schedule_id):
    conn = get_conn()
    try:
        row = conn.execute(
            "SELECT * FROM schedules WHERE id = ? AND user_id = ?",
            (int(schedule_id), _uid()),
        ).fetchone()
        return _row_to_schedule(row)
    finally:
        conn.close()


def _v024_lunar_meta(data, old_meta=""):
    """把 C2 的农历原值收进一个 JSON 列；没传新值时沿用它。"""
    keys = ("lunar_year", "lunar_month", "lunar_day", "lunar_is_leap", "lunar_text")
    if not any(key in data for key in keys):
        return old_meta or ""
    payload = {}
    if old_meta:
        try:
            old = json.loads(old_meta)
            if isinstance(old, dict):
                payload.update(old)
        except (TypeError, ValueError):
            pass
    for key in keys:
        if key in data:
            payload[key] = data.get(key)
    try:
        return json.dumps(payload, ensure_ascii=False)[:500]
    except (TypeError, ValueError):
        return ""


def create_schedule(data):
    uid = _uid()
    calendar_type = _v024_str(data.get("calendar_type"), 16)
    if calendar_type not in SCHEDULE_CALENDAR_TYPES:
        calendar_type = "solar"
    repeat_type = _v024_str(data.get("repeat"), 16)
    if repeat_type not in SCHEDULE_REPEAT_TYPES:
        repeat_type = "none"
    conn = get_conn()
    try:
        with conn:
            cur = conn.execute(
                "INSERT INTO schedules "
                "(user_id, title, date, calendar_type, lunar_date, lunar_meta, time, repeat_rule, "
                " note, holiday_key, is_holiday, created_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, ?)",
                (
                    uid,
                    _v024_str(data.get("title"), 255),
                    _v024_day(data.get("date")),
                    calendar_type,
                    _v024_str(data.get("lunar"), 64)
                    or _v024_str(data.get("lunarDate"), 64)
                    or _v024_str(data.get("lunar_text"), 64),
                    _v024_lunar_meta(data),
                    _v024_str(data.get("time"), 16),
                    repeat_type,
                    _v024_str(data.get("note"), 255),
                    _feedback_now(),
                ),
            )
            sid = int(cur.lastrowid)
        return get_schedule(sid)
    finally:
        conn.close()


def update_schedule(schedule_id, data):
    uid = _uid()
    sid = int(schedule_id)
    conn = get_conn()
    try:
        old = conn.execute(
            "SELECT * FROM schedules WHERE id = ? AND user_id = ?", (sid, uid)
        ).fetchone()
        if old is None:
            return None
        calendar_type = (
            _v024_str(data.get("calendar_type"), 16)
            if "calendar_type" in data else _v024_str(old["calendar_type"], 16)
        )
        if calendar_type not in SCHEDULE_CALENDAR_TYPES:
            calendar_type = "solar"
        repeat_type = (
            _v024_str(data.get("repeat"), 16) if "repeat" in data
            else _v024_str(old["repeat_rule"], 16)
        )
        if repeat_type not in SCHEDULE_REPEAT_TYPES:
            repeat_type = "none"
        lunar_value = (
            _v024_str(data.get("lunar"), 64) or _v024_str(data.get("lunarDate"), 64)
            if ("lunar" in data or "lunarDate" in data)
            else _v024_str(old["lunar_date"], 64)
        )
        with conn:
            conn.execute(
                "UPDATE schedules SET title = ?, date = ?, calendar_type = ?, "
                "lunar_date = ?, lunar_meta = ?, time = ?, repeat_rule = ?, note = ? "
                "WHERE id = ? AND user_id = ?",
                (
                    _v024_str(data.get("title"), 255) if "title" in data
                    else _v024_str(old["title"], 255),
                    _v024_day(data.get("date")) if "date" in data else _v024_day(old["date"]),
                    calendar_type,
                    lunar_value,
                    _v024_lunar_meta(data, _v024_str(old["lunar_meta"], 500)),
                    _v024_str(data.get("time"), 16) if "time" in data
                    else _v024_str(old["time"], 16),
                    repeat_type,
                    _v024_str(data.get("note"), 255) if "note" in data
                    else _v024_str(old["note"], 255),
                    sid, uid,
                ),
            )
        return get_schedule(sid)
    finally:
        conn.close()


def delete_schedule(schedule_id):
    uid = _uid()
    conn = get_conn()
    try:
        with conn:
            cursor = conn.execute(
                "DELETE FROM schedules WHERE id = ? AND user_id = ?",
                (int(schedule_id), uid),
            )
        return cursor.rowcount > 0
    finally:
        conn.close()


def get_net_worth():
    """账户维度净资产（v0.16.27 修正：netWorth 就是换算后的人民币净资产）。

    * 亲情账户（account_type='family'）**整体排除**：钱是赠卡方出的。
    * 信贷账户 balance 已是负数欠款，自然计入负债。
    * **所有账户先按当日汇率折算成 CNY 再汇总**：totalAssets / totalLiabilities /
      netWorth / totalCNY 四个字段全部是人民币口径，且恒满足
      `netWorth == totalCNY == totalAssets - totalLiabilities`。
      把美元原币直接加进人民币净资产是财务错误，不再这么做。
    * 全站 CNY 时换算率为 1，四个字段与改前**逐位一致**（向后兼容不受影响）。
    * 换算失败的账户进 unconverted，不计入任何汇总数字（明确标注，不静默丢弃）。
    * byCurrency[] 保留原币分组金额（amount），供用户查看自己账户的实际原币。

    v0.16.28 多币种开关（默认关闭）：
    * 关闭时 **不查汇率**，所有 balance 按原数值汇总，四个总额字段与 v0.16.26 逐位一致
      （CNY-only 用户的数字与改前完全相同）；`currency` 固定 CNY。
    * 开启时总额口径是用户「主货币」(`currency_pref:<uid>.primary`)，`totalCNY`
      仅作为兼容别名保留。
    * byCurrency[] 新增 `raw`（原币）与 `converted`（目标货币，关闭时等于 raw）；
      `converted` 由旧布尔量改为金额（契约要求），成功与否见 `rateOk`。
    """
    from decimal import Decimal

    pref = get_currency_pref(_uid())
    enabled = bool(pref["enabled"])
    target = pref["primary"] if enabled else DEFAULT_CURRENCY

    accounts = list_accounts()  # 内部已做跨月额度重置
    excluded_family = []
    rate_cache = {}
    by_currency = {}
    converted_values = []  # 每个可换算账户折算后的目标货币值（带正负），用于拆资产/负债
    any_stale = False
    rate_sources = set()

    for acc in accounts:
        if acc.get("account_kind") == "family":
            excluded_family.append(acc.get("name"))
            continue
        value = float(acc.get("balance") or 0) + float(acc.get("market_value") or 0)
        code = _v027_clean_currency(acc.get("currency"))
        bucket = by_currency.setdefault(code, {
            "raw": 0.0, "cny": 0.0, "names": [], "rate": None,
            "stale": False, "source": "", "date": "", "ok": True,
        })
        bucket["raw"] += value
        bucket["names"].append(acc.get("name"))

        if not enabled:
            # v0.16.28：多币种关闭 → 不查汇率、不做换算，原数值直接参与汇总
            cny_value = value
            rate = 1.0 if code == target else None
            stale, source, rate_date, converted = False, "", "", True
        elif code == target:
            cny_value = value
            rate, stale, source, rate_date, converted = 1.0, False, "identity", "", True
        else:
            # 同币种只查一次汇率：失败时不会对每个账户重复打上游
            if code not in rate_cache:
                rate_cache[code] = get_exchange_rate(code, target)
            payload, error = rate_cache[code]
            converted = payload is not None and error is None and bool(payload.get("rate"))
            if converted:
                rate = payload["rate"]
                stale = bool(payload.get("stale"))
                source = str(payload.get("source") or "")
                rate_date = str(payload.get("date") or "")
                cny_value = float(
                    (Decimal(str(value)) * Decimal(str(rate))).quantize(Decimal("0.00000001"))
                )
                if stale:
                    any_stale = True
                if source:
                    rate_sources.add(source)
            else:
                cny_value = 0.0
                rate, stale, source, rate_date = None, False, "", ""

        if converted:
            bucket["cny"] += cny_value
            bucket["rate"] = rate
            bucket["stale"] = bucket["stale"] or stale
            bucket["source"] = source or bucket["source"]
            bucket["date"] = rate_date or bucket["date"]
            converted_values.append(cny_value)
        else:
            bucket["ok"] = False

    # 折算后再分资产/负债：保证四个汇总字段口径一致且恒等式成立
    total_assets = sum(item for item in converted_values if item >= 0)
    total_liabilities = sum(-item for item in converted_values if item < 0)
    total_assets_out = round(total_assets, 2)
    total_liabilities_out = round(total_liabilities, 2)
    total_cny_out = round(total_assets_out - total_liabilities_out, 2)

    by_currency_out = []
    unconverted = []
    for code in sorted(by_currency):
        bucket = by_currency[code]
        by_currency_out.append({
            "currency": code,
            "amount": round(bucket["raw"], 2),
            # v0.16.28：raw 原币 / converted 目标货币金额（关闭时等于 raw）
            "raw": round(bucket["raw"], 2),
            "converted": round(bucket["cny"], 2),
            "rate": round(bucket["rate"], 8) if bucket["rate"] is not None else None,
            "amountCNY": round(bucket["cny"], 2),
            "rateOk": bucket["ok"],
            "stale": bucket["stale"],
            "source": bucket["source"],
            "date": bucket["date"],
            "accounts": bucket["names"],
        })
        if not bucket["ok"]:
            unconverted.append({
                "currency": code,
                "amount": round(bucket["raw"], 2),
                "accounts": bucket["names"],
                "reason": "exchange_rate_unavailable",
            })

    return {
        "scope": "accounts_only",
        "totalAssets": total_assets_out,
        "totalLiabilities": total_liabilities_out,
        "netWorth": total_cny_out,
        "excludedFamilyAccounts": excluded_family,
        "accountCount": len(accounts),
        # v0.16.27 新增
        "totalCNY": total_cny_out,
        "byCurrency": by_currency_out,
        "unconverted": unconverted,
        "rateStale": any_stale,
        "rateSource": ",".join(sorted(rate_sources)) if rate_sources else "",
        # v0.16.28 新增：开关 + 目标货币（关闭时固定 CNY）
        "enabled": enabled,
        "currency": target,
    }


# ============================================================================
# v0.16.27 多币种：幂等迁移 + 币种元数据 + 汇率缓存/降级 + 金额换算
# 只做「ADD COLUMN / CREATE TABLE IF NOT EXISTS」，既有表结构与既有列零改动。
# ============================================================================

DEFAULT_CURRENCY = "CNY"
FX_CACHE_MAX_AGE_SECONDS = 24 * 3600


def _v027_clean_currency(value):
    """DB 里的 currency 值归一：NULL / 空 / 非法一律回落 CNY（老账户零影响）。"""
    import exchange_service

    code = exchange_service.normalize_code(value)
    return code if code and exchange_service.is_supported(code) else DEFAULT_CURRENCY


def _migrate_v027_currency(conn):
    """幂等迁移：accounts / records 各加 1 列 currency，新建全局 exchange_rates 表。

    exchange_rates 与 gold_prices 同属**全局共享表**（无 user_id，date+base+quote 唯一）。
    SQLite 走 PRAGMA 守卫；MySQL 走 _phase2_exec_ddl 吞「重复列 / 已存在」错误。
    """
    import exchange_service  # noqa: F401 - 触发常量初始化，确保 DEFAULT_CURRENCY 可用

    mysql = sqlalchemy_db.is_mysql_runtime()
    if mysql:
        _phase2_exec_ddl(
            conn, "ALTER TABLE accounts ADD COLUMN currency VARCHAR(8) NOT NULL DEFAULT 'CNY'"
        )
        _phase2_exec_ddl(
            conn, "ALTER TABLE records ADD COLUMN currency VARCHAR(8) NOT NULL DEFAULT 'CNY'"
        )
        _phase2_exec_ddl(
            conn,
            "CREATE TABLE IF NOT EXISTS exchange_rates ("
            "  date       VARCHAR(16)  NOT NULL,"
            "  base       VARCHAR(8)   NOT NULL,"
            "  quote      VARCHAR(8)   NOT NULL,"
            "  rate       DOUBLE       NOT NULL,"
            "  fetched_at VARCHAR(32)  NOT NULL DEFAULT '',"
            "  source     VARCHAR(64)  NOT NULL DEFAULT '',"
            "  PRIMARY KEY (date, base, quote)"
            ")",
        )
    else:
        account_cols = [row["name"] for row in conn.execute("PRAGMA table_info(accounts)")]
        record_cols = [row["name"] for row in conn.execute("PRAGMA table_info(records)")]
        if "currency" not in account_cols:
            conn.execute("ALTER TABLE accounts ADD COLUMN currency TEXT NOT NULL DEFAULT 'CNY'")
            print("[v0.16.27] accounts 已补列 currency", flush=True)
        if "currency" not in record_cols:
            conn.execute("ALTER TABLE records ADD COLUMN currency TEXT NOT NULL DEFAULT 'CNY'")
            print("[v0.16.27] records 已补列 currency", flush=True)
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS exchange_rates (
                date       TEXT NOT NULL,
                base       TEXT NOT NULL,
                quote      TEXT NOT NULL,
                rate       REAL NOT NULL,
                fetched_at TEXT NOT NULL DEFAULT '',
                source     TEXT NOT NULL DEFAULT '',
                PRIMARY KEY (date, base, quote)
            )
            """
        )
    _phase2_exec_ddl(
        conn,
        "CREATE INDEX IF NOT EXISTS idx_exchange_rates_lookup "
        "ON exchange_rates (base, quote, date)",
    )


def _migrate_ai_isolation(conn):
    """幂等迁移：ai_feedback / ai_memory / ai_correction_log 补 user_id（v0.16.53）。

    老库这三张表没有 user_id，读写全部按当前用户隔离，历史数据默认归 1 号管理员。
    SQLite 走 PRAGMA 守卫；MySQL 走 _phase2_exec_ddl 吞「重复列」错误。
    """
    mysql = sqlalchemy_db.is_mysql_runtime()
    for table in ("ai_feedback", "ai_memory", "ai_correction_log"):
        if mysql:
            _phase2_exec_ddl(
                conn,
                "ALTER TABLE %s ADD COLUMN user_id BIGINT NOT NULL DEFAULT 1" % table,
            )
        else:
            columns = [row["name"] for row in conn.execute("PRAGMA table_info(%s)" % table)]
            if columns and "user_id" not in columns:
                conn.execute(
                    "ALTER TABLE %s ADD COLUMN user_id INTEGER NOT NULL DEFAULT 1" % table
                )
                print("[v0.16.53] %s 已补列 user_id" % table, flush=True)
    _phase2_exec_ddl(
        conn,
        "CREATE INDEX IF NOT EXISTS idx_ai_memory_user ON ai_memory (user_id, id)",
    )
    _phase2_exec_ddl(
        conn,
        "CREATE INDEX IF NOT EXISTS idx_ai_correction_user ON ai_correction_log (user_id, id)",
    )
    _phase2_exec_ddl(
        conn,
        "CREATE INDEX IF NOT EXISTS idx_ai_feedback_user ON ai_feedback (user_id, status)",
    )


def _migrate_v01655_archive(conn):
    """幂等迁移：debts.archived_at / records.reimbursement_archived（v0.16.55 归档）。

    SQLite 走 PRAGMA 守卫；MySQL 走 _phase2_exec_ddl 吞「重复列」错误。
    """
    mysql = sqlalchemy_db.is_mysql_runtime()
    if mysql:
        _phase2_exec_ddl(
            conn, "ALTER TABLE debts ADD COLUMN archived_at VARCHAR(32) NOT NULL DEFAULT ''"
        )
        _phase2_exec_ddl(
            conn,
            "ALTER TABLE records ADD COLUMN reimbursement_archived TINYINT NOT NULL DEFAULT 0",
        )
        return
    cols = [row["name"] for row in conn.execute("PRAGMA table_info(debts)")]
    if cols and "archived_at" not in cols:
        conn.execute("ALTER TABLE debts ADD COLUMN archived_at TEXT NOT NULL DEFAULT ''")
        print("[v0.16.55] debts 已补列 archived_at", flush=True)
    cols = [row["name"] for row in conn.execute("PRAGMA table_info(records)")]
    if cols and "reimbursement_archived" not in cols:
        conn.execute(
            "ALTER TABLE records ADD COLUMN reimbursement_archived INTEGER NOT NULL DEFAULT 0"
        )
        print("[v0.16.55] records 已补列 reimbursement_archived", flush=True)


def list_currencies():
    """币种元数据全量 + 常用置顶；内置常量，不依赖外部 API 返回结构。"""
    import exchange_service

    return exchange_service.list_currencies()


def get_currency(code):
    """单币种元数据；未知币种返回 None。"""
    import exchange_service

    return exchange_service.get_currency(code)


def _v027_fresh(row):
    """24h 内抓过算新鲜；fetched_at 脏值一律当过期（宁可多抓一次，不用坏值）。"""
    if row is None:
        return False
    fetched = str(row.get("fetched_at") or "").replace("T", " ")
    try:
        moment = datetime.datetime.strptime(fetched[:19], "%Y-%m-%d %H:%M:%S")
    except (TypeError, ValueError):
        return False
    age = (datetime.datetime.now() - moment).total_seconds()
    return -60 <= age <= FX_CACHE_MAX_AGE_SECONDS


def _v027_load_cny_rows():
    """读全局汇率表，按 quote 取最近一条（date 越大越新）。"""
    conn = get_conn()
    try:
        rows = conn.execute(
            "SELECT date, base, quote, rate, fetched_at, source "
            "FROM exchange_rates WHERE base = ? ORDER BY date DESC, fetched_at DESC",
            (DEFAULT_CURRENCY,),
        ).fetchall()
    finally:
        conn.close()
    result = {}
    for row in rows:
        quote = str(row["quote"] or "").upper()
        if quote and quote not in result:
            result[quote] = dict(row)
    return result


def _v027_save_rates(date_text, rates, source="frankfurter"):
    """落表：INSERT OR IGNORE + UPDATE（与 gold_prices 同款，规避 MySQL UPSERT 方言差异）。"""
    fetched_at = _feedback_now()
    conn = get_conn()
    try:
        with conn:
            for quote, rate in (rates or {}).items():
                code = _v027_clean_currency(quote)
                if code == DEFAULT_CURRENCY:
                    continue
                value = round(float(rate), 10)
                conn.execute(
                    "INSERT OR IGNORE INTO exchange_rates "
                    "(date, base, quote, rate, fetched_at, source) VALUES (?, ?, ?, ?, ?, ?)",
                    (date_text, DEFAULT_CURRENCY, code, value, fetched_at, source),
                )
                conn.execute(
                    "UPDATE exchange_rates SET rate = ?, fetched_at = ?, source = ? "
                    "WHERE date = ? AND base = ? AND quote = ?",
                    (value, fetched_at, source, date_text, DEFAULT_CURRENCY, code),
                )
    finally:
        conn.close()


def _v027_payload_from_rows(base, quote, rows, stale):
    """把 CNY 锚定行组装成 API 出参；date 取最保守的一条，source 汇总去重。"""
    import exchange_service

    codes = [code for code in (base, quote) if code != DEFAULT_CURRENCY]
    picked = [rows[code] for code in codes if code in rows]
    cny_rates = {code: float(rows[code]["rate"]) for code in codes if code in rows}
    rate = exchange_service.cross_rate(base, quote, cny_rates)
    date_text = min((str(row.get("date") or "") for row in picked), default="")
    fetched_at = max((str(row.get("fetched_at") or "") for row in picked), default="")
    sources = sorted({str(row.get("source") or "") for row in picked if row.get("source")})
    source = sources[0] if len(sources) == 1 else ",".join(sources)
    return {
        "base": base,
        "quote": quote,
        "rate": float(rate),
        "date": date_text,
        "fetchedAt": fetched_at,
        "stale": bool(stale),
        "source": source,
    }


def _v027_payload_from_fallback(base, quote):
    """全无历史时的内置兜底：source='fallback' / stale=true。"""
    import exchange_service

    rate = exchange_service.cross_rate(base, quote, exchange_service.FALLBACK_RATES)
    return {
        "base": base,
        "quote": quote,
        "rate": float(rate),
        "date": exchange_service.FALLBACK_DATE,
        "fetchedAt": "",
        "stale": True,
        "source": "fallback",
    }


def get_exchange_rate(base, quote, force_refresh=False):
    """对外汇率查询，返回 (payload, error)。

    降级三分支（契约红线）：
      1. 当日/24h DB 缓存命中 -> 直接回，不打网络；
      2. 缓存过期 -> 真打 Frankfurter，成功落表后回；
      3. 抓取失败 -> 有历史值用最近值 + stale:true；全无历史用内置 fallback 表 +
         source:'fallback'；连 fallback 都没有才返回 error。
    """
    import exchange_service

    from_code = exchange_service.normalize_code(base)
    to_code = exchange_service.normalize_code(quote)
    for code in (from_code, to_code):
        if code is None or not exchange_service.is_supported(code):
            return None, "不支持的币种代码：%s" % (base if code == from_code else quote)

    if from_code == to_code:
        return {
            "base": from_code,
            "quote": to_code,
            "rate": 1.0,
            "date": datetime.date.today().isoformat(),
            "fetchedAt": "",
            "stale": False,
            "source": "identity",
        }, None

    needed = [code for code in (from_code, to_code) if code != DEFAULT_CURRENCY]
    rows = _v027_load_cny_rows()
    if not force_refresh and all(code in rows and _v027_fresh(rows[code]) for code in needed):
        return _v027_payload_from_rows(from_code, to_code, rows, stale=False), None

    try:
        result = exchange_service.fetch_rates(needed)
        missing = [code for code in needed if code not in result["rates"]]
        if missing:
            raise exchange_service.ExchangeFetchError(
                "汇率源缺少币种：%s" % ",".join(missing)
            )
        _v027_save_rates(result["date"], result["rates"], source=exchange_service.SOURCE_NAME)
        rows = _v027_load_cny_rows()
        return _v027_payload_from_rows(from_code, to_code, rows, stale=False), None
    except Exception as exc:  # noqa: BLE001 - 外部依赖任何异常都必须降级，绝不 500
        if all(code in rows for code in needed):
            return _v027_payload_from_rows(from_code, to_code, rows, stale=True), None
        fallback = exchange_service.FALLBACK_RATES
        if all(code in fallback for code in needed):
            return _v027_payload_from_fallback(from_code, to_code), None
        return None, "汇率暂不可用：%s" % (str(exc)[:160] or exc.__class__.__name__)


def convert_amount(amount, from_code, to_code):
    """金额换算，返回 (converted, rate, stale, source)；失败 converted=None。

    Decimal 计算，8 位小数精度；原币金额不由本函数改写入库。
    """
    from decimal import Decimal

    try:
        value = Decimal(str(amount))
    except (TypeError, ValueError, ArithmeticError):
        return None, None, False, ""
    payload, error = get_exchange_rate(from_code, to_code)
    if payload is None or error is not None:
        return None, None, False, ""
    rate = payload["rate"]
    converted = (value * Decimal(str(rate))).quantize(Decimal("0.00000001"))
    return float(converted), rate, bool(payload.get("stale")), str(payload.get("source") or "")


# ============================================================================
# v0.16.28 多币种开关 + 主货币 + 外币视图（零 DDL，复用 app_settings）
#   currency_pref:<uid> → {"enabled": false, "primary": "CNY"}
# app_settings 无 user_id 列，key 必须带 uid；不吃请求体里的 uid。
# ============================================================================

CURRENCY_PREF_PREFIX = "currency_pref:"
DEFAULT_CURRENCY_PREF = {"enabled": False, "primary": DEFAULT_CURRENCY}


def _currency_pref_key(uid):
    return CURRENCY_PREF_PREFIX + "%d" % int(uid)


def get_currency_pref(uid=None):
    """读多币种偏好；缺失 / 脏数据 / 非法币种一律回落 {enabled:false, primary:CNY}。"""
    import exchange_service

    if uid is None:
        uid = _uid()
    data = _load_setting_json(_currency_pref_key(uid), None) or {}
    enabled = data.get("enabled")
    if not isinstance(enabled, bool):
        enabled = DEFAULT_CURRENCY_PREF["enabled"]
    primary = exchange_service.normalize_code(data.get("primary"))
    if primary is None or not exchange_service.is_supported(primary):
        primary = DEFAULT_CURRENCY_PREF["primary"]
    return {"enabled": bool(enabled), "primary": primary}


def set_currency_pref(uid, enabled, primary=None):
    """写多币种偏好，返回规范化后的 {enabled, primary}。

    enabled 必须 bool，primary 必须 exchange_service.is_supported()；非法值抛
    RecordError 由路由转 400。primary=None 表示「保留已选主货币」（关闭时不清空）。
    """
    import exchange_service

    if not isinstance(enabled, bool):
        raise RecordError("enabled 必须是布尔值")
    current = get_currency_pref(uid)
    if primary is None:
        target = current["primary"]
    else:
        target = exchange_service.normalize_code(primary)
    if target is None or not exchange_service.is_supported(target):
        raise RecordError("primary 必须是支持的 3 位 ISO 币种代码")
    set_app_setting(
        _currency_pref_key(uid),
        json.dumps({"enabled": enabled, "primary": target}, ensure_ascii=False),
    )
    return {"enabled": enabled, "primary": target}


def list_supported_currencies_ordered():
    """币种下拉用全量列表：COMMON_CODES 优先，其余按字母序。"""
    import exchange_service

    meta = exchange_service.CURRENCY_META
    ordered = [code for code in exchange_service.COMMON_CODES if code in meta]
    ordered += [code for code in sorted(meta) if code not in set(ordered)]
    out = []
    for code in ordered:
        item = meta[code]
        out.append({
            "code": code,
            "symbol": item["symbol"],
            "name": item["name"],
            "decimals": item["digits"],
            "digits": item["digits"],
        })
    return out


def get_foreign_currency_groups():
    """外币视图（v0.16.28）：按非主货币分组，主货币自身不列入。

    * 多币种关闭：返回 groups=[]（前端只显示开关引导，不出现外币列表）。
    * 亲情账户整体排除，规则与 get_net_worth 一致（账户与流水都排除）。
    * 汇率失败绝不按 0 混入汇总：该币种整组移入 missing，金额原样保留。
    """
    from decimal import Decimal

    pref = get_currency_pref(_uid())
    if not pref["enabled"]:
        return {
            "enabled": False,
            "primary": DEFAULT_CURRENCY,
            "groups": [],
            "missing": [],
            "stale": False,
        }

    primary = pref["primary"]
    import exchange_service

    accounts = list_accounts()
    family_names = set()
    grouped = {}
    for acc in accounts:
        if acc.get("account_kind") == "family":
            family_names.add(acc.get("name"))
            continue
        code = _v027_clean_currency(acc.get("currency"))
        if code == primary:
            continue
        raw = float(acc.get("balance") or 0) + float(acc.get("market_value") or 0)
        slot = grouped.setdefault(code, {"accounts": [], "raw": 0.0})
        slot["accounts"].append({"name": acc.get("name"), "raw": round(raw, 2)})
        slot["raw"] += raw

    # 流水按币种汇总（软删除已排除；亲情账户的流水同样不计）
    conn = get_conn()
    try:
        rows = conn.execute(
            "SELECT currency, type, amount, account FROM records"
            " WHERE user_id = ? AND COALESCE(deleted_at, '') = ''",
            (_uid(),),
        ).fetchall()
    finally:
        conn.close()
    for row in rows:
        if row["account"] in family_names:
            continue
        code = _v027_clean_currency(row["currency"])
        if code == primary:
            continue
        slot = grouped.setdefault(code, {"accounts": [], "raw": 0.0})
        slot.setdefault("count", 0)
        slot.setdefault("income", 0.0)
        slot.setdefault("expense", 0.0)
        amount = float(row["amount"] or 0)
        slot["count"] += 1
        if row["type"] == "income":
            slot["income"] += amount
        elif row["type"] == "expense":
            slot["expense"] += amount

    groups = []
    missing = []
    any_stale = False
    for code in sorted(grouped):
        slot = grouped[code]
        meta = exchange_service.get_currency(code) or {"symbol": code, "name": code}
        payload, error = get_exchange_rate(code, primary)
        ok = payload is not None and error is None and bool(payload.get("rate"))
        raw_account = round(slot["raw"], 2)
        raw_income = round(slot.get("income", 0.0), 2)
        raw_expense = round(slot.get("expense", 0.0), 2)
        if not ok:
            missing.append({
                "code": code,
                "currency": code,
                "name": meta["name"],
                "symbol": meta["symbol"],
                "accountRaw": raw_account,
                "recordIncomeRaw": raw_income,
                "recordExpenseRaw": raw_expense,
                "reason": "exchange_rate_unavailable",
            })
            continue

        rate = float(payload["rate"])
        stale = bool(payload.get("stale"))
        if stale:
            any_stale = True

        def convert(value):
            return float(
                (Decimal(str(value)) * Decimal(str(rate))).quantize(Decimal("0.00000001"))
            )

        groups.append({
            "code": code,
            "symbol": meta["symbol"],
            "name": meta["name"],
            "accounts": [
                {
                    "name": item["name"],
                    "raw": item["raw"],
                    "converted": round(convert(item["raw"]), 2),
                }
                for item in slot["accounts"]
            ],
            "accountRaw": raw_account,
            "accountConverted": round(convert(raw_account), 2),
            "recordCount": int(slot.get("count", 0)),
            "recordIncomeRaw": raw_income,
            "recordExpenseRaw": raw_expense,
            "recordIncomeConverted": round(convert(raw_income), 2),
            "recordExpenseConverted": round(convert(raw_expense), 2),
            "rate": round(rate, 8),
            "rateDate": str(payload.get("date") or ""),
            "stale": stale,
        })

    return {
        "enabled": True,
        "primary": primary,
        "groups": groups,
        "missing": missing,
        "stale": any_stale,
    }


# ============================================================================
# K2 投资收益历史快照（v0.16.28）—— 仅末尾追加，上方既有代码一行未改
# 计算口径与 /api/invest/overview 完全一致：复用 _row_to_holding 与
# list_invest_board 的「平台小计 → 账户/总计」两级 round(2) 规则。
# ============================================================================

_K2_SNAPSHOT_TABLE = "holdings_daily_snapshot"
_K2_VALID_DAYS = (7, 30, 365)


def _k2_today():
    """当天日期，全站统一本地时区。"""
    return datetime.date.today()


def _k2_window_start(days):
    """区间起始日：7/30 天=今天往前 N-1 天；365=当年 1 月 1 日（今年以来）。"""
    if days == 365:
        return datetime.date(_k2_today().year, 1, 1)
    return _k2_today() - datetime.timedelta(days=days - 1)


def _k2_clean_days(days):
    """days 白名单校验；非法值抛 ValueError，由 API 统一映射 400。"""
    try:
        value = int(days)
    except (TypeError, ValueError):
        raise ValueError("days 只能是 7 / 30 / 365")
    if value not in _K2_VALID_DAYS:
        raise ValueError("days 只能是 7 / 30 / 365")
    return value


def _k2_clean_date(value):
    """显式日期必须是 YYYY-MM-DD 且是真日历日；空值返回 ''。"""
    text = str(value or "").strip()
    if not text:
        return ""
    try:
        return datetime.datetime.strptime(text, "%Y-%m-%d").date().isoformat()
    except (TypeError, ValueError):
        raise ValueError("date 必须是 YYYY-MM-DD")


def _k2_snapshot_ddl(mysql):
    """新表 DDL。两种方言都是「全新独立表 + UNIQUE(user_id,date)」，不碰既有表。"""
    if mysql:
        return (
            "CREATE TABLE IF NOT EXISTS holdings_daily_snapshot ("
            "  id BIGINT AUTO_INCREMENT PRIMARY KEY,"
            "  user_id BIGINT NOT NULL,"
            "  date VARCHAR(16) NOT NULL,"
            "  total_cost DOUBLE NOT NULL DEFAULT 0,"
            "  total_market_value DOUBLE NOT NULL DEFAULT 0,"
            "  total_pl DOUBLE NOT NULL DEFAULT 0,"
            "  by_platform TEXT,"
            "  holdings_count INT NOT NULL DEFAULT 0,"
            "  source VARCHAR(16) NOT NULL DEFAULT 'computed',"
            "  created_at VARCHAR(32) NOT NULL DEFAULT '',"
            "  UNIQUE KEY uk_hds_user_date (user_id, date)"
            ")"
        )
    return (
        "CREATE TABLE IF NOT EXISTS holdings_daily_snapshot ("
        "  id INTEGER PRIMARY KEY AUTOINCREMENT,"
        "  user_id INTEGER NOT NULL,"
        "  date TEXT NOT NULL,"
        "  total_cost REAL NOT NULL DEFAULT 0,"
        "  total_market_value REAL NOT NULL DEFAULT 0,"
        "  total_pl REAL NOT NULL DEFAULT 0,"
        "  by_platform TEXT NOT NULL DEFAULT '[]',"
        "  holdings_count INTEGER NOT NULL DEFAULT 0,"
        "  source TEXT NOT NULL DEFAULT 'computed',"
        "  created_at TEXT NOT NULL DEFAULT '',"
        "  UNIQUE (user_id, date)"
        ")"
    )


def _k2_ensure_snapshot_table(conn):
    """幂等建表：MySQL 走 _phase2_exec_ddl 吞重复，SQLite 走 IF NOT EXISTS。"""
    _phase2_exec_ddl(conn, _k2_snapshot_ddl(sqlalchemy_db.is_mysql_runtime()))


def _k2_create_snapshot_table():
    conn = get_conn()
    try:
        with conn:
            _k2_ensure_snapshot_table(conn)
    finally:
        conn.close()


# 挂 init_db：包装原函数，原函数体（含 D1 的 v0.16.27 迁移）一行未改。
# app.py 在 import database 完成后才调 database.init_db()，拿到的就是本包装版。
_K2_BASE_INIT_DB = init_db


def init_db():
    """K2 包装：先跑原 init_db，再幂等补历史快照表；重复启动零副作用。"""
    result = _K2_BASE_INIT_DB()
    _k2_create_snapshot_table()
    return result


def _k2_snapshot_to_dict(row):
    """快照行 → 对外字典；by_platform 统一还原成 list。"""
    raw = row["by_platform"]
    if isinstance(raw, str):
        try:
            parsed = json.loads(raw or "[]")
        except (TypeError, ValueError):
            parsed = []
        by_platform = parsed if isinstance(parsed, list) else []
    else:
        by_platform = list(raw or [])
    cost = round(float(row["total_cost"] or 0), 2)
    market_value = round(float(row["total_market_value"] or 0), 2)
    pl = round(float(row["total_pl"] or 0), 2)
    return {
        "id": int(row["id"]),
        "date": str(row["date"] or ""),
        "cost": cost,
        "marketValue": market_value,
        "pl": pl,
        "plPct": round(pl / cost * 100, 2) if cost > 0 else 0.0,
        "byPlatform": by_platform,
        "holdingsCount": int(row["holdings_count"] or 0),
        "source": str(row["source"] or ""),
        "createdAt": str(row["created_at"] or ""),
    }


def _k2_collect_holdings_snapshot(uid):
    """按 /api/invest/overview 口径汇总该 uid 全部投资账户持仓。

    平台小计先 round(2)，总计再 round(2) —— 与 list_invest_board 完全相同的
    两级舍入，保证快照与 overview 手算逐位一致。
    价格回落规则直接复用 _row_to_holding（current_price=0 → cost_price）。
    """
    conn = get_conn()
    try:
        acc_rows = conn.execute(
            "SELECT name, type FROM accounts WHERE user_id = ? ORDER BY sort_order, rowid",
            (uid,),
        ).fetchall()
        invest_names = [
            row["name"] for row in acc_rows
            if _clean_account_type(row["type"]) == INVESTMENT_ACCOUNT_TYPE
        ]
        total_cost = 0.0
        total_market_value = 0.0
        holdings_count = 0
        by_platform = []
        for account_name in invest_names:
            platform_rows = conn.execute(
                "SELECT * FROM invest_platforms WHERE user_id = ? AND account = ? "
                "ORDER BY sort_order, id",
                (uid, account_name),
            ).fetchall()
            for platform_row in platform_rows:
                platform = _row_to_platform(platform_row)
                holding_rows = conn.execute(
                    "SELECT * FROM holdings WHERE user_id = ? AND platform_id = ? ORDER BY id",
                    (uid, platform["id"]),
                ).fetchall()
                holdings = [_row_to_holding(h) for h in holding_rows]
                if not holdings:
                    continue
                plat_cost = round(sum(h["cost_total"] for h in holdings), 2)
                plat_mv = round(sum(h["market_value"] for h in holdings), 2)
                total_cost += plat_cost
                total_market_value += plat_mv
                holdings_count += len(holdings)
                by_platform.append({
                    "platformId": platform["id"],
                    "platform": platform["name"],
                    "account": account_name,
                    "cost": plat_cost,
                    "marketValue": plat_mv,
                    "pl": round(plat_mv - plat_cost, 2),
                    "holdingsCount": len(holdings),
                })
        total_cost = round(total_cost, 2)
        total_market_value = round(total_market_value, 2)
        return {
            "total_cost": total_cost,
            "total_market_value": total_market_value,
            "total_pl": round(total_market_value - total_cost, 2),
            "by_platform": by_platform,
            "holdings_count": holdings_count,
        }
    finally:
        conn.close()


def ensure_daily_snapshot(uid, date=None):
    """幂等落当天快照，返回 (快照字典, created)。

    已有 (uid, date) 直接返回，绝不覆盖历史（历史快照是「当时」的事实）；
    并发下靠 UNIQUE(user_id,date) + INSERT OR IGNORE 兜底，rowcount 判真实创建。
    """
    uid = int(uid)
    day = _k2_clean_date(date) or _k2_today().isoformat()
    conn = get_conn()
    try:
        existing = conn.execute(
            "SELECT * FROM holdings_daily_snapshot WHERE user_id = ? AND date = ?",
            (uid, day),
        ).fetchone()
        if existing is not None:
            return _k2_snapshot_to_dict(existing), False

        values = _k2_collect_holdings_snapshot(uid)
        with conn:
            cur = conn.execute(
                "INSERT OR IGNORE INTO holdings_daily_snapshot "
                "(user_id, date, total_cost, total_market_value, total_pl, "
                " by_platform, holdings_count, source, created_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    uid, day,
                    values["total_cost"], values["total_market_value"], values["total_pl"],
                    json.dumps(values["by_platform"], ensure_ascii=False),
                    values["holdings_count"], "computed", _feedback_now(),
                ),
            )
            try:
                created = int(cur.rowcount or 0) > 0
            except (AttributeError, TypeError, ValueError):
                created = True
        row = conn.execute(
            "SELECT * FROM holdings_daily_snapshot WHERE user_id = ? AND date = ?",
            (uid, day),
        ).fetchone()
        return _k2_snapshot_to_dict(row), created
    finally:
        conn.close()


def list_daily_snapshots(uid, days):
    """区间内快照（升序），严格按 uid 过滤；days 白名单 7/30/365。"""
    uid = int(uid)
    days = _k2_clean_days(days)
    start = _k2_window_start(days).isoformat()
    end = _k2_today().isoformat()
    conn = get_conn()
    try:
        rows = conn.execute(
            "SELECT * FROM holdings_daily_snapshot "
            "WHERE user_id = ? AND date >= ? AND date <= ? "
            "ORDER BY date ASC, id ASC",
            (uid, start, end),
        ).fetchall()
        return [_k2_snapshot_to_dict(row) for row in rows]
    finally:
        conn.close()


def get_return_series(uid, days):
    """区间收益序列。快照不足如实标记 insufficient，绝不用假数据补齐。"""
    days = _k2_clean_days(days)
    snapshots = list_daily_snapshots(uid, days)
    expected_days = (_k2_today() - _k2_window_start(days)).days + 1
    available_days = len(snapshots)
    points = [
        {key: snap[key] for key in ("date", "cost", "marketValue", "pl", "plPct")}
        for snap in snapshots
    ]
    first = points[0] if points else None
    last = points[-1] if points else None
    if len(points) >= 2 and first["cost"] > 0:
        period_pl = round(last["pl"] - first["pl"], 2)
        period_pl_pct = round(period_pl / first["cost"] * 100, 2)
    else:
        period_pl = 0.0
        period_pl_pct = 0.0
    return {
        "ok": True,
        "points": points,
        "start": first,
        "end": last,
        "days": days,
        "insufficient": available_days < expected_days,
        "availableDays": available_days,
        "expectedDays": expected_days,
        "periodPl": period_pl,
        "periodPlPct": period_pl_pct,
    }


# ============================================================================
# 账户详情：分期计划 / 核对汇总（A1 只读聚合）
# 仅新增函数，不改既有表结构、不改既有统计口径；所有查询按 _uid() 隔离。
# ============================================================================

# 账户公开快照字段：与 list_accounts() 的输出口径保持一致
_ACCOUNT_SNAPSHOT_FIELDS = (
    "name", "balance", "currency", "group_name", "type", "account_type",
    "market_value", "total",
)


def _account_public_snapshot(account):
    """当前用户某账户的公开快照；不存在（或不属于当前用户）返回 None。

    复用 list_accounts_cached()，余额 / 币种 / 市值 / 总额的清洗口径与账户列表完全一致。
    """
    if not account:
        return None
    for row in list_accounts_cached():
        if row.get("name") == account:
            return {key: row.get(key) for key in _ACCOUNT_SNAPSHOT_FIELDS}
    return None


def account_public_snapshot(account):
    """对外暴露的账户快照（供 app.py 组装 installments 响应用的 account 字段）。"""
    return _account_public_snapshot(account)


def list_account_installments(account):
    """当前用户指定账户下所有未删除账单的分期计划（只读）。

    返回 {"installments": [...], "summary": {...}}；账户不存在 / 不属于当前用户返回 None。
    - 账户过滤与 list_records 一致：r.account = name，或 transfer 的 r.to_account = name；
    - 只收「已配置分期且未删除」的账单（record_installments 与 records 按用户 + record_id 关联；
      若同一账单存在多条分期配置，只取 id 最大的一条，与 get_record_installment 口径一致）；
    - 没有分期配置的账户返回空列表，不报错；
    - 排序：账单日期（normalize_date 后）倒序，其次 record_id 倒序；
    - remaining_amount = 剩余期数 × 每期金额（四舍五入到分）；
    - summary.total_remaining_amount 为全部计划剩余待还之和（已还完的为 0）；
      summary.total_monthly_amount 只汇总未还完计划（remaining_periods > 0）的每期金额。
    """
    if not account:
        return None
    uid = _uid()
    conn = get_conn()
    try:
        exists = conn.execute(
            "SELECT 1 FROM accounts WHERE name = ? AND user_id = ?", (account, uid)
        ).fetchone()
        if exists is None:
            return None
        # record_installments 属于 Phase 2 新表：读取前确保表已就绪（幂等，只 CREATE IF NOT EXISTS）
        _phase2_ready(conn)
        rows = conn.execute(
            "SELECT r.id AS record_id, r.amount, r.category, r.note, r.date, r.type,"
            "       r.account, r.currency,"
            "       i.total_periods, i.paid_periods, i.monthly_amount, i.updated_at"
            "  FROM records r"
            "  JOIN record_installments i"
            "    ON i.id = ("
            "        SELECT MAX(i2.id) FROM record_installments i2"
            "         WHERE i2.user_id = r.user_id AND i2.record_id = r.id"
            "    )"
            " WHERE r.user_id = ? AND r.deleted_at IS NULL"
            "   AND i.user_id = ? AND i.total_periods > 0"
            "   AND (r.account = ? OR (r.type = 'transfer' AND r.to_account = ?))"
            " ORDER BY r.date DESC, r.id DESC",
            (uid, uid, account, account),
        ).fetchall()
    finally:
        conn.close()

    installments = []
    for row in rows:
        total = _phase2_int(row["total_periods"], 0)
        paid = max(0, min(_phase2_int(row["paid_periods"], 0), total))
        remaining_periods = max(total - paid, 0)
        monthly = round(float(row["monthly_amount"] or 0), 2)
        installments.append(
            {
                "record_id": _phase2_int(row["record_id"], 0),
                "amount": round(float(row["amount"] or 0), 2),
                "category": row["category"] or "",
                "note": row["note"] or "",
                "date": normalize_date(row["date"]),
                "type": row["type"] or "",
                "account": row["account"] or "",
                "currency": _v027_clean_currency(row["currency"]),
                "total_periods": total,
                "paid_periods": paid,
                "remaining_periods": remaining_periods,
                "monthly_amount": monthly,
                "remaining_amount": round(remaining_periods * monthly, 2),
                "progress_pct": round(paid / total * 100, 1) if total > 0 else 0.0,
                "updated_at": row["updated_at"] or "",
            }
        )
    # SQL 已按 r.date 倒序；这里再按 normalize_date 后的日期 + record_id 兜底排序，
    # 保证老数据「2026-12-15」与新数据「2026-12-15 12:00」混排时顺序稳定。
    installments.sort(key=lambda item: (item["date"], item["record_id"]), reverse=True)

    active = [item for item in installments if item["remaining_periods"] > 0]
    return {
        "installments": installments,
        "summary": {
            "count": len(installments),
            "active_count": len(active),
            "total_remaining_amount": round(
                sum((item["remaining_amount"] for item in installments), 0.0), 2
            ),
            "total_monthly_amount": round(
                sum((item["monthly_amount"] for item in active), 0.0), 2
            ),
        },
    }


def account_reconcile_summary(account):
    """当前用户某账户的核对汇总（只读）；账户不存在 / 不属于当前用户返回 None。

    返回 {"account": {...}, "summary": {...}, "as_of": "YYYY-MM-DD HH:MM:SS"}。

    口径（与 database._balance_effects 逐分一致）：
    - 只统计当前用户未删除账单；账户过滤与 list_records 一致
      （r.account = name，或 transfer 的 r.to_account = name）；
    - 每笔账用 _balance_effects 换算成「对哪些账户加减多少」，只累加落在本账户上的变化量，
      因此 net_flow 恒等于这些流水造成的余额变化之和：
        income +amount；expense -amount；
        transfer 转出账户 -(amount + fee)、转入账户 +amount（同一账户名同时命中时两条腿累加）；
    - income / expense / transfer_in / transfer_out / fee 是拆分口径，满足：
        net_flow = income - expense - transfer_out - fee + transfer_in
      （非 income / transfer 的异常类型按 expense 口径处理，与 _balance_effects 默认分支一致）；
    - opening_balance = balance - net_flow（推算期初，两位小数）；
    - month 取服务器当前自然月（YYYY-MM）；month_income / month_expense 只统计当月收入 / 支出，
      month_net_flow 为当月全部流水对本账户的净影响（含转账与手续费，与 net_flow 同口径）。
    """
    info = _account_public_snapshot(account)
    if info is None:
        return None

    uid = _uid()
    now = datetime.datetime.now()
    month = now.strftime("%Y-%m")
    conn = get_conn()
    try:
        rows = conn.execute(
            "SELECT r.id, r.type, r.amount, r.fee, r.account, r.to_account, r.date"
            "  FROM records r"
            " WHERE r.user_id = ? AND r.deleted_at IS NULL"
            "   AND (r.account = ? OR (r.type = 'transfer' AND r.to_account = ?))"
            " ORDER BY r.id ASC",
            (uid, account, account),
        ).fetchall()
    finally:
        conn.close()

    income = expense = transfer_in = transfer_out = fee_total = 0.0
    net_flow = 0.0
    month_income = month_expense = month_net_flow = 0.0
    count = 0

    for row in rows:
        record_type = row["type"] or ""
        amount = round(float(row["amount"] or 0), 2)
        fee = round(float(row["fee"] or 0), 2)
        rec_account = row["account"] or ""
        to_account = row["to_account"] or ""

        # 唯一余额口径入口：与增删改余额共用 _balance_effects，杜绝两套算法对不上
        effects = _balance_effects(record_type, rec_account, to_account, amount, fee)
        delta = 0.0
        hit = False
        for name, change in effects:
            if name == account:
                delta += change
                hit = True
        if not hit:
            # SQL 过滤已保证至少命中一条腿；这里兜住空账户名等异常数据
            continue

        count += 1
        net_flow += delta
        if record_type == "income":
            income += amount
        elif record_type == "transfer":
            if rec_account == account:
                transfer_out += amount
                fee_total += fee
            if to_account == account:
                transfer_in += amount
        else:
            expense += amount

        if normalize_date(row["date"])[:7] == month:
            month_net_flow += delta
            if record_type == "income":
                month_income += amount
            elif record_type != "transfer":
                month_expense += amount

    balance = round(float(info.get("balance") or 0), 2)
    net_flow = round(net_flow, 2)
    return {
        "account": info,
        "summary": {
            "balance": balance,
            "count": count,
            "income": round(income, 2),
            "expense": round(expense, 2),
            "transfer_in": round(transfer_in, 2),
            "transfer_out": round(transfer_out, 2),
            "fee": round(fee_total, 2),
            "net_flow": net_flow,
            "opening_balance": round(balance - net_flow, 2),
            "month": month,
            "month_income": round(month_income, 2),
            "month_expense": round(month_expense, 2),
            "month_net_flow": round(month_net_flow, 2),
        },
        "as_of": now.strftime("%Y-%m-%d %H:%M:%S"),
    }
