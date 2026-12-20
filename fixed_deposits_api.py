"""v0.16.43 · 定存（FixedDeposit）蓝图

从 app.py 抽出的第三组独立业务路由，行为与抽出前逐行一致：

    GET    /api/fixed-deposits                          定存列表（?status=active|matured|withdrawn）
    POST   /api/fixed-deposits                          新增
    PUT    /api/fixed-deposits/<int:deposit_id>         编辑
    DELETE /api/fixed-deposits/<int:deposit_id>         删除

边界约定
--------
1. 鉴权、访问密码与多用户隔离沿用 app.py 的 before_request（读取 g.current_user），
   本蓝图不新增也不放宽任何守卫。
2. 数据读写全部走 database 的高层 API（list_fixed_deposits / create_fixed_deposit /
   update_fixed_deposit / delete_fixed_deposit），不直接写 SQL。
3. 数值上限 + math.isfinite() 双保险：拦 inf/nan（`"1e400"` → inf、`"nan"` → nan），
   避免 Infinity / NaN 写进库后让前端 JSON.parse 抛错白屏（与 invoice_api 同一口径）。
"""

from __future__ import annotations

import math

from flask import Blueprint, jsonify, request

import database

fixed_deposits_bp = Blueprint("fixed_deposits_api_v01643", __name__)


# 定存的数值上限：只为「保证利息计算不溢出成 inf」而设，业务上够用到个人记账场景
# （1 万亿本金 / 100% 年利率 / 100 年存期）。三者上限相乘 ≈ 1e14，远小于 float 上限，
# 因此 _fixed_deposit_interest 的结果必然有限，jsonify 不会再吐出 Infinity / NaN。
_FD_MAX_PRINCIPAL = 1e12
_FD_MAX_ANNUAL_RATE = 100.0
_FD_MAX_TERM_MONTHS = 1200


def _validate_fixed_deposit_payload(data, creating):
    """定存新增/编辑的公共校验。creating=True 时本金/存期/起存日/到期日必填。

    必须用 math.isfinite() 拦 inf/nan：`"1e400"` → float 得 inf、`"nan"` → nan，
    而 inf > 0 为真，能绕过下面的 >0 / >=0 判断，一路算到 _fixed_deposit_interest，
    最后 jsonify 输出 Infinity / NaN —— 前端 JSON.parse 直接抛错，整个台账白屏。
    """
    try:
        if data.get("principal") is not None:
            principal = float(data.get("principal"))
            if not math.isfinite(principal):
                return "本金必须为有限数值"
            if principal <= 0:
                return "本金必须大于 0"
            if principal > _FD_MAX_PRINCIPAL:
                return "本金超出可记录范围（上限 %.0f）" % _FD_MAX_PRINCIPAL
        if data.get("annual_rate") is not None:
            annual_rate = float(data.get("annual_rate"))
            if not math.isfinite(annual_rate):
                return "年利率必须为有限数值"
            if annual_rate < 0:
                return "年利率不能为负"
            if annual_rate > _FD_MAX_ANNUAL_RATE:
                return "年利率超出可记录范围（上限 %g%%）" % _FD_MAX_ANNUAL_RATE
        if data.get("term_months") is not None:
            term_months = float(data.get("term_months"))
            if not math.isfinite(term_months):
                return "存期必须为有限数值"
            if int(term_months) <= 0:
                return "存期必须大于 0 个月"
            if term_months > _FD_MAX_TERM_MONTHS:
                return "存期超出可记录范围（上限 %d 个月）" % _FD_MAX_TERM_MONTHS
    except (TypeError, ValueError):
        return "本金 / 年利率 / 存期格式不正确"
    except OverflowError:
        return "本金 / 年利率 / 存期数值超出范围"
    if creating:
        if data.get("principal") is None or data.get("term_months") is None:
            return "请填写本金与存期"
        if not str(data.get("start_date") or "").strip():
            return "请填写起存日期"
        if not str(data.get("maturity_date") or "").strip():
            return "请填写到期日期"
    return None


@fixed_deposits_bp.route("/api/fixed-deposits", methods=["GET"])
def list_fixed_deposits_api():
    """定存列表；?status=active|matured|withdrawn 可选筛选。"""
    status = (request.args.get("status") or "").strip()
    if status and status not in database.FIXED_DEPOSIT_STATUSES:
        return jsonify(error="status 只能是 active / matured / withdrawn"), 400
    deposits = database.list_fixed_deposits(status=status or None)
    return jsonify(count=len(deposits), deposits=deposits)


@fixed_deposits_bp.route("/api/fixed-deposits", methods=["POST"])
def create_fixed_deposit_api():
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400
    error = _validate_fixed_deposit_payload(data, creating=True)
    if error:
        return jsonify(error=error), 400
    deposit = database.create_fixed_deposit(data)
    return jsonify(deposit), 201


@fixed_deposits_bp.route("/api/fixed-deposits/<int:deposit_id>", methods=["PUT"])
def update_fixed_deposit_api(deposit_id):
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400
    error = _validate_fixed_deposit_payload(data, creating=False)
    if error:
        return jsonify(error=error), 400
    deposit = database.update_fixed_deposit(deposit_id, data)
    if deposit is None:
        return jsonify(error="定存记录不存在"), 404
    return jsonify(deposit)


@fixed_deposits_bp.route("/api/fixed-deposits/<int:deposit_id>", methods=["DELETE"])
def delete_fixed_deposit_api(deposit_id):
    if not database.delete_fixed_deposit(deposit_id):
        return jsonify(error="定存记录不存在"), 404
    return jsonify(ok=True)
