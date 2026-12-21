"""v0.16.51 · 分类 / 账户 / 回收站蓝图（原 app.py 4943–5407 行区块）

从 app.py 抽出的台账基础数据路由，行为与抽出前逐行一致：

    回收站（3）
    GET    /api/records/trash                            回收站列表
    PUT    /api/records/<int:record_id>/restore          从回收站还原
    DELETE /api/records/<int:record_id>/purge            彻底删除

    分类接口（7）
    GET    /api/categories                               分类列表（?include_disabled=1 含已禁用）
    POST   /api/categories                               新增分类（最多两级）
    PUT    /api/categories/<int:category_id>             重命名分类
    DELETE /api/categories/<int:category_id>             删除分类
    POST   /api/categories/ensure-templates              补齐默认分类模板
    PATCH/PUT /api/categories/<int:category_id>/disabled 启用/禁用分类
    POST/PUT /api/categories/<int:category_id>/merge     合并分类（本分类 → target_id）

    账户接口（7）
    GET    /api/accounts                                 账户列表
    POST   /api/accounts                                 新增账户
    PUT    /api/accounts/<name>                          编辑账户
    DELETE /api/accounts/<name>                          删除账户
    POST   /api/accounts/<name>/adjust_balance           账户调平（生成差额账单）
    POST   /api/accounts/merge                           合并账户
    POST   /api/accounts/batch/delete                    批量删除账户

边界约定
--------
1. 鉴权沿用 app.py 的 before_request（JWT → g.current_user）+ 路由上的
   @login_required；本蓝图不新增也不放宽任何守卫。
2. 数据读写全部走 database 高层 API（分类 / 账户 / 回收站 / 调平），
   不直接写 SQL；写成功后按原有逻辑调用 cache_ext.invalidate_record_caches()。
3. 多币种校验只经 exchange_service（normalize_code / is_supported /
   DEFAULT_CURRENCY）；v0.24 账户扩展字段（kind / extras）复用
   phase2_api 的 _v024_account_kind / _v024_account_extras，本模块不反向
   import app.py，避免循环导入。
"""

from __future__ import annotations

import math
import re

from flask import Blueprint, g, jsonify, request

import cache_ext
import database
import exchange_service
from auth_guard import login_required
from phase2_api import _v024_account_extras, _v024_account_kind

ledger_bp = Blueprint("ledger_api_v01651", __name__)


# ---------------- 回收站（旧版沿用） ----------------

@ledger_bp.route("/api/records/trash", methods=["GET"])
def list_trash():
    """回收站：deleted_at 不为空的账目。"""
    records = database.list_deleted_records()
    return jsonify(count=len(records), records=records)


@ledger_bp.route("/api/records/<int:record_id>/restore", methods=["PUT"])
def restore_record(record_id):
    """从回收站恢复一条账目，余额影响重新套上。"""
    restored = database.restore_record(record_id)
    if not restored:
        return jsonify(error="回收站里没有这条记录"), 404
    record = database.get_record(record_id)
    return jsonify(record=record)


@ledger_bp.route("/api/records/<int:record_id>/purge", methods=["DELETE"])
def purge_record(record_id):
    """彻底删除：只允许删回收站里的账目。"""
    purged = database.purge_record(record_id)
    if not purged:
        return jsonify(error="回收站里没有这条记录"), 404
    return jsonify(purged=record_id)


# ---------------- 分类接口 ----------------

@ledger_bp.route("/api/categories", methods=["GET"])
def list_categories():
    """两级分类树。一级分类带 children，前端拿它做级联下拉框。

    v0.13.1 停用语义：默认只返回启用中的分类；`?include_disabled=1` 返回全量，
    **仅允许分类管理弹窗的「已停用」管理区使用**（D18：编辑态走前端零请求合成，不用这个开关）。
    """
    include_disabled = request.args.get("include_disabled") in ("1", "true", "True")
    tree = database.list_categories_tree(include_disabled=include_disabled)
    total = sum(1 + len(node["children"]) for node in tree)
    return jsonify(count=len(tree), total=total, categories=tree)


