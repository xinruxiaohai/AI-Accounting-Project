# -*- coding: utf-8 -*-
"""智汇账 · 一条命令本地启动（零配置）

用法（项目根目录，任意已安装 Python 3.10+ 的解释器）：
    python tools/quickstart.py            # 检查依赖 → 准备 .env → 启动 http://127.0.0.1:5000
    python tools/quickstart.py --demo     # 同上，并先写入演示账号与约 140 条示例账目
    python tools/quickstart.py --no-start # 只做准备（装依赖 / 生成 .env / 写演示数据），不启动服务

它会做四件事，全部幂等、可重复执行：
  1. 校验 Python >= 3.10；
  2. 缺依赖时执行 `python -m pip install -r requirements.txt`（已装则跳过，不联网）；
  3. 没有 .env 时从 .env.example 复制一份（所有项都可留空，AI 与语音是可选增强）；
  4. 启动 app.py（本地 SQLite 自动建库 records.db；不写任何线上数据）。

脚本自身只用标准库，因此在装依赖之前就能运行。测试/演示想隔离账本时，
先设置环境变量 ZHZ_SQLITE_PATH 指向临时路径即可（本脚本会原样透传）。
"""

import importlib.util
import os
import shutil
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

REQUIRED_MODULES = [
    ("flask", "flask"),
    ("jwt", "PyJWT"),
    ("dotenv", "python-dotenv"),
    ("pandas", "pandas"),
    ("openpyxl", "openpyxl"),
    ("sqlalchemy", "SQLAlchemy"),
    ("flask_caching", "Flask-Caching"),
    ("werkzeug", "Werkzeug"),
]


def _say(message=""):
    print(message, flush=True)


def step_python():
    if sys.version_info < (3, 10):
        _say("[FAIL] 需要 Python 3.10 及以上，当前是 %s" % sys.version.split()[0])
        return False
    _say("[ OK ] Python %s（%s）" % (sys.version.split()[0], sys.executable))
    return True


def step_deps():
    missing = [pkg for mod, pkg in REQUIRED_MODULES if importlib.util.find_spec(mod) is None]
    if not missing:
        _say("[ OK ] 运行依赖已就绪")
        return True
    _say("[ .. ] 缺少依赖：%s，开始安装 requirements.txt（约 30–60 秒）" % ", ".join(missing))
    cmd = [sys.executable, "-m", "pip", "install", "-r", os.path.join(ROOT, "requirements.txt")]
    code = subprocess.call(cmd, cwd=ROOT)
    if code != 0:
        _say("[FAIL] 依赖安装失败。可换国内镜像重试：")
        _say("       %s -m pip install -r requirements.txt -i https://pypi.tuna.tsinghua.edu.cn/simple" % sys.executable)
        return False
    still = [pkg for mod, pkg in REQUIRED_MODULES if importlib.util.find_spec(mod) is None]
    if still:
        _say("[FAIL] 安装后仍缺少：%s（请检查 pip 是否装到了当前解释器）" % ", ".join(still))
        return False
    _say("[ OK ] 依赖安装完成")
    return True


def step_env():
    env_path = os.path.join(ROOT, ".env")
    example = os.path.join(ROOT, ".env.example")
    if os.path.exists(env_path):
        _say("[ OK ] 已存在 .env（不会覆盖）")
        return True
    if not os.path.exists(example):
        _say("[WARN] 未找到 .env.example，跳过（全部配置项均可留空）")
        return True
    shutil.copyfile(example, env_path)
    _say("[ OK ] 已从 .env.example 生成 .env（AI / 语音密钥均可留空）")
    return True


def step_demo():
    _say("[ .. ] 写入演示账号与示例账目（仅本地账本）")
    code = subprocess.call([sys.executable, os.path.join("tools", "seed_demo.py")], cwd=ROOT)
    if code != 0:
        _say("[WARN] 演示数据写入失败（不影响启动，可跳过 --demo 重试）")
        return False
    return True


def step_start(with_demo):
    _say("")
    _say("=" * 60)
    _say("  智汇账 本地体验")
    _say("  地址：http://127.0.0.1:5000   （Ctrl+C 停止）")
    if with_demo:
        _say("  演示账号：demo@zhizhang.local / Demo@2026!（已写入示例账目）")
    else:
        _say("  首次使用：打开首页注册账号即可；想直接看有数据的界面可运行")
        _say("            python tools/quickstart.py --demo")
    _say("  自测：另开终端执行 python tools/reproduce.py")
    _say("=" * 60)
    _say("")
    try:
        return subprocess.call([sys.executable, os.path.join("app.py")], cwd=ROOT) == 0
    except KeyboardInterrupt:
        _say("\n已停止。")
        return True


def main():
    args = sys.argv[1:]
    with_demo = "--demo" in args
    no_start = "--no-start" in args
    os.chdir(ROOT)
    _say("智汇账 · 本地一键启动\n")
    if not step_python():
        return 1
    if not step_deps():
        return 1
    step_env()
    if with_demo:
        step_demo()
    if no_start:
        _say("\n准备完成（--no-start 未启动服务）。")
        return 0
    return 0 if step_start(with_demo) else 1


if __name__ == "__main__":
    sys.exit(main())
