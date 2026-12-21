"""v0.16.50 · 投资与行情蓝图（原 app.py 5408–6186 行区块）

从 app.py 抽出的投资业务 + 同区块的账单批量操作/统计路由，行为与抽出前逐行一致：

    GET    /api/invest/search                     标的搜索（东财，失败降级 Mock）
    GET    /api/invest/board                      板块/行情榜
    GET    /api/invest/overview                   投资总览
    GET    /api/invest/kline                      K 线（带进程内 TTL 缓存）
    GET    /api/invest/quote                      单标的实时行情
    POST   /api/invest/quotes/sync                批量行情同步
    GET    /api/invest/platforms                  投资平台列表
    POST   /api/invest/platforms                  新增投资平台
    PUT    /api/invest/platforms/<int:pid>        编辑投资平台
    DELETE /api/invest/platforms/<int:pid>        删除投资平台
    POST   /api/invest/holdings                   新增持仓（买入）
    PUT    /api/invest/holdings/<int:hid>         编辑持仓
    DELETE /api/invest/holdings/<int:hid>         删除持仓（清仓退款）
    POST   /api/invest/dca-plans                  新增定投计划
    PUT    /api/invest/dca-plans/<int:did>        编辑定投计划
    DELETE /api/invest/dca-plans/<int:did>        删除定投计划
    POST   /api/records/batch/delete              批量软删除账单
    PUT    /api/records/batch/category            批量改分类
    GET    /api/statistics                        总览统计（cache_ext memoize）
    GET    /api/records/recent_7_days             近 7 天趋势（cache_ext memoize）

边界约定
--------
1. 鉴权沿用 app.py 的 before_request（JWT → g.current_user）+ 路由上的
   @login_required；本蓝图不新增也不放宽任何守卫。
2. 资金口径（team-lead 决策 B）：买入 = 扣 accounts.balance + 写/加仓 holdings，
   不写 records；删除持仓 = 撤销式清仓退款。扣款只走 database.buy_holding /
   database.liquidate_holding，本文件不出现第二条扣款路径。
3. 行情/K 线缓存是进程内 dict + threading.Lock，仅作加速；外部行情唯一入口是
   invest_eastmoney（失败降级 invest_mock）。
4. 应用级 after_request（缓存失效总闸门 _invalidate_caches_after_write）仍在
   app.py 中全局注册，不在本蓝图内（蓝图 after_request 只作用于本蓝图路由）。
"""

from __future__ import annotations

import datetime
import re
import threading
import time

from flask import Blueprint, current_app, jsonify, request

import cache_ext
import database
import invest_eastmoney
import invest_mock
from auth_guard import login_required

invest_bp = Blueprint("invest_api_v01650", __name__)


# ---------------- 投资接口（v0.13.3） ----------------
#
# 全部落在 /api/invest/*，全部挂 @login_required，全部由 database._uid() 做用户隔离。
# 资金口径（team-lead 决策 B）：买入 = 扣 accounts.balance + 写/加仓 holdings，**不写 records**；
# 删除持仓 = 撤销式清仓退款。全项目只有 database.buy_holding / database.liquidate_holding
# 两处能动这两张表，本文件禁止出现第二条扣款路径。

# 单一错误码映射源：数据库层只回中文文案，状态码在这里统一决定，避免各路由各写一套
def _invest_status(error):
    """按数据库层返回的中文文案决定 HTTP 状态码。

    跨用户 / 不存在一律 404（**不用 403**，避免泄露「这条数据存在但不属于你」）。
    """
    if not error:
        return 200
    if "不存在" in error:
        return 404
    # 冲突类：同名 / 已存在 / 平台下还有持仓（先清仓再删）
    if "已有" in error or "同名" in error or "还有" in error:
        return 409
    return 400


def _to_number(value, default=0.0):
    """把请求里的数字字段转成 float；非数字 / 布尔一律回落默认值。"""
    if isinstance(value, bool) or value is None or value == "":
        return default
    try:
        return float(value)
    except (TypeError, ValueError):
        return default