@ledger_bp.route("/api/categories", methods=["POST"])
def create_category():
    """新建分类。body: {"name": "咖啡", "parent_id": 1}（parent_id 省略 = 一级分类）"""
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400

    name = data.get("name")
    if not isinstance(name, str) or not name.strip():
        return jsonify(error="name 必须是非空字符串"), 400

    parent_id = data.get("parent_id")
    if parent_id is not None and (
        isinstance(parent_id, bool) or not isinstance(parent_id, int)
    ):
        return jsonify(error="parent_id 必须是整数或 null"), 400

    category_type = data.get("type")
    if category_type is not None and category_type not in ("expense", "income"):
        return jsonify(error="type 只能是 expense 或 income"), 400
    category, error = database.create_category(
        name.strip(),
        parent_id,
        category_type if category_type in ("expense", "income") else "expense",
    )
    if error is not None:
        # 同名冲突是「资源冲突」409，父级不存在之类是「参数不对」400
        status = 409 if "已存在" in error else 400
        return jsonify(error=error), status
    return jsonify(category), 201


@ledger_bp.route("/api/categories/<int:category_id>", methods=["PUT"])
def rename_category(category_id):
    """给分类改名。body: {"name": "咖啡奶茶"}（只能改名，不能改父级）"""
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400

    name = data.get("name")
    if not isinstance(name, str) or not name.strip():
        return jsonify(error="name 必须是非空字符串"), 400

    category, error = database.rename_category(category_id, name.strip())
    if error is not None:
        if "不存在" in error:
            return jsonify(error=error), 404
        status = 409 if "已存在" in error else 400
        return jsonify(error=error), status
    return jsonify(category)


@ledger_bp.route("/api/categories/<int:category_id>", methods=["DELETE"])
def remove_category(category_id):
    """删分类。还有子分类或还有账目在用它就拒绝（409），避免出现悬空引用。"""
    deleted, error = database.delete_category(category_id)
    if not deleted:
        if "不存在" in error:
            return jsonify(error=error), 404
        return jsonify(error=error), 409
    return jsonify(deleted=category_id)


@ledger_bp.route("/api/categories/ensure-templates", methods=["POST"])
@login_required
def ensure_category_templates():
    """v0.13.1 A6：给当前登录用户补齐一整套默认分类模板（幂等），返回本次新增条数。

    - 登录后的静默兜底：失败由前端静默（仅 console 留痕），不打断登录流程；
    - 用户在设置 / 分类管理里手动点「同步默认分类」：失败要弹 Toast，故这里返回明确错误。
    「补缺不覆盖」：已经齐了返回 added=0，用户自己删过的分类不会被复活。
    """
    user_id = g.current_user.get("id")
    try:
        added = database.ensure_category_templates(user_id)
    except Exception as exc:  # noqa: BLE001 - 手动点击场景必须能看到错误，转 500 + 中文文案
        print("[v0.13.1] 补齐默认分类失败（用户 %s）：%s" % (user_id, exc), flush=True)
        return jsonify(error="补齐默认分类失败，请稍后重试"), 500
    return jsonify(added=added, categories=database.list_categories_tree())


@ledger_bp.route("/api/categories/<int:category_id>/disabled", methods=["PATCH", "PUT"])
@login_required
def set_category_disabled(category_id):
    """停用 / 恢复分类（v0.13.1 T05）。body: {"disabled": true|false}

    PATCH 与 PUT 都接（设计文档 §5 写的是 PUT，前端契约写的是 PATCH，两种都能用）。
    「停用」≠「消失」（D16）：行保留、被历史账单引用的值仍可回读（D19），只是不再出现在新增场景的选项里。
    恢复二级分类时若上级仍是停用状态，返回 400「请先恢复上级分类」——
    否则会出现「提示恢复成功、但分类在默认树里看不见」的假成功。
    """
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400

    disabled = data.get("disabled")
    # 只认布尔（兼容 0/1 数字写法），避免 "false" 字符串被当成真值
    if isinstance(disabled, int) and not isinstance(disabled, bool) and disabled in (0, 1):
        disabled = bool(disabled)
    if not isinstance(disabled, bool):
        return jsonify(error="disabled 必须是 true 或 false"), 400

    category, error = database.set_category_disabled(category_id, disabled)
    if error is not None:
        status = 404 if "不存在" in error else 400
        return jsonify(error=error), status
    return jsonify(category=category, disabled=disabled)


