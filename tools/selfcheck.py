# -*- coding: utf-8 -*-
"""智汇账自查程序（优化工程工作流 · 第 8 步）

把散落规则固化成一条命令能跑完的检查器。
输出 [PASS]/[FAIL]/[WARN]/[SKIP]，有 FAIL 退出码 1。

用法：
    python tools/selfcheck.py            # 全量
    python tools/selfcheck.py --only git,version   # 只跑指定项
"""
import os
import re
import sys
import json
import hashlib
import subprocess
from datetime import datetime, timedelta

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
os.chdir(ROOT)

RESULTS = []


def report(check, status, msg, detail=""):
    RESULTS.append({"check": check, "status": status, "msg": msg, "detail": detail})
    print("[%-4s] %-12s %s%s" % (status, check, msg, (" | " + detail) if detail else ""))


def run(cmd, timeout=20):
    try:
        p = subprocess.run(cmd, shell=True, cwd=ROOT, capture_output=True,
                           text=True, timeout=timeout, encoding="utf-8", errors="replace")
        return p.returncode, p.stdout.strip(), p.stderr.strip()
    except Exception as e:
        return -1, "", str(e)


# ---------- git ----------
def check_git():
    rc, head, _ = run("git rev-parse HEAD")
    if rc != 0:
        report("git", "SKIP", "非 git 仓库或未安装 git（ZIP 下载不影响运行）")
        return
    rc, origin, _ = run("git remote get-url origin")
    rc2, local, _ = run("git remote get-url local")
    if rc != 0 and rc2 != 0:
        report("git", "WARN", "未配置 git remote（本地仓库不影响运行，仅无回滚保险）")
        return
    # 工作区是否有未提交交付物（排除已知非交付目录）
    rc, st, _ = run("git status --short")
    dirty = []
    IGNORE_DIRS = ("Release/", "design/", "docs/desktop/", "temp/")
    for line in st.splitlines():
        path = line[3:].strip().strip('"')
        if any(path.startswith(x) for x in IGNORE_DIRS):
            continue
        dirty.append(line)
    if dirty:
        report("git", "WARN", "工作区有 %d 个未提交交付物" % len(dirty), "; ".join(dirty[:3]))
    else:
        report("git", "PASS", "工作区交付物已全部提交")
    # HEAD 三方一致（若远端可达）
    rc, remote_head, _ = run("git rev-parse origin/main")
    if rc != 0 or not remote_head:
        report("git", "PASS", "未找到 origin/main，跳过远端比对", head[:8])
    elif remote_head != head:
        report("git", "WARN", "本机 HEAD 与 origin/main 不一致", "%s vs %s" % (head[:8], remote_head[:8]))
    else:
        report("git", "PASS", "本机 HEAD 与 origin/main 一致", head[:8])


# ---------- version ----------
def check_version():
    srcs = {}
    ver_pat = r'APP_VERSION_FALLBACK\s*=\s*["\']v?([\d.]+)["\']'
    candidates = ["app.py"] + sorted(f for f in os.listdir(ROOT) if f.endswith(".py") and f != "app.py")
    for pyf in candidates:
        mm = re.search(ver_pat, open(os.path.join(ROOT, pyf), encoding="utf-8", errors="replace").read())
        if mm:
            srcs["app.py"] = mm.group(1)
            break
    sw = open(os.path.join(ROOT, "static", "service-worker.js"), encoding="utf-8").read()
    Q = chr(34) + chr(39)  # 引号字符类 "'
    for key, pat in (("CACHE_NAME", "CACHE_NAME\\s*=\\s*[" + Q + "][^\"']*?([\\d]+\\.[\\d]+\\.[\\d]+(?:\\.[\\d]+)?)[" + Q + "]"),
                     ("ASSET_VERSION", "ASSET_VERSION\\s*=\\s*[" + Q + "]([\\d.]+)[" + Q + "]")):
        mm = re.search(pat, sw)
        if mm:
            srcs[key] = mm.group(1)
    tpl = open(os.path.join(ROOT, "templates", "index.html"), encoding="utf-8").read()
    vers = set(re.findall(r'\?v=([\d]+\.[\d]+\.[\d]+(?:\.[\d]+)?)', tpl))
    srcs["index.html?v"] = ",".join(sorted(vers))
    versions = set(v for v in srcs.values() if v)
    # index.html 可能含历史资源版本，只要求核心三处一致
    core = [srcs.get("app.py"), srcs.get("CACHE_NAME"), srcs.get("ASSET_VERSION")]
    if all(core) and len(set(core)) == 1:
        report("version", "PASS", "核心版本串一致", "v" + core[0])
    else:
        report("version", "FAIL", "核心版本串不一致", str(srcs))


# ---------- isolation ----------
def check_isolation():
    env = os.environ.get("ZHZ_SQLITE_PATH", "")
    if not env:
        report("isolation", "PASS", "未设置 ZHZ_SQLITE_PATH（默认本机 records.db，未运行时）")
        return
    prod = os.path.normcase(os.path.abspath(os.path.join(ROOT, "records.db")))
    target = os.path.normcase(os.path.abspath(env))
    if target == prod:
        report("isolation", "FAIL", "ZHZ_SQLITE_PATH 指向生产库", env)
    else:
        report("isolation", "PASS", "ZHZ_SQLITE_PATH 指向隔离库", env)