# 资产类型 -> 中文品类：投资页选中标的时的展示文案（股票 / 基金 / 黄金）
_INVEST_CATEGORY_LABELS = {"stock": "股票", "fund": "基金", "gold": "黄金", "bond": "债券"}


@invest_bp.route("/api/invest/search", methods=["GET"])
@login_required
def invest_search():
    """标的代码 / 名称 / 拼音搜索（东方财富全市场，失败自动降级本地 Mock）。

    `?keyword=005827&limit=10` → 200 {total, items:[{ticker,name,asset_type,price,source}]}
    未命中返回 {total: 0, items: []}（**不是 404**），前端据此显示「没有找到匹配的标的」。
    """
    keyword = request.args.get("keyword", "")
    if not isinstance(keyword, str) or not keyword.strip():
        return jsonify(error="请输入标的名称或代码"), 400
    keyword = keyword.strip()
    if len(keyword) > 50:
        return jsonify(error="搜索关键字不能超过 50 个字"), 400

    limit = _to_number(request.args.get("limit", 10), 10)
    try:
        limit = int(limit)
    except (TypeError, ValueError, OverflowError):
        limit = 10
    if limit <= 0 or limit > 50:
        limit = 10

    items, fallback, reason = invest_eastmoney.search_with_fallback_info(keyword, limit)
    if fallback:
        current_app.logger.warning("[v0.13.4][投资搜索][东财不可用，回退本地字典] %s: %s", keyword, reason)
    # 两种字段名一起下发：code/name/category/type 是新契约，
    # ticker/asset_type/price 是 v0.13.3 前端已在用的旧字段，改契约要同时改前端，没到那一步。
    out = [
        {
            "code": it.get("ticker"),
            "name": it.get("name"),
            "category": _INVEST_CATEGORY_LABELS.get(it.get("asset_type"), "其他"),
            "type": it.get("asset_type"),
            "ticker": it.get("ticker"),
            "asset_type": it.get("asset_type"),
            "price": it.get("price", 0),
            "source": it.get("source"),
        }
        for it in items
    ]
    resp = {"total": len(out), "items": out, "fallback": fallback}
    if fallback:
        # 降级时必须让前端说清楚，别让用户以为「本地字典就是全部市场」
        resp["notice"] = "东方财富接口暂时不可用，已回退本地字典，结果可能不全"
    return jsonify(**resp)


@invest_bp.route("/api/invest/board", methods=["GET"])
@login_required
def invest_board():
    """投资看板聚合数据：一次请求拿全持仓 Tab 需要的全部数据。

    `?account=天天基金` → 200 {account, total_market_value, total_cost, day_pl, platforms}
    市值 / 盈亏一律服务端算好下发，前端不做二次计算。
    """
    account = request.args.get("account", "")
    if not isinstance(account, str) or not account.strip():
        return jsonify(error="请先指定要查看的投资账户"), 400

    board, error = database.list_invest_board(account.strip())
    if error is not None:
        return jsonify(error=error), _invest_status(error)
    return jsonify(board)


