"""v0.16.24 黄金模块：服务端金价抓取 + 解析（可被测试 mock 的外部边界）。

设计要点（后端红线「外部调用必须有超时/重试上限/降级路径」）：
  * 只有本文件直接访问外网，database.py / app.py 不裸调 urllib；
  * 每次抓取硬超时 FETCH_TIMEOUT_SECONDS（默认 8s），读流有 MAX_BYTES 上限；
  * parse_gold_price_cny() 是纯函数，先把 HTML 标签剥掉再正则，页面换皮也不至于立刻瞎；
  * FETCH_STATS 暴露尝试/成功/失败计数，隔离库验收可直接对拍「第二次没抓上游」；
  * 任何失败都抛 GoldFetchError，由 database.get_gold_price() 降级为「上次成功值 + stale」。

金价源已搜证：https://goldbroker.com/charts/gold-price/cny
页面正文形如：`CN¥810.30</span> per gram, up 0.45% over 24 hours.`
"""

from __future__ import annotations

import datetime
import os
import re
import urllib.error
import urllib.request

GOLD_PRICE_URL = (
    os.getenv("ZHZ_GOLD_PRICE_URL") or "https://goldbroker.com/charts/gold-price/cny"
).strip()
SOURCE_NAME = "goldbroker.com"
FETCH_TIMEOUT_SECONDS = float(os.getenv("ZHZ_GOLD_FETCH_TIMEOUT", "8") or 8)
MAX_BYTES = 2 * 1024 * 1024
USER_AGENT = "Mozilla/5.0 (compatible; ZhiHuiZhang/0.16.24; gold-price-sync)"

# 观测计数器：并发写入只做 +=，GIL 下足够用于「是否重复抓上游」的验收对拍。
FETCH_STATS = {"attempts": 0, "successes": 0, "failures": 0}

_TAG_RE = re.compile(r"<[^>]+>")
_SPACE_RE = re.compile(r"\s+")

# 剥标签后的候选：`CN¥810.30 per gram` / `¥810.30 元/克` / `CNY 810.30/g`
_PRICE_PATTERNS = (
    re.compile(r"(?:CN\s*¥|CNY\s*¥?|¥)\s*([\d,]+(?:\.\d+)?)\s*per\s*gram", re.I),
    re.compile(r"([\d,]+(?:\.\d+)?)\s*(?:元|CNY)\s*/\s*克", re.I),
    re.compile(r"([\d,]+(?:\.\d+)?)\s*CNY\s*/\s*g\b", re.I),
)
_CHANGE_RE = re.compile(r"\b(up|down|rose|fell)\s+([\d.]+)\s*%", re.I)


class GoldFetchError(RuntimeError):
    """上游不可达 / 页面结构变了 / 价格解析不出，统一异常类型。"""


def html_to_text(html):
    """剥 HTML 标签 + 折叠空白，正则只处理纯文本，避开 class 名里乱跳的数字。"""
    return _SPACE_RE.sub(" ", _TAG_RE.sub(" ", html or "")).strip()


def parse_gold_price_cny(html):
    """从页面 HTML 解析出 {price, changePct, source}，纯函数，无 IO。

    解析不出价格一律抛 GoldFetchError，绝不返回 0 —— 0 元会被上层当成成功值
    写进 gold_prices，用户看到「今日金价 ¥0/克」比直接显示旧价更糟。
    """
    text = html_to_text(html)
    if not text:
        raise GoldFetchError("上游返回空页面")

    price = None
    for pattern in _PRICE_PATTERNS:
        match = pattern.search(text)
        if match:
            try:
                price = float(match.group(1).replace(",", ""))
            except (TypeError, ValueError):
                price = None
            if price and 1.0 <= price <= 100000.0:  # 合理区间兜底，挡住页面里的像素/编号
                break
            price = None
    if price is None:
        raise GoldFetchError("页面未解析出 CNY/克 价格")

    change_pct = 0.0
    change_match = _CHANGE_RE.search(text)
    if change_match:
        try:
            raw = float(change_match.group(2))
            change_pct = -raw if change_match.group(1).lower() in ("down", "fell") else raw
        except (TypeError, ValueError):
            change_pct = 0.0

    return {
        "price": round(price, 2),
        "changePct": round(change_pct, 2),
        "source": SOURCE_NAME,
        "sourceUrl": GOLD_PRICE_URL,
        "asOf": datetime.date.today().isoformat(),
    }


def fetch_gold_price_cny(url=None, timeout=None):
    """抓一次上游并解析；成功返回 dict，失败一律抛 GoldFetchError。

    注意：本函数只负责「单次抓取」，「每日只抓一次 / 缓存 / 陈旧降级」在
    database.get_gold_price() 里用 gold_prices 表实现，两边职责分开。
    """
    global FETCH_STATS
    FETCH_STATS["attempts"] += 1
    target = (url or GOLD_PRICE_URL).strip()
    limit = float(timeout if timeout is not None else FETCH_TIMEOUT_SECONDS)
    if not target.startswith(("http://", "https://")):
        FETCH_STATS["failures"] += 1
        raise GoldFetchError("非法金价源地址")

    request = urllib.request.Request(target, headers={"User-Agent": USER_AGENT})
    try:
        with urllib.request.urlopen(request, timeout=limit) as response:
            raw = response.read(MAX_BYTES)
    except (urllib.error.URLError, urllib.error.HTTPError, TimeoutError, OSError) as exc:
        FETCH_STATS["failures"] += 1
        raise GoldFetchError("金价源不可达：%s" % str(exc)[:120]) from exc

    try:
        result = parse_gold_price_cny(raw.decode("utf-8", "ignore"))
    except GoldFetchError:
        FETCH_STATS["failures"] += 1
        raise
    FETCH_STATS["successes"] += 1
    return result


__all__ = [
    "FETCH_STATS",
    "GoldFetchError",
    "GOLD_PRICE_URL",
    "SOURCE_NAME",
    "fetch_gold_price_cny",
    "html_to_text",
    "parse_gold_price_cny",
]