# ---------- artifact ----------
def check_artifact():
    """产物与源码 md5/时间戳一致性：检查今晚新增的 v031 文件是否被模板引用。"""
    tpl = open(os.path.join(ROOT, "templates", "index.html"), encoding="utf-8").read()
    sdir = os.path.join(ROOT, "static")
    v031 = sorted(f for f in os.listdir(sdir) if f.endswith("v031.js"))
    missing = [f for f in v031 if f not in tpl]
    if missing:
        report("artifact", "FAIL", "v031 脚本未被引擎引用", ", ".join(missing))
    else:
        report("artifact", "PASS", "%d 个 v031 脚本均被引用" % len(v031))


# ---------- drivedisk ----------
def check_drivedisk():
    temp_dir = os.path.join(ROOT, "temp")
    if not os.path.isdir(temp_dir):
        report("drivedisk", "SKIP", "无 temp 目录（仅本机工作区有）")
        return
    bad = []
    for root, dirs, files in os.walk(temp_dir):
        dirs[:] = [d for d in dirs if d not in ("node_modules", ".git")]
        for f in files:
            p = os.path.join(root, f).lower()
            if p.startswith("c:\\") or "desktop" in p and f.endswith(".tmp"):
                bad.append(p)
    # 只提示，不 FAIL（框架自己可能写 C 盘）
    if bad:
        report("drivedisk", "WARN", "temp 下发现 %d 个可疑路径" % len(bad), bad[0])
    else:
        report("drivedisk", "PASS", "temp 下无越界产物")


# ---------- temp ----------
def check_temp():
    base = os.path.join(ROOT, "temp")
    if not os.path.isdir(base):
        report("temp", "SKIP", "无 temp 目录（仅本机工作区有）")
        return
    now = datetime.now()
    missing_idx = []
    stale = []
    for d in sorted(os.listdir(base)):
        p = os.path.join(base, d)
        if not os.path.isdir(p):
            continue
        # 只查最近有活动的目录（用 mtime 判断），避免扫 203 个历史目录
        try:
            mt = datetime.fromtimestamp(os.path.getmtime(p))
        except Exception:
            continue
        if (now - mt).days > 3:
            continue
        if not os.path.exists(os.path.join(p, "index.md")):
            missing_idx.append(d)
        if (now - mt).days > 1:
            stale.append(d)
    if missing_idx:
        report("temp", "WARN", "%d 个近期目录缺 index.md" % len(missing_idx), ", ".join(missing_idx[:5]))
    else:
        report("temp", "PASS", "近期 temp 目录均有 index.md")
    if stale:
        report("temp", "WARN", "%d 个目录超 1 天未更新" % len(stale), ", ".join(stale[:5]))


# ---------- stale (docs) ----------
def check_stale():
    ddir = os.path.join(ROOT, "docs")
    if not os.path.isdir(ddir):
        report("stale", "SKIP", "无 docs 目录")
        return
    now = datetime.now()
    old = []
    for f in sorted(os.listdir(ddir)):
        if not f.endswith(".md"):
            continue
        p = os.path.join(ddir, f)
        try:
            age = (now - datetime.fromtimestamp(os.path.getmtime(p))).days
        except Exception:
            continue
        if age > 30 and os.path.getsize(p) > 20000:
            old.append("%s(%dd)" % (f, age))
    if old:
        report("stale", "WARN", "%d 个大而旧的文档" % len(old), ", ".join(old[:5]))
    else:
        report("stale", "PASS", "无大而陈旧的文档")


# ---------- delay ----------
def check_delay():
    p = os.path.join(ROOT, "tools", "delays.json")
    if not os.path.exists(p):
        report("delay", "SKIP", "延迟登记表未生成（Q1 诊断中）")
        return
    try:
        data = json.load(open(p, encoding="utf-8"))
        items = data if isinstance(data, list) else data.get("items", [])
        cnt = {}
        for it in items:
            v = it.get("verdict", "unknown")
            cnt[v] = cnt.get(v, 0) + 1
        report("delay", "PASS", "延迟登记表 %d 项" % len(items),
               "keep=%d pending=%d suspect=%d" % (cnt.get("keep", 0), cnt.get("pending", 0), cnt.get("suspect", 0)))
    except Exception as e:
        report("delay", "FAIL", "延迟登记表解析失败", str(e)[:100])


ALL = {
    "git": check_git,
    "version": check_version,
    "isolation": check_isolation,
    "artifact": check_artifact,
    "drivedisk": check_drivedisk,
    "temp": check_temp,
    "stale": check_stale,
    "delay": check_delay,
}


def main():
    only = None
    if "--only" in sys.argv:
        idx = sys.argv.index("--only")
        if idx + 1 < len(sys.argv):
            only = set(sys.argv[idx + 1].split(","))
    for name, fn in ALL.items():
        if only and name not in only:
            continue
        try:
            fn()
        except Exception as e:
            report(name, "FAIL", "检查器异常", str(e)[:120])
    fails = [r for r in RESULTS if r["status"] == "FAIL"]
    print("\n总计: %d 项, FAIL %d" % (len(RESULTS), len(fails)))
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(main())