@invest_bp.route("/api/invest/overview", methods=["GET"])
@login_required
def invest_overview():
    """全部投资账户总览：一次请求拿所有账户的持仓与盈亏汇总。

    语义：`/api/invest/board` 是「单账户」，本接口是「跨账户扁平聚合」。
    用户不必先进资产页挑账户，在「我的」页就能看到全部持仓。

    返回 200：
    {
      total_market_value, total_cost, total_pl, day_pl,
      market_available,               # 是否至少有一个持仓同步过行情价
      accounts: [{name, market_value, cost, pl, pl_percent, holdings_count}],
      holdings: [{account, platform, platform_id, id, name, ticker, asset_type,
                  shares, cost_price, current_price, market_value, pl, pl_percent,
                  price_source}]
    }
    无投资账户时返回全 0 + 空数组（**不是 404 / 不是 500**），前端直接显示空态。
    单个账户聚合失败只跳过该账户并记日志，绝不让整页 500。
    """
    empty = {
        "total_market_value": 0.0,
        "total_cost": 0.0,
        "total_pl": 0.0,
        "day_pl": 0.0,
        "market_available": False,
        "accounts": [],
        "holdings": [],
    }

    try:
        accounts = database.list_accounts()
    except Exception as exc:  # noqa: BLE001 - 账户读取失败才整体报错，且要说清原因
        current_app.logger.warning("[投资总览] 读取账户列表失败: %s", exc)
        return jsonify(error="读取投资账户失败，请稍后重试"), 500

    # 用户隔离已由 database.list_accounts() 内部按 user_id 完成，这里只做类型筛选
    invest_names = [
        acc.get("name") for acc in accounts if acc.get("type") == "investment"
    ]
    if not invest_names:
        return jsonify(**empty)

    total_market_value = 0.0
    total_cost = 0.0
    total_day_pl = 0.0
    market_available = False
    account_items = []
    flat_holdings = []
    skipped = []

    for name in invest_names:
        try:
            board, error = database.list_invest_board(name)
        except Exception as exc:  # noqa: BLE001 - 单账户异常必须隔离
            current_app.logger.warning("[投资总览] 账户「%s」聚合异常: %s", name, exc)
            skipped.append(name)
            continue
        if error is not None:
            # 例如账户刚被改成普通账户 / 平台数据异常，跳过即可，不影响其它账户
            current_app.logger.info("[投资总览] 跳过账户「%s」: %s", name, error)
            skipped.append(name)
            continue

        market_value = round(float(board.get("total_market_value") or 0), 2)
        cost = round(float(board.get("total_cost") or 0), 2)
        profit = round(market_value - cost, 2)
        profit_percent = round(profit / cost * 100, 2) if cost > 0 else 0.0
        day_pl_obj = board.get("day_pl") or {}
        day_amount = round(float(day_pl_obj.get("amount") or 0), 2)

        holdings_count = 0
        for platform in board.get("platforms") or []:
            platform_name = platform.get("name") or ""
            platform_id = platform.get("id")
            for holding in platform.get("holdings") or []:
                # price 是后端唯一对外可见单价（有行情价用行情价，否则回落成本价）
                visible_price = round(float(holding.get("price") or 0), 4)
                price_source = holding.get("price_source") or "cost"
                if price_source == "market":
                    market_available = True
                flat_holdings.append(
                    {
                        "account": name,
                        "platform": platform_name,
                        "platform_id": platform_id,
                        "id": holding.get("id"),
                        "name": holding.get("name") or "",
                        "ticker": holding.get("ticker") or "",
                        "asset_type": holding.get("asset_type") or "",
                        "shares": round(float(holding.get("shares") or 0), 4),
                        "cost_price": round(float(holding.get("cost_price") or 0), 4),
                        "current_price": visible_price,
                        "market_value": round(float(holding.get("market_value") or 0), 2),
                        "pl": round(float(holding.get("pl") or 0), 2),
                        "pl_percent": round(float(holding.get("pl_percent") or 0), 2),
                        "price_source": price_source,
                    }
                )
                holdings_count += 1

        account_items.append(
            {
                "name": name,
                "market_value": market_value,
                "cost": cost,
                "pl": profit,
                "pl_percent": profit_percent,
                "holdings_count": holdings_count,
            }
        )
        total_market_value += market_value
        total_cost += cost
        total_day_pl += day_amount

    # 市值从高到低，用户一眼看到钱在哪
    account_items.sort(key=lambda item: item["market_value"], reverse=True)
    # 持仓按市值降序 + 二级按账户名，保证每次刷新顺序稳定
    flat_holdings.sort(key=lambda item: (-item["market_value"], item["account"], item["id"] or 0))

    total_market_value = round(total_market_value, 2)
    total_cost = round(total_cost, 2)
    resp = {
        "total_market_value": total_market_value,
        "total_cost": total_cost,
        "total_pl": round(total_market_value - total_cost, 2),
        "day_pl": round(total_day_pl, 2),
        "market_available": market_available,
        "accounts": account_items,
        "holdings": flat_holdings,
    }
    if skipped:
        resp["skipped_accounts"] = skipped
    return jsonify(resp)


