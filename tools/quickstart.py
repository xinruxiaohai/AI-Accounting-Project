# -*- coding: utf-8 -*-
"""智汇账 · 一条命令本地启动 + 自测（零配置）

用法（项目根目录，任意已安装 Python 3.10+ 的解释器）：
    python tools/quickstart.py                # 检查依赖 → 准备 .env → 启动 http://127.0.0.1:5000
    python tools/quickstart.py --demo         # 准备 → 写入演示账号与约 140 条示例账目 → 自测 → 启动
    python tools/quickstart.py --check        # 准备 → 自测 → 启动（不写演示数据）
    python tools/quickstart.py --demo --no-start   # 只准备 + 自测，不启动服务
    python tools/quickstart.py --demo --no-check   # 跳过自测，只准备 + 启动

它会依次完成以下步骤，全部幂等、可重复执行：
  1. 校验 Python >= 3.10；
  2. 缺依赖时执行 `python -m pip install -r requirements.txt`（已装则跳过，不联网）；
  3. 没有 .env 时从 .env.example 复制一份（所有项都可留空，AI 与语音是可选增强）；
  4. 指定 --demo 时调用 tools/seed_demo.py 写入演示数据（幂等，已存在则跳过）；
  5. 指定 --check 或 --demo 时运行 tools/reproduce.py 本地自测（约 30 秒；FAIL 则中止并打印修复提示）；
  6. 启动 app.py（本地 SQLite 自动建库 records.db；不写任何线上数据）。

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
    ("openai", "openai"),
    ("pytest", "pytest"),
]


def _say(message=""):
    print(message, flush=True)


def step_python():
    if sys.version_info < (3, 10):
        _say("[FAIL] 需要 Python 3.10 及以上，当前是 %s" % sys.version.split()[0])
        _say("       请安装 Python 3.10+ 后重试：python tools/quickstart.py --demo")
        return False
    _say("[ OK ] Python %s（%s）" % (sys.version.split()[0], sys.executable))
    return True


def step_deps():
    missing = [pkg for mod, pkg in REQUIRED_MODULES if importlib.util.find_spec(mod) is None]
    if not missing:
        _say("[ OK ] 运行与自测依赖已就绪")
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
        _say("       可显式指定解释器安装：%s -m pip install -r requirements.txt" % sys.executable)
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
        _say("[FAIL] 演示数据写入失败。可单独重试排查：python tools/seed_demo.py")
        _say("       不想写演示数据可改用：python tools/quickstart.py")
        return False
    return True


def step_check():
    _say("[ .. ] 运行本地自测（python tools/reproduce.py，约 30–50 秒；只读 / 隔离执行）")
    code = subprocess.call([sys.executable, os.path.join("tools", "reproduce.py")], cwd=ROOT)
    if code != 0:
        _say("")
        _say("[FAIL] 本地自测未通过，已中止启动（原因见上方 [FAIL] 行）。")
        _say("       修复后重试：python tools/quickstart.py --demo")
        _say("       只想先跳过自测体验界面：python tools/quickstart.py --demo --no-check")
        return False
    _say("[ OK ] 本地自测全部通过")
    return True


def step_start(with_demo):
    _say("")
    _say("=" * 60)
    _say("  智汇账 本地体验")
    _say("  访问地址：http://127.0.0.1:5000")
    if with_demo:
        _say("  演示账号：demo@zhizhang.local / Demo@2026!（已写入示例账目）")
    else:
        _say("  首次使用：打开首页注册账号即可；想直接看有数据的界面可运行")
        _say("            python tools/quickstart.py --demo")
    _say("  停止方式：在本终端按 Ctrl+C")
    _say("  重新自测：python tools/reproduce.py")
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
    no_check = "--no-check" in args
    # --demo 默认附带自测（一条命令完成 准备 → 自测 → 启动）；显式 --check 可单独开启
    with_check = ("--check" in args or with_demo) and not no_check
    no_start = "--no-start" in args
    os.chdir(ROOT)
    _say("智汇账 · 本地一键启动\n")
    if not step_python():
        return 1
    if not step_deps():
        return 1
    step_env()
    if with_demo:
        if not step_demo():
            return 1
    if with_check:
        if not step_check():
            return 1
    if no_start:
        if with_check:
            _say("\n准备与自测完成（--no-start 未启动服务）。")
        else:
            _say("\n准备完成（--no-start 未启动服务）。")
        return 0
    return 0 if step_start(with_demo) else 1


if __name__ == "__main__":
    sys.exit(main())