@ledger_bp.route("/api/categories/<int:category_id>/merge", methods=["POST", "PUT"])
@login_required
def merge_categories(category_id):
    """把当前分类合并到另一个分类（v0.13.1 T05）。body: {"target_id": <int>}

    合并语义（D12）：源分类下的账目全部改指向目标分类，源分类置为停用（不物理删除）。
    红线：只改分类字段，不动任何金额字段、不动 accounts.balance。
    """
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400

    target_id = data.get("target_id")
    if isinstance(target_id, bool) or not isinstance(target_id, int):
        return jsonify(error="target_id 必须是整数"), 400

    result, error = database.merge_categories(category_id, target_id)
    if error is not None:
        # 「分类不存在」→ 404（含跨用户：不泄露他人分类是否存在）；其余业务校验失败 → 400
        status = 404 if "不存在" in error else 400
        return jsonify(error=error), status

    return jsonify(
        ok=True,
        moved=result["moved"],
        migrated_records=result["migrated_records"],
        source_id=result["source_id"],
        target_id=result["target_id"],
        disabled_source_ids=result["disabled_source_ids"],
        source=result["source"],
        target=result["target"],
        # Q3：合并后前端直接用这份最新树整体覆盖 state.categories，避免四处增量拼接残留脏状态
        categories=database.list_categories_tree(),
    )


# ---------------- 账户接口 ----------------

@ledger_bp.route("/api/accounts", methods=["GET"])
def list_accounts():
    """所有账户及当前余额、大类；groups 是按大类分好组的版本，前端下接用。"""
    # S1-1：请求内只查一次账户；分组复用同一份结果，不再内部重复 list_accounts
    rows = database.list_accounts_cached()
    return jsonify(
        count=len(rows),
        accounts=rows,
        groups=database.list_accounts_grouped(rows),
        group_names=list(database.ACCOUNT_GROUPS),
    )


@ledger_bp.route("/api/accounts", methods=["POST"])
def create_account():
    """新建账户。body: {"name": "招行卡", "group_name": "储蓄账户", "balance": 0}"""
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400

    name = data.get("name")
    if not isinstance(name, str) or not name.strip():
        return jsonify(error="name 必须是非空字符串"), 400

    group_name = data.get("group_name", database.DEFAULT_GROUP)
    if not isinstance(group_name, str) or group_name not in database.ACCOUNT_GROUPS:
        return jsonify(
            error="group_name 只能是 " + " / ".join(database.ACCOUNT_GROUPS)
        ), 400

    balance = data.get("balance", 0)
    if (isinstance(balance, bool) or not isinstance(balance, (int, float))
            or not math.isfinite(balance)):
        return jsonify(error="balance 必须是数字"), 400

    # v0.13.3：可选功能类型（normal / investment）；建成投资账户时幂等补「默认」子平台
    account_type = data.get("type", database.DEFAULT_ACCOUNT_TYPE)
    if not isinstance(account_type, str) or account_type not in database.ACCOUNT_TYPES:
        return jsonify(error="type 只能是 normal / investment"), 400

    # v0.16.31：币种缺省 CNY，显式传了必须是 161 种法定货币之一
    currency = exchange_service.DEFAULT_CURRENCY
    if "currency" in data and data.get("currency") not in (None, ""):
        code = exchange_service.normalize_code(data.get("currency"))
        if code is None or not exchange_service.is_supported(code):
            return jsonify(error="currency 必须是支持的三位 ISO 币种代码"), 400
        currency = code

    # v0.16.24 账户三类型：account_kind 优先，account_type 兼容；老 type 语义不变
    kind = _v024_account_kind(data, database.DEFAULT_ACCOUNT_KIND)
    if kind == "__invalid__":
        return jsonify(error="account_kind 只能是 " + " / ".join(database.ACCOUNT_KINDS)), 400
    try:
        extras, extra_error = _v024_account_extras(data, creating=True)
    except Exception as exc:  # noqa: BLE001
        return jsonify(error=str(exc)), 400
    if extra_error:
        return jsonify(error=extra_error), 400
    if kind == "credit" and extras.get("credit_limit", 0) <= 0:
        return jsonify(error="信贷账户必须填写大于 0 的信用额度"), 400
    if kind == "family" and extras.get("monthly_limit", 0) <= 0:
        extras["monthly_limit"] = database.FAMILY_DEFAULT_MONTHLY_LIMIT  # 默认 3000

    account, error = database.create_account(
        name.strip(), group_name, balance, account_type, kind=kind,
        currency=currency, **extras
    )
    if error is not None:
        status = 409 if "已存在" in error else 400
        return jsonify(error=error), status
    return jsonify(account), 201