# ---------------- 投资 K 线 / 行情（v0.15） ----------------
# 数据链路：东方财富历史 K 线（push2his，无鉴权）→ 30 分钟进程内缓存 → 前端 ECharts。
# 上游任何异常都必须降级为本地点位（source="mock"）并显式 degraded，绝不 500。
_INVEST_KLINE_TTL_SECONDS = 30 * 60
_INVEST_KLINE_PERIODS = ("day", "week", "month")
_INVEST_KLINE_CACHE_MAX = 256
_INVEST_QUOTE_MAX_CODES = 20
_invest_kline_cache = {}
_invest_kline_cache_lock = threading.Lock()
# v0.16.34.13：批量报价短缓存（30s）——行情 30s 内不会变，避免切页反复等东财 4s 超时
_INVEST_QUOTE_TTL_SECONDS = 30
_INVEST_QUOTE_CACHE_MAX = 128
_invest_quote_cache = {}
_invest_quote_cache_lock = threading.Lock()


def _quote_cache_get(key):
    now = time.time()
    with _invest_quote_cache_lock:
        entry = _invest_quote_cache.get(key)
        if not entry:
            return None
        if now - entry["at"] > _INVEST_QUOTE_TTL_SECONDS:
            _invest_quote_cache.pop(key, None)
            return None
        return entry["payload"]


def _quote_cache_put(key, payload):
    with _invest_quote_cache_lock:
        if len(_invest_quote_cache) >= _INVEST_QUOTE_CACHE_MAX:
            overflow = _INVEST_QUOTE_CACHE_MAX // 4
            for old_key, _ in sorted(
                _invest_quote_cache.items(), key=lambda kv: kv[1]["at"]
            )[: max(1, overflow)]:
                _invest_quote_cache.pop(old_key, None)
        _invest_quote_cache[key] = {"at": time.time(), "payload": payload}


def _invest_time_text():
    return datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def _invest_kline_cache_get(key):
    now = time.time()
    with _invest_kline_cache_lock:
        entry = _invest_kline_cache.get(key)
        if not entry:
            return None
        if now - entry["at"] > _INVEST_KLINE_TTL_SECONDS:
            _invest_kline_cache.pop(key, None)
            return None
        return entry["payload"]


def _invest_kline_cache_put(key, payload):
    with _invest_kline_cache_lock:
        if len(_invest_kline_cache) >= _INVEST_KLINE_CACHE_MAX:
            overflow = _INVEST_KLINE_CACHE_MAX // 4
            for old_key, _ in sorted(
                _invest_kline_cache.items(), key=lambda kv: kv[1]["at"]
            )[: max(1, overflow)]:
                _invest_kline_cache.pop(old_key, None)
        _invest_kline_cache[key] = {"at": time.time(), "payload": payload}


def _invest_fetch_quotes(codes):
    """批量取行情：东财优先，异常/空结果降级本地参考价，返回 (quotes, degraded, notice)。"""
    # v0.16.34.13：报价短缓存（30s）。投资页频繁切换/刷新时不再每次等东财 4s 超时。
    # key 用排序后的代码元组，顺序不同但标的相同也算命中；降级结果也缓存，
    # 避免上游故障时对同一批代码反复打 4s 超时请求。
    cache_key = tuple(sorted(set(codes)))
    cached = _quote_cache_get(cache_key)
    if cached is not None:
        return cached
    try:
        quotes = invest_eastmoney.fetch_quote_batch(codes)
    except Exception as exc:  # noqa: BLE001 - 上游异常一律降级，不许冒泡成 500
        current_app.logger.warning("[行情] 东方财富报价失败，降级本地参考价: %s", exc)
        result = (invest_mock.quote_batch(codes), True, "行情服务暂时不可用，当前为本地参考价，仅供界面预览")
        _quote_cache_put(cache_key, result)
        return result
    if not quotes:
        result = (invest_mock.quote_batch(codes), True, "东方财富未返回报价，当前为本地参考价，仅供界面预览")
        _quote_cache_put(cache_key, result)
        return result
    result = (quotes, False, None)
    _quote_cache_put(cache_key, result)
    return result


