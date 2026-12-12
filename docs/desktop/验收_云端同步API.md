# 验收：云端同步 API（Agent 1 · 网页端 = 云端服务器角色）

- 依据：`docs/desktop/同步协议契约_v1.md`（**v1.2**，含 v1.1 补充 1–5、v1.2 补充 6）
- 实现范围：仅项目根 `app.py`、`database.py`；未碰 `templates/`、`static/`、`Release/Windows/`、`Release/Android/`
- 测试库：`Release/_QA/agent1_test.db`（从 `Release/_QA/base_snapshot.db` 复制）
- 隔离方式：进程 `import app` **之前**设置 `ZHZ_SQLITE_PATH` 指向上述副本
- 结果：端点/合并/墓碑 **39 PASS / 0 FAIL**，全量钩子覆盖 **36 PASS / 0 FAIL**，旧表幂等补列专项 1 项通过；主 `records.db` md5 前后均为 `211d49e67eaf25c9383b2d6d116e18a7`

---

## 1. 改动文件

| 文件 | 改动 |
|---|---|
| `database.py` | 新增同步旁路表建表/读写/合并/冲突模块（约 750 行）；`init_db()` 内追加幂等建表调用；约 40 个写函数入口埋 sync_meta 钩子（含级联/旁路路径与账户余额联动） |
| `app.py` | 启动时调用 `database.init_sync_db()`；新增 4 个 `/api/sync/*` 端点（约 66 行） |

未改动：任何业务表的 `CREATE TABLE` / `ALTER` / 索引 / 外键；任何版本号常量；任何密钥/邮箱/密码。

## 2. 契约对照实现

### 2.1 旁路表（契约 §2.1 + v1.1 补充 1）

`sync_meta` 字段 `entity_type / entity_key / local_id / device_id / rev / updated_at / op / payload`、主键 `(entity_type, entity_key)` 严格按契约；`idx_sync_meta_updated` 按契约建立。`sync_state` 字段 `user_id / last_pull_at / device_id` 严格按契约。

补充项（均为契约 v1.1 明确要求）：

- `sync_meta` 增加 `user_id TEXT NOT NULL DEFAULT ''` 列及 `idx_sync_meta_user(user_id, updated_at)` 索引；所有读写 SQL 均带 `user_id = ?` 过滤。
- **旧表幂等补列**：`_ensure_sync_schema()` 用 `PRAGMA table_info(sync_meta)` 检查，若已存在的旧表无 `user_id` 则 `ALTER TABLE sync_meta ADD COLUMN user_id TEXT NOT NULL DEFAULT ''`。专项测试：用只有 8 列的历史 `sync_meta` 表跑两次 `init_sync_db()`，补列成功且幂等。
- 归属校验：payload 携带 `user_id` 时与 JWT 用户比对；`app_settings` 无 user_id 列，按 `u{uid}_` 前缀解析归属（如 `u93_pref`）。不一致的变更整条拒绝并返回 `invalid`。
- 建表全部 `CREATE TABLE IF NOT EXISTS` / `CREATE INDEX IF NOT EXISTS`，`init_db()` 与 `init_sync_db()` 双入口幂等。

### 2.2 四个端点（契约 §3.1–3.4 + v1.1 补充 3/4）

| 端点 | 实现 | 说明 |
|---|---|---|
| `GET /api/sync/status` | `database.sync_status()` | 返回 `server_time / last_change_at / device_id / pending_count` |
| `POST /api/sync/pull` | `database.sync_pull()` | `updated_at > since`，升序，复合游标 `updated_at\|entity_type\|entity_key` 分页，支持 `entity_types` 过滤 |
| `POST /api/sync/push` | `database.sync_push()` | 增量合并；返回 `accepted / conflicts / id_map / invalid / server_time`；`id_map` 每项 `{entity_key, remote_local_id}` |
| `POST /api/sync/resolve` | `database.sync_resolve()` | `local / remote / merge`；`local\|merge` 写入 `max(双方 rev)+1`，`remote` 保留云端版本；**若选中 delete 墓碑保持 `op='delete'` 并提升 rev** |

冲突项固定 10 字段（v1.1 补充 5）：`entity_type, entity_key, local_rev, remote_rev, local_updated_at, remote_updated_at, local_device_id, remote_device_id, local_payload, remote_payload`。

