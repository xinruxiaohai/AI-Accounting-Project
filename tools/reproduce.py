# -*- coding: utf-8 -*-
"""智汇账 · 一条命令跑完全部本地自测

用法（项目根目录）：
    python tools/reproduce.py            # 全量：语法 → 前端语法 → 自查 → 回归测试
    python tools/reproduce.py --fast     # 跳过 pytest（只做静态检查与自查）

每一步都是只读或隔离执行：
  * py_compile 自动发现根目录 *.py 与 tools/*.py（新增模块无需改本脚本），只生成 __pycache__（已 gitignore）；
  * node --check 自动检查 static/*.js 全部前端脚本，只解析不执行；未安装 Node.js 时自动 SKIP；
  * tools/selfcheck.py 只读仓库状态；
  * pytest 通过 tests/conftest.py 把 ZHZ_SQLITE_PATH 指向临时空库，绝不碰本机 records.db；
    未安装 pytest 时 SKIP 并提示安装命令。
任何一步 FAIL 时退出码为 1。
"""
import concurrent.futures
import glob
import importlib.util
import os
import subprocess
import sys
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
os.chdir(ROOT)

RESULTS = []


def discover_py_modules():
    """根目录 *.py + tools/*.py，排序后返回相对路径（自动覆盖新增业务蓝图）。"""
    files = sorted(glob.glob(os.path.join(ROOT, "*.py")))
    files += sorted(glob.glob(os.path.join(ROOT, "tools", "*.py")))
    return [os.path.relpath(p, ROOT).replace("\\", "/") for p in files]


def discover_js_files():
    """static/*.js 全量（排序后返回相对路径）。"""
    files = sorted(glob.glob(os.path.join(ROOT, "static", "*.js")))
    return [os.path.relpath(p, ROOT).replace("\\", "/") for p in files]


def run(cmd, timeout=300):
    env = os.environ.copy()
    # 子进程输出统一 UTF-8，避免 Windows 管道下中文提示乱码
    env["PYTHONIOENCODING"] = "utf-8"
    env["PYTHONUTF8"] = "1"
    try:
        proc = subprocess.run(
            cmd, cwd=ROOT, capture_output=True, text=True, timeout=timeout,
            encoding="utf-8", errors="replace", env=env,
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
    modules = discover_py_modules()
    if not modules:
        record("py_compile", "FAIL", "未发现任何 .py 模块")
        return
    rc, out = run([sys.executable, "-m", "py_compile"] + modules)
    record("py_compile", "PASS" if rc == 0 else "FAIL",
           "%d 个模块" % len(modules) if rc == 0 else out.strip()[-300:])


def _node_check_one(path):
    code, out = run(["node", "--check", path], timeout=30)
    return path, code, out


def step_node_check():
    js_files = discover_js_files()
    if not js_files:
        record("node --check", "SKIP", "未发现 static/*.js")
        return
    rc, _ = run(["node", "--version"], timeout=15)
    if rc != 0:
        record("node --check", "SKIP", "未安装 Node.js（可选，不影响运行）")
        return
    bad = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        for path, code, out in pool.map(_node_check_one, js_files):
            if code != 0:
                bad.append((path, out))
    if bad:
        first_msg = (bad[0][1].strip().splitlines() or [""])[-1][:120]
        record("node --check", "FAIL",
               "%d 个脚本失败: %s（%s）" % (len(bad), ", ".join(p for p, _ in bad[:3]), first_msg))
    else:
        record("node --check", "PASS", "%d 个前端脚本" % len(js_files))


def step_selfcheck():
    rc, out = run([sys.executable, "tools/selfcheck.py"])
    lines = [ln.strip() for ln in out.strip().splitlines() if ln.strip()]
    if rc == 0:
        record("selfcheck", "PASS", lines[-1] if lines else "通过")
        return
    fails = [ln for ln in lines if ln.startswith("[FAIL]")]
    detail = "; ".join(fails[:3]) if fails else (lines[-1] if lines else out.strip()[-200:])
    record("selfcheck", "FAIL", detail[-300:])


def step_pytest():
    if importlib.util.find_spec("pytest") is None:
        record("pytest", "SKIP", "未安装 pytest：请执行 python -m pip install -r requirements.txt")
        return
    code, out = run([sys.executable, "-m", "pytest", "tests", "-q", "-p", "no:cacheprovider"])
    if "No module named pytest" in out:
        record("pytest", "SKIP", "未安装 pytest：请执行 python -m pip install -r requirements.txt")
        return
    lines = [ln.strip() for ln in out.strip().splitlines() if ln.strip()]
    tail = [ln for ln in lines if "passed" in ln or "failed" in ln or "error" in ln]
    detail = tail[-1] if tail else (lines[-1] if lines else out.strip()[-200:])
    record("pytest", "PASS" if code == 0 else "FAIL", detail)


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