@invest_bp.route("/api/invest/kline", methods=["GET"])
@login_required
def invest_kline():
    """历史 K 线：?code=600519&period=day|week|month&limit=240。

    返回标准化 OHLCV：{code, period, name, source, count, points:[{date,open,close,low,high,volume}]}
    30 分钟内同一 (code, period, limit) 命中服务端缓存（cached=true）。
    """
    code = (request.args.get("code") or "").strip()
    if not code:
        return jsonify(error="请传入标的代码"), 400
    if len(code) > 20:
        return jsonify(error="标的代码最长 20 个字符"), 400

    period = (request.args.get("period") or "day").strip().lower()
    if period not in _INVEST_KLINE_PERIODS:
        return jsonify(error="period 仅支持 day / week / month"), 400

    raw_limit = request.args.get("limit")
    if raw_limit in (None, ""):
        limit = invest_eastmoney.KLINE_DEFAULT_LIMITS.get(period, 240)
    else:
        try:
            limit = int(float(raw_limit))
        except (TypeError, ValueError, OverflowError):
            return jsonify(error="limit 必须是正整数"), 400
        if limit <= 0:
            return jsonify(error="limit 必须是正整数"), 400
    limit = max(1, min(limit, invest_eastmoney.KLINE_MAX_LIMIT))

    cache_key = (code.upper(), period, limit)
    cached_payload = _invest_kline_cache_get(cache_key)
    if cached_payload is not None:
        data = dict(cached_payload)
        data["cached"] = True
        return jsonify(**data)

    degraded = False
    notice = None
    try:
        result = invest_eastmoney.fetch_kline(code, period, limit)
    except Exception as exc:  # noqa: BLE001 - 断网/上游改版都只降级
        current_app.logger.warning("[K线] 东方财富不可用，降级本地模拟曲线: %s", exc)
        result = {
            "code": code,
            "period": period,
            "name": invest_mock.display_name(code),
            "source": "mock",
            "points": invest_mock.synthetic_kline(code, period, limit),
        }
        degraded = True
        notice = "行情服务暂时不可用，当前为本地模拟曲线，仅供界面预览"

    points = result.get("points") or []
    payload = {
        "code": result.get("code") or code,
        "period": result.get("period") or period,
        "name": result.get("name") or invest_mock.display_name(code),
        "source": result.get("source") or "eastmoney",
        "degraded": degraded,
        "notice": notice,
        "count": len(points),
        "points": points,
        "cached": False,
        "fetched_at": _invest_time_text(),
    }
    # 只缓存成功结果：断网时每次重试都能重新试探上游，不被坏结果锁 30 分钟
    if not degraded and points:
        _invest_kline_cache_put(cache_key, payload)
    return jsonify(**payload)


@invest_bp.route("/api/invest/quote", methods=["GET"])
@login_required
def invest_quote():
    """批量报价：?code=600519,510300 → {total, requested, items:[{code,name,price,...}]}。"""
    raw = request.args.get("codes") or request.args.get("code") or ""
    codes = []
    seen = set()
    for part in re.split(r"[,;，；\s]+", raw):
        code = part.strip()
        if not code or code in seen:
            continue
        seen.add(code)
        codes.append(code)
    if not codes:
        return jsonify(error="请传入标的代码"), 400
    if len(codes) > _INVEST_QUOTE_MAX_CODES:
        return jsonify(error="一次最多查询 %d 个标的" % _INVEST_QUOTE_MAX_CODES), 400

    quotes, degraded, notice = _invest_fetch_quotes(codes)
    items = quotes or []
    payload = {
        "total": len(items),
        "requested": len(codes),
        "items": items,
        "degraded": degraded,
    }
    if notice:
        payload["notice"] = notice
    return jsonify(**payload)