鉴权：`/api/sync/*` 未加入 `AUTH_PUBLIC_PATHS`，由既有 `before_request`(`_identity_guard`) 统一拦截，未带合法 JWT 返回 401；端点再叠 `@login_required`，`user_id` 取 `g.current_user["id"]`。JWT `sub` 沿用既有 `str(int(user["id"]))` 字符串写法。云端本地写操作产生的 `entity_key = {cloud_device_id}:{user_id}:{local_id}`，以设备 ID 开头并加用户前缀防跨用户主键碰撞；设备 ID 来自 `ZHZ_CLOUD_DEVICE_ID` 环境变量，否则由 `.jwt_secret` 派生（无硬编码）。

**客户端对接要点**：`push` 请求行**不必带** `user_id`（云端从 JWT 自动取并强制隔离，携带不一致的 user_id 会被拒绝）；`pull` 返回的 changes 行**不含** `user_id`（按当前登录用户落库即可）；`id_map` 只对新增行返回，云端不落业务表故沿用客户端 `local_id` 作为映射结果。

### 2.3 合并、冲突与墓碑（契约 §4 + v1.2 补充 6）

| 场景 | 行为 | 实测 |
|---|---|---|
| 云端无该 entity_key | 直接插入（纯增加），不覆盖 | PASS |
| 重复推送（entity_key+rev+payload 相同） | 幂等去重，不改库、无冲突 | PASS |
| 本地 rev 更大（编辑/`op=delete` 墓碑） | 回写云端，返回 accepted；墓碑原样保留 op 与完整 payload | PASS |
| rev 相同且 payload 不同 | 记 conflict（10 字段），不覆盖 | PASS |
| 用户隔离 | 用户 B pull 看不到用户 A 的任何变更 | PASS |
| 删除墓碑 | 删前先写，payload 保留删除前完整行；重复 pull 无副作用 | PASS |

删除墓碑全部在**删除函数同一事务内、删前先写**：`_sync_write_meta(..., op='delete', payload=删除前完整业务行)`，供接收端物理删除 + 反向余额变动；按 entity_key+rev 去重，避免二次回滚余额。

## 3. 实测明细（39 项全通过）

1. 四个端点未带 JWT 全部 `401`（4 项）
2. `GET /api/sync/status` → 200，四字段齐全（2 项）
3. push 两条不同设备/不同 entity_key 新增 → `accepted` 2 条、`conflicts` 空、`id_map` 2 条（3 项）
4. 重复 push → 幂等，仍 2 条 accepted、无冲突、无重复落库（1 项）
5. pull since=0 → 200，返回 2 条变更（2 项）
6. 编辑（rev 1→2，payload 不同）→ 接受并回写；pull 可见新 payload（2 项）
7. 冲突（rev 相同、payload 不同）→ 1 条 conflict、`accepted` 空、固定 10 字段、云端原值未覆盖（3 项）
8. resolve `choice=local` → 200、`resolved` 含目标 key；pull 可见最终版本（2 项）
9. 用户隔离：uid 90 拉取为空（1 项）
10. 写钩子：`add_record` / `create_account` / `create_category` 成功并落 sync_meta；`set_app_setting` / `set_user_theme` 完成；pull 可见 `record / account / category / setting / theme` 五类 meta（8 项）
11. 墓碑：创建后 `delete_record` 物理删除成功，sync_meta 落 `op=delete` 且 payload 保留 `account / amount / type / to_account / fee / user_id`，重复 pull 幂等（4 项）
12. `u{uid}_` 前缀归属：本人 setting 接受、跨用户 setting 落入 `invalid`（1 项）
13. 表结构：同步表幂等建立；同步前后 `sqlite_master` 完全一致；除既有迁移补列外业务表结构与快照一致（3 项）
14. 主库 md5 前后一致（1 项）
15. 专项：旧版 8 列 `sync_meta` 经两次 `init_sync_db()` 幂等补 `user_id` 列并建 `sync_state`（1 项）
16. **全量钩子覆盖专项 36 项全通过**：逐类实体（contact / debt / invest_platform / holding / recurring / icon_setting）做增改删后 `sync_meta` 均出现对应 entity_type 的 meta 行；逐条旁路路径（adjust_account_balance / rename_account / set_records_category / set_category_disabled / merge_categories / set_record_image / set_record_fingerprint / set_record_reimbursement / reimburse_record / reorder_accounts）均验证 meta 落库（36 项，见 `<LOCAL_WORKDIR>/temp/agent1_hooks_test.py`）
17. **软删路径专项 14 项全通过**：`soft_delete_record` 在 UPDATE deleted_at 前写 delete 墓碑（rev1→2、payload 保留删除前完整业务行且 deleted_at 为空）；`restore_record` 写 upsert（rev→3）；`purge_record` 不再写墓碑（rev 不变，防对端二次回滚）；HTTP `DELETE /api/records/<id>` 实测产生 delete 墓碑。回归 39+36 项仍全通过。

