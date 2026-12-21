# -*- coding: utf-8 -*-
"""智汇账 · 本地演示数据种子（可选，只在本地账本写入，不联网、不调用 AI）

用法（项目根目录）：
    python tools/seed_demo.py            # 往当前账本写入演示账号与约 140 条示例账目
    python tools/seed_demo.py --status   # 只查看是否已写入，不写任何数据

演示账号：demo@zhizhang.local / Demo@2026!
  * 默认账户：现金 / 微信 / 支付宝 / 银行卡
  * 近 60 天约 140 条收支（餐饮 / 交通 / 购物 / 娱乐 / 居住 + 每月工资），图表与月度结单立刻有数据
  * 本月总预算 + 餐饮分类预算、攒钱目标、标签、一条订阅、一条日程、一位联系人与一笔借出

安全约定：
  * 遵循 ZHZ_SQLITE_PATH（设了写隔离库，不设写本机 records.db）；
  * 幂等：演示账号已存在时直接跳过，不会重复堆数据；
  * 仅用于本地体验/录制演示，不要在生产环境执行。
"""

import os
import random
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

DEMO_EMAIL = "demo@zhizhang.local"
DEMO_PASSWORD = "Demo@2026!"
DEMO_NICKNAME = "演示用户"


def main():
    only_status = "--status" in sys.argv
    import database
    import security

    print("账本位置：%s" % database.DB_PATH)
    if only_status and not os.path.exists(database.DB_PATH):
        print("尚未写入演示数据（账本尚未创建）。运行 python tools/seed_demo.py 即可。")
        return 0
    # 独立运行（不经过 app.py）时先建表/升级表结构；已初始化过则是幂等空操作
    database.init_db()
    if hasattr(database, "init_sync_db"):
        database.init_sync_db()
    existing = database.get_user_by_email(DEMO_EMAIL)
    if existing is not None:
        print("演示账号已存在（%s），跳过写入。" % DEMO_EMAIL)
        print("登录：%s / %s" % (DEMO_EMAIL, DEMO_PASSWORD))
        return 0
    if only_status:
        print("尚未写入演示数据。运行 python tools/seed_demo.py 即可。")
        return 0

    user, error = database.create_user(
        DEMO_EMAIL, security.generate_password_hash(DEMO_PASSWORD), nickname=DEMO_NICKNAME
    )
    if error is not None:
        print("创建演示账号失败：%s" % error)
        return 1
    uid = int(user["id"])
    database.seed_default_accounts_for(uid)
    database.ensure_category_templates(uid)
    database.set_current_user(uid)

    # ---- 分类（默认模板已有大部分，这里补「工资」并取餐饮分类 id 做分类预算） ----
    for name, ctype in [("工资", "income"), ("餐饮", "expense"), ("交通", "expense"),
                        ("购物", "expense"), ("娱乐", "expense"), ("居住", "expense")]:
        try:
            database.ensure_category(name, ctype)
        except Exception as exc:  # noqa: BLE001 - 已存在/参数问题都不阻塞种子
            print("跳过分类 %s：%s" % (name, exc))
    food_cat = database.ensure_category("餐饮", "expense")

    # ---- 近 60 天账单（确定性随机，保证每次演示数据一致） ----
    rng = random.Random(20261220)
    today = __import__("datetime").date.today()
    records_created = 0

    def add(amount, category, note, day, hour, minute, account, record_type="expense"):
        nonlocal records_created
        when = "%s %02d:%02d" % (day.isoformat(), hour, minute)
        record_id, err = database.add_record(
            round(float(amount), 2), category, note, when,
            account=account, record_type=record_type, source="manual",
        )
        if err is None and record_id:
            records_created += 1
            return record_id
        print("跳过一条账单（%s %s）：%s" % (category, amount, err))
        return None

    record_ids = []
    for offset in range(59, -1, -1):
        day = today - __import__("datetime").timedelta(days=offset)
        weekday = day.weekday()
        # 每天 1~3 笔日常支出
        picks = rng.sample(
            ["早餐", "午餐", "晚餐", "通勤", "咖啡", "买菜", "水果", "零食", "打车"],
            k=rng.randint(1, 3),
        )
        for item in picks:
            if item == "早餐":
                rid = add(rng.uniform(6, 15), "餐饮", "早餐·包子豆浆", day, 7, rng.randint(0, 50), "微信")
            elif item == "午餐":
                rid = add(rng.uniform(18, 38), "餐饮", "午餐·工作餐", day, 12, rng.randint(0, 50), "支付宝")
            elif item == "晚餐":
                rid = add(rng.uniform(22, 55), "餐饮", "晚餐", day, 18, rng.randint(10, 55), "微信")
            elif item == "通勤":
                rid = add(rng.uniform(3, 8), "交通", "地铁通勤", day, 8, rng.randint(0, 40), "支付宝")
            elif item == "咖啡":
                rid = add(rng.uniform(12, 28), "餐饮", "咖啡", day, 15, rng.randint(0, 50), "微信")
            elif item == "买菜":
                rid = add(rng.uniform(28, 88), "购物", "超市买菜", day, 19, rng.randint(0, 50), "支付宝")
            elif item == "水果":
                rid = add(rng.uniform(12, 36), "餐饮", "水果店", day, 20, rng.randint(0, 40), "现金")
            elif item == "零食":
                rid = add(rng.uniform(5, 20), "餐饮", "便利店零食", day, 21, rng.randint(0, 50), "微信")
            else:
                rid = add(rng.uniform(14, 42), "交通", "打车", day, 22, rng.randint(0, 50), "微信")
            if rid:
                record_ids.append(rid)
        # 周末加一笔娱乐 / 购物
        if weekday >= 5:
            rid = add(rng.uniform(35, 120), "娱乐", rng.choice(["电影", "游戏充值", "桌游", "演出展览"]), day, 14, 30, "微信")
            if rid:
                record_ids.append(rid)
        # 每月 10 号发工资；每月 1 号交房租
        if day.day == 10:
            rid = add(8500, "工资", "本月工资", day, 10, 0, "银行卡", record_type="income")
            if rid:
                record_ids.append(rid)
        if day.day == 1:
            rid = add(2600, "居住", "房租", day, 9, 0, "银行卡")
            if rid:
                record_ids.append(rid)

    # ---- 本月预算（总预算 + 餐饮分类预算） ----
    period = today.strftime("%Y-%m")
    try:
        database.upsert_budget(uid, "total", None, period, 4500)
        if food_cat:
            database.upsert_budget(uid, "category", int(food_cat["id"]), period, 1500)
    except Exception as exc:  # noqa: BLE001
        print("预算写入跳过：%s" % exc)

    # ---- 攒钱目标 ----
    try:
        database.set_user_goal(uid, {"type": "savings", "name": "旅行基金", "targetAmount": 8000})
    except Exception as exc:  # noqa: BLE001
        print("目标写入跳过：%s" % exc)

    # ---- 标签 + 给最近 8 笔打标签 ----
    try:
        tag = database.create_tag(uid, "日常", "#5b8def")
        tag_id = int(tag["id"])
        if record_ids:
            database.set_record_tags(uid, record_ids[-1], [tag_id])
            database.set_record_tags(uid, record_ids[-2], [tag_id])
    except Exception as exc:  # noqa: BLE001
        print("标签写入跳过：%s" % exc)

    # ---- 订阅 / 日程 / 联系人 + 一笔借出 ----
    try:
        next_month = (today.replace(day=1) + __import__("datetime").timedelta(days=32)).replace(day=5)
        database.create_subscription({
            "name": "视频会员", "amount": 25, "next_charge_date": next_month.isoformat(),
            "billing_cycle": "monthly", "account": "微信",
        })
    except Exception as exc:  # noqa: BLE001
        print("订阅写入跳过：%s" % exc)
    try:
        due = today + __import__("datetime").timedelta(days=5)
        database.create_schedule({"title": "交水电费", "date": due.isoformat(), "time": "09:00"})
    except Exception as exc:  # noqa: BLE001
        print("日程写入跳过：%s" % exc)
    try:
        contact, err = database.create_contact("小王", "室友")
        if err is None and contact:
            database.create_debt(
                int(contact["id"]), 200, debt_type="lend", account="微信",
                date=today.isoformat(), status="unpaid",
            )
    except Exception as exc:  # noqa: BLE001
        print("联系人/借贷写入跳过：%s" % exc)

    print("")
    print("演示数据已写入：")
    print("  账号：%s" % DEMO_EMAIL)
    print("  口令：%s" % DEMO_PASSWORD)
    print("  账单：%d 条（近 60 天）" % records_created)
    print("  另含：本月预算 2 条、攒钱目标 1 个、标签 1 个、订阅 1 条、日程 1 条、联系人 1 位与借出 1 笔")
    print("打开 http://127.0.0.1:5000 用演示账号登录即可看到有数据的首页 / 图表 / 月度结单。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