@invest_bp.route("/api/invest/quotes/sync", methods=["POST"])
@login_required
def invest_quotes_sync():
    """把最新行情价写回持仓：只 UPDATE holdings.current_price，不碰份额/成本/余额。"""
    body = request.get_json(silent=True)
    if not isinstance(body, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400
    account = body.get("account")
    if not isinstance(account, str) or not account.strip():
        return jsonify(error="请先指定要同步的投资账户"), 400
    account = account.strip()

    items, error = database.list_holding_tickers(account)
    if error is not None:
        return jsonify(error=error), _invest_status(error)

    tickers = [it["ticker"] for it in (items or []) if (it.get("ticker") or "").strip()]
    if not tickers:
        return jsonify(
            account=account,
            updated=0,
            skipped=0,
            missing=0,
            quotes=[],
            degraded=False,
            notice="这个账户还没有带标的代码的持仓",
            synced_at=_invest_time_text(),
        )

    quotes, degraded, notice = _invest_fetch_quotes(tickers)
    price_map = {}
    for quote in quotes or []:
        try:
            price = float(quote.get("price") or 0)
        except (TypeError, ValueError):
            continue
        if price > 0:
            price_map[str(quote.get("code") or "").strip()] = price

    updated, skipped, apply_error = database.apply_holding_quotes(account, price_map)
    if apply_error is not None:
        return jsonify(error=apply_error), _invest_status(apply_error)

    payload = {
        "account": account,
        "updated": updated,
        "skipped": skipped,
        "missing": max(0, len(tickers) - len(price_map)),
        "quotes": quotes or [],
        "degraded": degraded,
        "synced_at": _invest_time_text(),
    }
    if notice:
        payload["notice"] = notice
    return jsonify(**payload)


@invest_bp.route("/api/invest/platforms", methods=["GET"])
@login_required
def list_invest_platforms():
    """某投资账户下的子平台列表（带持仓数与市值），给「新建持仓」弹窗的下拉用。"""
    account = request.args.get("account", "")
    if not isinstance(account, str) or not account.strip():
        return jsonify(error="请先指定投资账户"), 400

    platforms, error = database.list_invest_platforms(account.strip())
    if error is not None:
        return jsonify(error=error), _invest_status(error)
    return jsonify(count=len(platforms), platforms=platforms, account=account.strip())


@invest_bp.route("/api/invest/platforms", methods=["POST"])
@login_required
def create_invest_platform():
    """新建子平台。body: {"account": "天天基金", "name": "支付宝"}"""
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400

    account = data.get("account")
    if not isinstance(account, str) or not account.strip():
        return jsonify(error="请先指定投资账户"), 400
    name = data.get("name")
    if not isinstance(name, str) or not name.strip():
        return jsonify(error="平台名称不能为空"), 400

    platform, error = database.create_platform(account.strip(), name.strip())
    if error is not None:
        return jsonify(error=error), _invest_status(error)
    return jsonify(platform), 201


@invest_bp.route("/api/invest/platforms/<int:pid>", methods=["PUT"])
@login_required
def update_invest_platform(pid):
    """子平台改名。body: {"name": "支付宝"}"""
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400

    name = data.get("name")
    if not isinstance(name, str) or not name.strip():
        return jsonify(error="平台名称不能为空"), 400

    platform, error = database.rename_platform(pid, name.strip())
    if error is not None:
        return jsonify(error=error), _invest_status(error)
    return jsonify(platform)


@invest_bp.route("/api/invest/platforms/<int:pid>", methods=["DELETE"])
@login_required
def delete_invest_platform(pid):
    """删子平台。平台下还有持仓就拒绝（409），先清仓再删——删空平台不涉及任何资金。"""
    deleted, error = database.delete_platform(pid)
    if not deleted:
        return jsonify(error=error), _invest_status(error)
    return jsonify(deleted=pid)


@invest_bp.route("/api/invest/holdings", methods=["POST"])
@login_required
def create_invest_holding():
    """**全局唯一的投资入账口**（手动建仓 / AI 确认建仓 / 未来的 CSV 导入都走这里）。

    body: {
      "account": "天天基金", "platform_id": 3, "ticker": "005827",
      "name": "易方达蓝筹精选", "asset_type": "fund",
      "shares": 1000, "cost_price": 1.0, "amount": 1000,
      "dca": {"amount": 500, "frequency": "monthly", "next_date": "2026-11-01"}
    }
    201 {holding, platform, dca, record, balance}
    """
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400

    account = data.get("account")
    if not isinstance(account, str) or not account.strip():
        return jsonify(error="请先指定投资账户"), 400
    name = data.get("name")
    if not isinstance(name, str) or not name.strip():
        return jsonify(error="请填写标的名称"), 400

    # 决策 D 的写入侧：只允许在**建仓**时给定金额三要素，改只能改元信息
    price = data.get("price")
    if price is None:
        price = data.get("cost_price")
    dca = data.get("dca")
    if not isinstance(dca, dict):
        dca = None

    # v0.13.3：扣款来源账户（可选）。空串 = 用投资账户自己的可用资金。
    source_account = data.get("source_account", "")
    if source_account is None:
        source_account = ""
    if not isinstance(source_account, str):
        return jsonify(error="source_account 必须是账户名"), 400

    payload, error = database.buy_holding(
        account.strip(),
        platform_id=data.get("platform_id"),
        name=name.strip(),
        ticker=str(data.get("ticker") or "").strip(),
        asset_type=data.get("asset_type", database.DEFAULT_ASSET_TYPE),
        shares=_to_number(data.get("shares"), 0),
        price=_to_number(price, 0),
        amount=_to_number(data.get("amount"), 0),
        dca=dca,
        source_account=source_account.strip(),
    )
    if error is not None:
        return jsonify(error=error), _invest_status(error)
    return jsonify(payload), 201


@invest_bp.route("/api/invest/holdings/<int:hid>", methods=["PUT"])
@login_required
def update_invest_holding(hid):
    """改持仓**元信息**（名称 / 代码 / 资产类型 / 平台）。

    决策 D：**份额与成本一律不许改**——金额填错请走「删除（清仓退款）后重建」，
    否则 shares / cost_price / cost_total 三者漂移，勾稽再也对齐不上。
    """
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400

    for forbidden in ("shares", "cost_price", "price", "cost_total", "amount"):
        if forbidden in data:
            return jsonify(
                error="份额与成本不支持修改，金额填错了请先清仓再重新建仓"
            ), 400

    allowed = ("name", "ticker", "asset_type", "platform_id")
    if not any(key in data for key in allowed):
        return jsonify(error="至少要传 name / ticker / asset_type / platform_id 之一"), 400

    if "name" in data and (not isinstance(data["name"], str) or not data["name"].strip()):
        return jsonify(error="标的名称不能为空"), 400

    holding, error = database.update_holding_meta(
        hid,
        name=data["name"].strip() if "name" in data else None,
        ticker=data.get("ticker"),
        asset_type=data.get("asset_type"),
        platform_id=data.get("platform_id"),
    )
    if error is not None:
        return jsonify(error=error), _invest_status(error)
    return jsonify(holding)


@invest_bp.route("/api/invest/holdings/<int:hid>", methods=["DELETE"])
@login_required
def delete_invest_holding(hid):
    """撤销式清仓：可用资金加回累计成本并删除持仓，该持仓的定投计划一并暂停。"""
    payload, error = database.liquidate_holding(hid)
    if error is not None:
        return jsonify(error=error), _invest_status(error)
    return jsonify(payload)


@invest_bp.route("/api/invest/dca-plans", methods=["POST"])
@login_required
def create_dca_plan():
    """给持仓挂一条定投计划。本期只落库 + 展示，不自动生成任何账目。

    body: {"holding_id": 5, "amount": 500, "frequency": "monthly", "next_date": "2026-11-01"}
    """
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400

    holding_id = data.get("holding_id")
    try:
        holding_id = int(holding_id)
    except (TypeError, ValueError):
        return jsonify(error="holding_id 必须是整数"), 400

    if "amount" not in data:
        return jsonify(error="请填写定投金额"), 400

    plan, error = database.create_dca_plan(
        holding_id,
        _to_number(data.get("amount"), 0),
        frequency=data.get("frequency"),
        next_date=str(data.get("next_date") or "").strip(),
        status=data.get("status"),
    )
    if error is not None:
        return jsonify(error=error), _invest_status(error)
    return jsonify(plan), 201


@invest_bp.route("/api/invest/dca-plans/<int:did>", methods=["PUT"])
@login_required
def update_dca_plan(did):
    """改定投计划（金额 / 频率 / 下次扣款日 / 状态），只改计划本身，不产生任何账目。"""
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400

    plan, error = database.update_dca_plan(
        did,
        amount=data.get("amount"),
        frequency=data.get("frequency"),
        next_date=data.get("next_date"),
        status=data.get("status"),
    )
    if error is not None:
        return jsonify(error=error), _invest_status(error)
    return jsonify(plan)


@invest_bp.route("/api/invest/dca-plans/<int:did>", methods=["DELETE"])
@login_required
def delete_dca_plan(did):
    """删定投计划。计划不牵涉任何余额，可安全物理删除。"""
    deleted, error = database.delete_dca_plan(did)
    if not deleted:
        return jsonify(error=error), _invest_status(error)
    return jsonify(deleted=did)


@invest_bp.route("/api/records/batch/delete", methods=["POST"])
def batch_delete_records():
    """批量删账单（v0.11.6）：走软删除，每条都按原有规则回滚账户余额。"""
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400
    ids = data.get("ids")
    if not isinstance(ids, list) or not ids:
        return jsonify(error="ids 必须是非空数组"), 400

    deleted = 0
    failed = []
    for raw in ids:
        try:
            record_id = int(raw)
        except (TypeError, ValueError):
            failed.append({"id": raw, "error": "id 必须是整数"})
            continue
        try:
            ok = database.delete_record(record_id)
        except database.RecordError as exc:
            failed.append({"id": record_id, "error": str(exc)})
            continue
        if ok:
            deleted += 1
        else:
            failed.append({"id": record_id, "error": "账单不存在或已删除"})
    return jsonify(deleted=deleted, failed=failed)


@invest_bp.route("/api/records/batch/category", methods=["PUT"])
def batch_update_record_category():
    """批量改分类（v0.11.6）：只动分类字段，不重算余额。"""
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400
    ids = data.get("ids")
    category = data.get("category")
    if not isinstance(ids, list) or not ids:
        return jsonify(error="ids 必须是非空数组"), 400
    if not isinstance(category, str) or not category.strip():
        return jsonify(error="category 必须是非空字符串"), 400

    changed, error_message = database.set_records_category(ids, category.strip())
    if error_message is not None:
        return jsonify(error=error_message), 400
    return jsonify(updated=changed)


@invest_bp.route("/api/statistics", methods=["GET"])
def statistics():
    """总览：总收入、总支出、总余额，给首页三张卡片用。

    v0.14.1：结果走 cache_ext 的 @cache.memoize(timeout=600)。缓存 key 显式
    带 uid，且把同一个 uid 传给 database.get_statistics(user_id=...)，
    key 与 SQL 用同一个值，不会因为请求上下文串到别的用户。
    """
    uid = database.current_user_id()
    return jsonify(cache_ext.statistics_data(uid))


@invest_bp.route("/api/records/recent_7_days", methods=["GET"])
def recent_7_days():
    """近 7 天收支趋势（图表数据），同样按 uid 维度 memoize(600s)。"""
    uid = database.current_user_id()
    return jsonify(cache_ext.recent_7_days_data(uid))