## 4. 表结构零变更证据（对照实验）

`base_snapshot.db` 是较早快照，`init_db()` 的**既有迁移**会在启动时给 `records` 补 `image_hash` / `trade_no` 两列（运行日志可见）。为排除误判，做了对照实验：

- 用 `git show HEAD:database.py` 导出**改动前**版本，与**改动后**版本分别在相同快照副本上跑 `init_db()`
- 两边业务表 `sqlite_master` 对象数均为 **75**，逐条比对**完全一致**
- 改动后版本仅比改动前多出 6 个同步旁路对象：`sync_meta`、`sync_state`、`idx_sync_meta_updated`、`idx_sync_meta_user`、`sqlite_autoindex_sync_meta_1`、`sqlite_autoindex_sync_state_1`

结论：本次改动**未改变任何业务表结构**；同步前后（init_db 完成后 → 所有同步操作完成后）`sqlite_master` 逐字节一致。

## 5. 钩子覆盖清单（全量补全，用户私有数据写路径全覆盖）

**已覆盖（约 40 个入口，均统一走 `database._sync_write_meta()` / `_sync_bulk_upsert()`，user_id 隔离，删前先写）**

| 实体 | 函数 | op / 说明 |
|---|---|---|
| record | `add_record` / `update_record` | upsert，rev 自增；同时同步受影响账户余额 |
| record | `delete_record`（物理删） | delete（删前先写，完整 payload + 账户回滚同步） |
| record | `soft_delete_record`（UI 实际删除路径） | delete（UPDATE deleted_at 前写墓碑，完整 payload + 账户回滚同步） |
| record | `restore_record`（回收站恢复） | upsert（在墓碑 rev 基础上自增 + 账户恢复同步） |
| record | `set_records_category` | upsert（批量改分类，逐条） |
| record | `set_record_image` / `set_record_fingerprint` | upsert（图片路径 / 去重指纹） |
| record | `set_record_reimbursement` / `reimburse_record` | upsert（报销设置 / 报销入账，含新流水与账户） |
| account | `create_account` / `update_account` / `reorder_accounts` | upsert（含 sort_order 排序） |
| account | `adjust_account_balance` | upsert（余额调整 + 生成的流水） |
| account | `rename_account` | 旧键 delete 墓碑 + 新键 upsert + 关联账目/借贷/平台逐条同步 |
| account | `delete_account` | delete（删前先写，完整 payload） |
| category | `create_category` / `rename_category` | upsert |
| category | `set_category_disabled` / `merge_categories` | upsert（停用含子分类；合并迁移账目 + 停用源分类） |
| category | `delete_category` | delete（删前先写，完整 payload） |
| contact | `create_contact` / `update_contact` / `delete_contact` | upsert / delete（删前先写） |
| debt | `create_debt` / `update_debt` / `repay_debt` | upsert（含账户余额联动） |
| debt | `delete_debt` | delete（删前先写，完整 payload + 账户回滚同步） |
| holding | `buy_holding` / `update_holding_meta` | upsert（含账户余额联动） |
| holding | `liquidate_holding` | delete（删前先写，完整 payload + 退款账户同步） |
| invest_platform | `create_platform` / `rename_platform` / `delete_platform` | upsert / delete（删前先写） |
| recurring | `create_recurring_template` / `update_recurring_template` / `delete_recurring_template` | upsert / delete（删前先写） |
| icon_setting | `set_user_icon` / `clear_user_icon` / `delete_icon` | upsert / delete（复合键 user_id+kind+name） |
| setting | `set_app_setting` | upsert（`user_theme:*` 跳过，由 theme 单独同步；`u{uid}_` 私有键已支持） |
| theme | `set_user_theme` | upsert（单独 theme 实体） |

