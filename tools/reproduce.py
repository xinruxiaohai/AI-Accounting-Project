# -*- coding: utf-8 -*-
"""智汇账 · 一条命令跑完全部本地自测

用法（项目根目录）：
    python tools/reproduce.py            # 全量：语法 → 前端语法 → 自查 → 回归测试
    python tools/reproduce.py --fast     # 跳过 pytest（只做静态检查与自查）

每一步都是只读或隔离执行：
  * py_compile 只生成 __pycache__（已 gitignore）；
  * node --check 只解析不执行；未安装 Node.js 时自动 SKIP；
  * tools/selfcheck.py 只读仓库状态；
  * pytest 通过 tests/conftest.py 把 ZHZ_SQLITE_PATH 指向临时空库，绝不碰本机 records.db。
任何一步 FAIL 时退出码为 1。
"""
import os
import subprocess
import sys
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
os.chdir(ROOT)

PY_MODULES = [
    "app.py",
    "auth_guard.py",
    "ai_media.py",
    "ai_service.py",
    "cache_ext.py",
    "database.py",
    "sqlalchemy_db.py",
    "security.py",
    "exchange_service.py",
    "gold_service.py",
    "invest_eastmoney.py",
    "invest_mock.py",
    "insight_api.py",
    "invoice_api.py",
    "debts_api.py",
    "fixed_deposits_api.py",
    "icons_api.py",
    "contacts_api.py",
    "phase2_api.py",
    "life_api.py",
    "data_ops_api.py",
]

JS_FILES = ["static/script.js", "static/charts-v013.js", "static/voice-v017.js"]

RESULTS = []


def run(cmd, timeout=300):
    try:
        proc = subprocess.run(
            cmd, cwd=ROOT, capture_output=True, text=True, timeout=timeout,
            encoding="utf-8", errors="replace",
        )
        return proc.returncode, (proc.stdout or "") + (proc.stderr or "")
    except FileNotFoundError:
        return 127, "command not found"
    except subprocess.TimeoutExpired:
        return 124, "timeout"


def record(name, status, detail=""):
    RESULTS.append((name, status))
    print("[%-4s] %-18s %s" % (status, name, detail), flush=True)


def step_py_compile():
    missing = [m for m in PY_MODULES if not os.path.isfile(os.path.join(ROOT, m))]
    if missing:
        record("py_compile", "FAIL", "缺少模块: " + ", ".join(missing))
        return
    rc, out = run([sys.executable, "-m", "py_compile"] + PY_MODULES)
    record("py_compile", "PASS" if rc == 0 else "FAIL", "%d 个模块" % len(PY_MODULES) if rc == 0 else out.strip()[-300:])


def step_node_check():
    rc, _ = run(["node", "--version"], timeout=15)
    if rc != 0:
        record("node --check", "SKIP", "未安装 Node.js")
        return
    bad = []
    for path in JS_FILES:
        code, out = run(["node", "--check", path], timeout=30)
        if code != 0:
            bad.append(path)
    record("node --check", "PASS" if not bad else "FAIL", "%d 个前端脚本" % len(JS_FILES) if not bad else ", ".join(bad))


def step_selfcheck():
    rc, out = run([sys.executable, "tools/selfcheck.py"])
    tail = [ln for ln in out.strip().splitlines() if ln.strip()][-1:] or [""]
    record("selfcheck", "PASS" if rc == 0 else "FAIL", tail[0])


def step_pytest():
    code, out = run([sys.executable, "-m", "pytest", "tests", "-q", "-p", "no:cacheprovider"])
    if code == 127 or "No module named pytest" in out:
        record("pytest", "SKIP", "未安装 pytest（pip install -r requirements.txt）")
        return
    tail = [ln for ln in out.strip().splitlines() if "passed" in ln or "failed" in ln or "error" in ln]
    record("pytest", "PASS" if code == 0 else "FAIL", tail[-1].strip() if tail else out.strip()[-200:])


def main():
    fast = "--fast" in sys.argv
    started = time.time()
    print("智汇账 · 本地自测（只读 / 隔离执行）\n")
    step_py_compile()
    step_node_check()
    step_selfcheck()
    if not fast:
        step_pytest()
    elapsed = time.time() - started
    fails = [name for name, status in RESULTS if status == "FAIL"]
    skips = [name for name, status in RESULTS if status == "SKIP"]
    print("\n总计: %d 步, FAIL %d, SKIP %d, 用时 %.1fs" % (len(RESULTS), len(fails), len(skips), elapsed))
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(main())