@ledger_bp.route("/api/accounts/<name>", methods=["PUT"])
def update_account(name):
    """改账户：余额和/或大类，至少给一个。

    body: {"balance": 1234.5} 或 {"group_name": "储蓄账户"} 或两个都给
    允许负数：信用卡、花呗这类账户余额本来就可能是负的。
    """
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400

    kind_fields = ("account_kind", "account_type", "credit_limit", "monthly_limit",
                   "used_this_month", "bill_day", "repay_day", "giver")
    if (
        "balance" not in data
        and "group_name" not in data
        and "new_name" not in data
        and "type" not in data
        and "currency" not in data
        and not any(key in data for key in kind_fields)
    ):
        return jsonify(error="至少要传 new_name / balance / group_name / type / account_kind / currency 之一"), 400

    # v0.11.6：账户改名（改名后后续余额/大类修改都作用在新名字上）
    final_name = name
    if "new_name" in data:
        new_name = data.get("new_name")
        if not isinstance(new_name, str) or not new_name.strip():
            return jsonify(error="new_name 必须是非空字符串"), 400
        renamed, rename_error = database.rename_account(name, new_name.strip())
        if rename_error is not None:
            status = 409 if "已存在" in rename_error else 400
            return jsonify(error=rename_error), status
        final_name = renamed["name"]

    balance = None
    if "balance" in data:
        balance = data["balance"]
        if (isinstance(balance, bool) or not isinstance(balance, (int, float))
                or not math.isfinite(balance)):
            return jsonify(error="balance 必须是数字"), 400
        # 金额只保留到分，避免 12.345000000001 这种浮点尾巴进库
        balance = round(balance, 2)

    group_name = None
    if "group_name" in data:
        group_name = data["group_name"]
        if not isinstance(group_name, str) or group_name not in database.ACCOUNT_GROUPS:
            return jsonify(
                error="group_name 只能是 " + " / ".join(database.ACCOUNT_GROUPS)
            ), 400

    account_type = None
    if "type" in data:
        account_type = data["type"]
        if not isinstance(account_type, str) or account_type not in database.ACCOUNT_TYPES:
            return jsonify(error="type 只能是 normal / investment"), 400
        # 切到 investment 时数据库层会幂等补「默认」子平台；切回 normal 不删任何数据

    kind = _v024_account_kind(data, None)
    if kind == "__invalid__":
        return jsonify(error="account_kind 只能是 " + " / ".join(database.ACCOUNT_KINDS)), 400
    extras, extra_error = _v024_account_extras(data, creating=False)
    if extra_error:
        return jsonify(error=extra_error), 400
    # v0.16.31：不传 currency 时保留原值；显式传了必须是支持的 3 位 ISO 币种
    currency = None
    if "currency" in data and data.get("currency") not in (None, ""):
        code = exchange_service.normalize_code(data.get("currency"))
        if code is None or not exchange_service.is_supported(code):
            return jsonify(error="currency 必须是支持的三位 ISO 币种代码"), 400
        currency = code
    account, error = database.update_account(
        final_name, balance, group_name, account_type, kind=kind,
        currency=currency, **extras
    )
    if error is not None:
        return jsonify(error=error), 404 if "不存在" in error else 400
    return jsonify(account)


@ledger_bp.route("/api/accounts/<name>", methods=["DELETE"])
def remove_account(name):
    """删账户。还有账目挂在这个账户下就拒绝（409）。"""
    deleted, error = database.delete_account(name)
    if not deleted:
        return jsonify(error=error), 404 if "不存在" in error else 409
    return jsonify(deleted=name)