**已评估、无需钩子的函数（逐条理由）**

| 函数 / 类别 | 无需钩子的理由 |
|---|---|
| `purge_record` | 彻底清除只删回收站中已软删的行，`soft_delete_record` 时已写过 op=delete 墓碑；purge 只清本地物理行，再写墓碑会使对端重复应用删除并**二次回滚余额**（违反契约 v1.2 补充6）。实测确认 purge 后 rev 不变。 |
| `add_import_history` | 仅记录导入审计统计（source/total/imported/duplicated/filename），不属于契约 §2.2 同步实体；实际账单写入走 `add_record`（已埋 record + account meta）。 |
| `settle_debt` | 内部委托 `update_debt`（已埋 debt + account）与 `add_record`（已埋 record + account），利息账单也走 `add_record`；重复埋点会导致同一实体 rev 多次自增。 |
| `apply_holding_quotes` | 行情价格为服务端实时数据，各端独立拉取（契约 §5），不是用户私有记账数据，无需跨端同步。 |
| `liquidate_holding` 内的 `dca_plans` 状态变更 | 契约 §2.2 实体清单无 `dca_plan`；定投计划随持仓清仓墓碑体现，不单独埋点。 |
| `ensure_category` / `ensure_default_platform` / `ensure_account` 等内部 helper | 由已埋钩子的上层函数调用，其产生的实体变化由调用方钩子统一覆盖。 |
| `delete_notification` / `delete_ai_memory` / `delete_system_tip` / `delete_login_device` / `delete_quick_reply` / `delete_temp_notice` 等 | 契约 §2.2 明确不同步 notifications / ai_memory / 系统等服务端数据；`login_device` 为会话管理数据。 |
| `_seed_*` / `_migrate_*` / `init_db` 内部写库 | 系统初始化与迁移，非用户运行时操作；历史数据由客户端首次 baseline 全量导入（rev=1）。 |

说明：所有钩子失败只写日志、不回滚业务；批量/级联路径使用 `_sync_bulk_upsert()`，均按 user_id 过滤。

## 6. 遗留事项

1. 云端 `sync_state.device_id` 为单值字段（契约定义如此），多设备推送时保留最后一个设备 ID；若需"每设备一个游标"，需契约升级后新增旁路表。
2. `pull` 不在服务端自动推进 `last_pull_at`（避免分页时丢变更），水位由客户端按 `since` 自行管理；`status` 会返回该水位供参考。
3. 冲突本身未落库（契约无 conflicts 表），由客户端在弹窗中持有并在 `resolve` 时回传裁决结果。
4. 云端不把 sync_meta 应用回业务表（仅存储/转发），因此 `id_map.remote_local_id` 沿用客户端 local_id；若后续要求云端落库，需按契约 §3.3 补充 4 真正重分配本地 id。
5. 用户私有数据写路径已全覆盖；上表"已评估无需钩子"均给出理由。如契约后续新增实体类型（如 dca_plan），可在不碰业务表的前提下增量补埋。

## 6. 遗留事项

1. 云端 `sync_state.device_id` 为单值字段（契约定义如此），多设备推送时保留最后一个设备 ID；若需"每设备一个游标"，需契约升级后新增旁路表。
2. `pull` 不在服务端自动推进 `last_pull_at`（避免分页时丢变更），水位由客户端按 `since` 自行管理；`status` 会返回该水位供参考。
3. 冲突本身未落库（契约无 conflicts 表），由客户端在弹窗中持有并在 `resolve` 时回传裁决结果。
4. 云端不把 sync_meta 应用回业务表（仅存储/转发），因此 `id_map.remote_local_id` 沿用客户端 local_id；若后续要求云端落库，需按契约 §3.3 补充 4 真正重分配本地 id。
5. 未覆盖的 upsert 写函数见第 5 节；删除墓碑已覆盖全部主要删除入口。