@ledger_bp.route("/api/accounts/<name>/adjust_balance", methods=["POST"])
def adjust_account_balance(name):
    """快捷改余额（v0.14.0-TST）：直接覆盖余额，并按差额生成一笔收入 / 支出流水。

    body: {"balance": 1234.5, "generate_record": true,
           "note": "账户余额修改", "category_id": 3, "date": "2026-11-05"}

    与 PUT /api/accounts/<name> 的区别：这里会把差额记成账单，让「改余额」在流水里
    留痕；PUT 仍是纯改字段、不产生流水（行内编辑表单继续用它）。
    """
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400

    # 兼容 balance / new_balance 两种键名，前端传哪个都不会 400
    new_balance = data.get("balance", data.get("new_balance"))
    if isinstance(new_balance, bool) or not isinstance(new_balance, (int, float)):
        return jsonify(error="balance 必须是数字"), 400
    if new_balance != new_balance or new_balance in (float("inf"), float("-inf")):
        return jsonify(error="balance 必须是有效数字"), 400

    generate_record = data.get("generate_record", True)
    if not isinstance(generate_record, bool):
        generate_record = bool(generate_record)

    note = data.get("note", "账户余额修改")
    if note is None:
        note = "账户余额修改"
    if not isinstance(note, str):
        return jsonify(error="note 必须是字符串"), 400

    category_id = data.get("category_id")
    if category_id in ("", None):
        category_id = None
    else:
        try:
            category_id = int(category_id)
        except (TypeError, ValueError):
            return jsonify(error="category_id 必须是整数"), 400

    record_date = data.get("date")
    if record_date in ("", None):
        record_date = None
    elif not isinstance(record_date, str) or not re.match(
        r"^\d{4}-\d{2}-\d{2}([ T]\d{2}:\d{2}(:\d{2})?)?$", record_date.strip()
    ):
        return jsonify(error="date 格式应为 YYYY-MM-DD"), 400

    result, error = database.adjust_account_balance(
        name,
        new_balance,
        generate_record=generate_record,
        note=note.strip()[:60],
        category_id=category_id,
        record_date=record_date,
    )
    if error is not None:
        return jsonify(error=error), 404 if "不存在" in error else 400

    # 回带最新账户（含 market_value / total），前端可直接替换 state.accounts 对应项，
    # 不用为了一个数字再拉一次 /api/accounts
    latest = next(
        (item for item in database.list_accounts() if item["name"] == name), None
    )
    payload = dict(result)
    payload["account_detail"] = latest
    # v0.14.1：平账会连带账户余额（statistics 的 balance_total），必须失效缓存
    cache_ext.invalidate_record_caches()
    return jsonify(payload)


@ledger_bp.route("/api/accounts/merge", methods=["POST"])
def merge_accounts():
    """把 AI 自动建出来的账户合并进用户已有的账户（v0.11.6）。

    body {"source": "微信零钱通", "target": "微信"}：余额相加、账目/借贷迁移后删掉 source。
    """
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400
    source = data.get("source")
    target = data.get("target")
    if not isinstance(source, str) or not source.strip():
        return jsonify(error="source 必须是非空字符串"), 400
    if not isinstance(target, str) or not target.strip():
        return jsonify(error="target 必须是非空字符串"), 400

    account, error_message = database.merge_account(source.strip(), target.strip())
    if error_message is not None:
        status = 404 if "不存在" in error_message else 400
        return jsonify(error=error_message), status
    return jsonify(merged=True, account=account)


@ledger_bp.route("/api/accounts/batch/delete", methods=["POST"])
def batch_delete_accounts():
    """批量删除账户（v0.11.6）：逐个删，仍挂账目的账户会被跳过并回报原因。"""
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify(error="请求体必须是 JSON 对象"), 400
    names = data.get("names")
    if not isinstance(names, list) or not names:
        return jsonify(error="names 必须是非空数组"), 400

    deleted = []
    failed = []
    for raw in names:
        if not isinstance(raw, str) or not raw.strip():
            continue
        name = raw.strip()
        ok, error_message = database.delete_account(name)
        if ok:
            deleted.append(name)
        else:
            failed.append({"name": name, "error": error_message})
    return jsonify(deleted=len(deleted), names=deleted, failed=failed)


