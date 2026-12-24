# 智汇账 · 架构速览（5 分钟版）

> 一句话：这是一个 **Flask 单体 + 版本化补丁文件** 的演进式记账系统。浏览器把请求交给 `app.py`，业务规则集中在 `database.py` / `ai_service.py`，账本落在 SQLite，缓存与 AI 调用作为可降级边界存在。

## 1. 系统边界

- **系统内**：Flask 单体进程（`app.py`）、数据访问与事务层（`database.py`）、AI 适配层（`ai_service.py`）、进程内缓存（`cache_ext.py`）、静态资源与上传目录、SQLite 数据库。
- **系统外**：浏览器/PWA、外部模型与语音转写服务、健康检查探针。没有独立微服务、消息队列、后台任务队列或外部账号系统。
- **数据主权**：账本数据全部按 `user_id` 隔离；模型只返回结构化 JSON，不写库、不算余额；余额的唯一真相是 `accounts.balance`。

## 2. 模块地图

```mermaid
flowchart LR
  subgraph Browser["浏览器 / PWA"]
    UI["static/script.js<br/>页面状态、渲染、api() 封装"]
    AUTH["static/auth-v012.js<br/>fetch 包装：Bearer JWT / 401 守卫"]
    PAGE["Jinja 模板与静态资源"]
  end

  subgraph FlaskProc["Flask 单体进程 app.py"]
    GUARD["before_request<br/>访问密码 / JWT / contextvar uid"]
    ROUTES["路由与响应编排<br/>REST + SSE + 模板"]
    BP["业务蓝图<br/>insight / invoice / debts / fixed_deposits / icons / contacts<br/>phase2 / life / data_ops / invest / ledger / admin / notify"]
  end

  subgraph Biz["业务与适配层"]
    DB["database.py<br/>SQL / 事务 / 余额联动"]
    AI["ai_service.py<br/>Prompt / 意图路由 / 本地校验 / ASR"]
    CACHE["cache_ext.py<br/>memoize / 失效 / 代际号"]
    OTHER["按版本引入的小模块<br/>invest / exchange / security"]
  end

  subgraph Deps["运行时依赖"]
    SQLITE[("SQLite / SQLAlchemy 兼容层<br/>records, accounts, categories...")]
    FILE[("本地上传目录<br/>压缩截图 / 头像")]
    CACHESTORE[("SimpleCache + 共享代际号")]
    EXT[("外部模型 / 转写服务")]
  end

  UI --> AUTH --> ROUTES
  PAGE --> ROUTES
  ROUTES --> GUARD
  GUARD --> ROUTES
  ROUTES --> DB
  ROUTES --> AI
  ROUTES --> CACHE
  ROUTES --> BP
  BP --> MEDIA["ai_media.py<br/>图片解码 / 压缩 / 落盘"]
  ROUTES --> OTHER
  AI --> EXT
  AI --> DB
  DB --> SQLITE
  DB --> FILE
  CACHE --> CACHESTORE
  BP --> DB
  BP --> CACHE
```

**读图要点**：`app.py` 是组合根——路由、鉴权、参数校验、SSE 推流都在这里收口；`database.py` 承担所有 SQL、事务、余额联动与用户隔离；`ai_service.py` 只做“理解与抽字段”，不碰数据库；`cache_ext.py` 用显式 `uid` 做缓存 key，避免跨用户串号。

## 3. 请求数据流

```mermaid
sequenceDiagram
  autonumber
  participant U as 用户
  participant FE as 前端
  participant APP as app.py
  participant DB as database.py
  participant AI as ai_service.py
  participant CACHE as cache_ext.py
  participant ST as SQLite / 文件系统

  Note over U,ST: 1) 登录
  U->>FE: 邮箱 + 密码
  FE->>APP: POST /api/auth/login
  APP->>DB: 查用户 / 锁定状态，记录或清空失败次数
  DB-->>APP: 用户记录
  APP->>APP: 校验密码哈希，签发 7 天 JWT
  APP-->>FE: JWT + 公开用户信息
  FE->>FE: 保存会话，fetch 自动带 Bearer

  Note over U,ST: 2) 记一笔
  U->>FE: 填写金额 / 类型 / 分类 / 账户
  FE->>APP: POST /api/records
  APP->>APP: before_request 解析 JWT → set_current_user(uid)
  APP->>APP: _parse_record 校验金额 / 类型 / 分类 / 账户
  APP->>DB: add_record(...) 单事务
  DB->>ST: INSERT records + UPDATE accounts.balance
  DB-->>APP: 新记录 id
  APP->>CACHE: invalidate_record_caches()
  APP-->>FE: 201 JSON

  Note over U,ST: 3) AI 解析（自然语言 / SSE）
  FE->>APP: POST /api/records/ai/stream {text, source}
  APP->>DB: 读账户 / 联系人 / 纠错记忆
  APP->>AI: parse_intent(text, context)
  AI->>AI: 分层 Prompt + 模型 JSON + 本地归一化
  AI-->>APP: parsed(action, amount, ...)
  alt invest_buy
    APP-->>FE: need_confirm + 候选（未写库）
  else 其他可落库意图
    APP->>DB: _apply_ai_intent（补分类 / 联系人 / 写账或借贷）
    DB->>ST: records + accounts.balance 同事务
    APP->>CACHE: invalidate_record_caches()
    APP-->>FE: SSE done
  end

  Note over U,ST: 4) 统计与图表
  FE->>APP: GET /api/statistics, /api/records/recent_7_days
  APP->>DB: current_user_id()
  APP->>CACHE: statistics_data(uid), recent_7_days_data(uid)
  alt 缓存命中
    CACHE-->>APP: 600s 内结果
  else 缓存未命中
    CACHE->>DB: get_statistics(uid), recent_7_days(uid)
    DB-->>CACHE: 聚合结果
    CACHE-->>APP: 结果并写入缓存
  end
  APP-->>FE: JSON
  FE->>FE: 统计卡片 / 近 7 天趋势；图表页用已加载 records 本地聚合

  Note over U,ST: 5) 导入与导出
  FE->>APP: POST /api/import/parse（CSV / Excel）
  APP->>APP: pandas 解析、列映射、重复标记（不写库）
  APP-->>FE: 预览条目
  FE->>APP: POST /api/import/confirm（勾选条目）
  APP->>DB: ensure_category + add_record 循环 + import_history
  APP->>CACHE: invalidate_record_caches()
  APP-->>FE: imported / duplicated / failed
  FE->>APP: GET /api/export
  APP->>DB: list_records()
  APP-->>FE: CSV（带 BOM）
```

## 4. AI 调用时序

```mermaid
sequenceDiagram
  autonumber
  participant U as 用户
  participant FE as 前端
  participant APP as app.py 路由
  participant AI as ai_service.py
  participant M as 外部模型 / 转写服务
  participant DB as database.py
  participant FS as SQLite / 文件
  participant CACHE as cache_ext.py

  U->>FE: 语音 / 截图 / 自然语言
  alt 语音
    FE->>APP: POST /api/records/ai/asr 或 /api/asr/xunfei
    APP->>AI: transcribe_audio*（音频字节）
    AI->>M: 短语音 REST / WebSocket IAT
    M-->>AI: 文字
    AI-->>APP: text（失败时 200 fallback=web_speech）
    APP->>AI: parse_intent(text, context)
  else 截图
    FE->>APP: POST /api/records/ai/image（原图 Base64）
    APP->>APP: 指纹去重（哈希 / 交易单号 / 三元组）
    APP->>AI: parse_image(原图, mime, context)
    AI->>AI: Prompt 分层：VISION_PROMPT + 分类闭集 + 账户/联系人 + 记忆
    AI->>M: 视觉模型（JSON 约束）
    M-->>AI: JSON
    AI->>AI: 分类闭集收敛 + 字段归一化
    AI-->>APP: parsed
  else 自然语言
    FE->>APP: POST /api/records/ai/stream（text/source）
    APP->>AI: parse_intent(text, context)
    AI->>AI: Prompt 分层：系统规则 + 当前时间 + 真实账户/联系人 + 纠错记忆 + 原账单 + 用户输入
    AI->>M: 文本模型（JSON 约束）
    M-->>AI: JSON
    AI->>AI: 本地校验：action 白名单 / 金额 / 日期 / 分类 / 账户模糊匹配
    AI-->>APP: parsed
  end

  APP->>APP: 意图路由 action = record / debt / add_contact / invest_buy / unknown
  alt invest_buy
    APP-->>FE: need_confirm + 标的候选（不写库）
    FE->>APP: 确认后 POST /api/invest/holdings
    APP->>DB: 单事务建仓（写账 + 扣/加余额 + 持仓）
  else 可落库意图
    APP->>DB: _apply_ai_intent（补分类 / 联系人 / 账目）
    DB->>FS: records + accounts.balance 同事务
    opt 截图
      APP->>FS: 识别后压缩落盘并挂 image_path
    end
  end
  APP->>CACHE: invalidate_record_caches()
  APP-->>FE: SSE done / 201 JSON
```

**边界说明**：模型服务是“可失败的增强依赖”。密钥缺失、超时、坏 JSON 会被收口成 `AIServiceError`；语音失败返回 200 fallback，由前端切 Web Speech；截图压缩失败按原图落盘，绝不回滚已识别账目。

## 5. 数据一致性设计

| 关注点 | 设计 | 证据 |
| --- | --- | --- |
| 余额单一真相 | `accounts.balance` 是余额唯一来源；统计直接 `SUM(accounts.balance)`，不拿流水重算 | `database.py` `get_statistics` |
| 增删改联动 | `add_record` / `update_record` / `delete_record` 复用 `_balance_effects`：支出减、收入加、转账转出减“金额+手续费”且转入加金额；删除/编辑先把旧影响取反 | `database.py` `_balance_effects` / `_reverse_effects` / `add_record` / `update_record` / `delete_record` |
| 事务边界 | 账目写入、余额变更、同步元数据在同一个 `with conn:` 内；转账先校验账户存在与余额充足；业务失败抛 `RecordError`，整体回滚 | `database.py` `_transfer_problem` / `add_record` |
| 更新顺序 | 编辑账目严格“撤销旧账 → 校验新账 → 落新账”，避免把转出账户从 A 改成 B 时误判余额不足 | `database.py` `update_record` |
| 用户隔离 | `before_request` 把 JWT 解出的 `uid` 写入 `contextvars`；所有 SQL 带 `user_id` 过滤；缓存 key 也显式带 `uid` | `app.py` `_identity_guard`；`database.py` `_uid`；`cache_ext.py` `statistics_data` |
| 缓存失效 | 统计 / 近 7 天结果 `memoize(600)`；写成功后 `delete_memoized` 清本进程缓存，并原子递增共享“代际号”使其它 worker 旧 key 立刻作废；`after_request` 兜底所有 2xx 写请求 | `cache_ext.py` `invalidate_record_caches`；`app.py` `_invalidate_caches_after_write` |
| 部署约束 | 容器固定 `gunicorn -w 1 --threads 4`：SimpleCache 是进程内缓存，单 worker 保证失效对全进程生效；多机/多进程需切 `RedisCache` | `Dockerfile` CMD 与注释；`cache_ext.py` 部署约束 |
| 文件与库耦合 | 截图“原图识别、识别后压缩落盘”；写库失败删图，挂图失败撤账，避免“账记了图丢了” | `app.py` `create_record_by_ai_image` |
| 结构演进 | `init_db()` 用 `CREATE TABLE IF NOT EXISTS` / 补列与迁移标记，重复启动不破坏用户数据 | `database.py` `init_db` |

## 6. 架构风格：单体 + 版本化补丁文件

**这不是微服务，也不是一次彻底重写后的分层架构，而是“单体核心 + 版本化补丁”的演进式架构。**

- **单体核心**：`app.py` 是路由、鉴权、SSE、响应编排的组合根；`database.py` 是事实上的仓储层；`ai_service.py` 是外部模型适配器；`cache_ext.py` 是缓存切面。
- **版本化补丁**：功能以版本号增量叠加，例如 `static/auth-v012.js` 用 IIFE 包一层 `window.fetch` 注入 JWT；`insight_api` 以“一行 import + 一次蓝图注册”接入；AI Prompt、迁移、前端脚本都带 `v0.x` 标记与降级分支。
- **变更纪律**：优先新增文件/蓝图/补丁、保留旧入口与旧字段兼容、用环境变量与迁移标记开关能力，失败走 fallback，而不是原地改写主链路。

**为什么暂不大重构**

1. **回归风险高**：写路径有几十条（记账、AI、导入、批量、报销、借贷、调平等），逐条迁到新框架容易漏掉余额联动或缓存失效。
2. **业务规则长尾在 DB 层**：分类隔离、转账、报销、软删除、同步元数据都沉淀在 `database.py` 的 SQL 里，重写很难保证逐字节等价。
3. **稳定性优先**：`after_request` 统一兜底缓存失效、单 worker gthread 模型、补丁文件可回滚，这些“朴素但有效”的机制支撑了当前稳定性。
4. **拆服务会引入新问题**：一旦拆成多进程/多机，进程内缓存立刻变成分布式一致性问题，反而需要先做 Redis 与契约测试。

**未来模块化路径（渐进式，不一次性重写）**

| 阶段 | 动作 | 边界收益 |
| --- | --- | --- |
| 1 | 把 `app.py` 按域拆成薄控制器：auth / records / import-export / ai / stats / admin（**已推进**：v0.16.40–54 抽出 `ai_media.py`/`auth_guard.py`/`admin_guard.py`/`mail_helpers.py` 与 12 个业务蓝图——`invoice_api` 4、`debts_api` 7、`fixed_deposits_api` 4、`icons_api` 6、`contacts_api` 4、`phase2_api` 25、`life_api` 24、`data_ops_api` 16、`invest_api` 20、`ledger_api` 17、`admin_api` 35、`notify_api` 12；蓝图路由 184 条（总路由 244 条：app.py 60 + 蓝图 184）、13 个蓝图迁出（另有 `insight_api` 5 路由为早期蓝图），`app.py` 由 9820 行降到约 5830 行（含 v0.17–v0.18.4 新增的账小幽 Agent 入口、快路径接入与截图/记账路由）；行为逐行等价，鉴权仍由 `before_request` 单点处理，169 项回归护航） | 路由可读，组合根变薄 |
| 2 | 在 `database.py` 外提 `UnitOfWork` / Repository 接口，保留现有 SQL 兼容层 | 事务边界显式化，便于测试 |
| 3 | 把 Prompt、归一化、ASR/视觉适配拆成独立 AI 子域，补契约测试 | 模型输出与写库解耦 |
| 4 | 引入 Redis 缓存 + 共享代际号，再放开多 worker | 消除单进程部署约束 |
| 5 | 用 Strangler Fig 方式逐蓝图迁移，旧路由与新服务双跑对照 | 可灰度、可回滚、可验证 |

## 7. 证据索引（只读文件）

| 文件 | 关键位置 | 支撑结论 |
| --- | --- | --- |
| `app.py` | 顶部常量与蓝图注册；`_access_guard` / `_identity_guard`（`before_request`） | Flask 实例、缓存初始化、建表、蓝图注册、访问密码与 JWT 守卫 |
| `app.py` | `auth_login`、`_issue_token`；`create_record`、`_parse_record` | 登录签发 JWT；普通记账校验与写库 |
| `app.py` | `create_record_by_ai` / `create_record_by_ai_stream`；`create_record_by_ai_image` | AI 文字/SSE、截图识别落库链路 |
| `app.py` | `import_parse` / `import_confirm`；`_invalidate_caches_after_write`；`export_records` | 导入、统计缓存、写后失效兜底、CSV 导出 |
| `database.py` | `get_conn`、`_uid`、`_balance_effects`、`_apply_effects`、`_transfer_problem` | 连接层、用户上下文、余额影响与事务内应用 |
| `database.py` | `add_record` / `update_record` / `delete_record` / `soft_delete_record`；`get_statistics` / `recent_7_days` | 增改删账目与统计/趋势取数 |
| `ai_service.py` | `SYSTEM_PROMPT` / `VISION_PROMPT`；`_build_messages`、`_chat`；`parse_intent` / `parse_image`；`normalize_spoken_amounts`、`quick_record_intent`、`_prepare_vision_image`、`mascot_agent_chat`；`TEXT_MODELS`（glm-4.7-flash → glm-4-flash → glm-4.5-flash） | 文本/视觉 Prompt、意图路由、归一化与解析入口、口语金额归一、简单记账快路径、截图识别前缩图、免费模型降级链 |
| `mascot_actions.py` | 39 个工具（`TOOL_SPECS` / `execute` / `result_for_model`）、`select_tools`、`quick_command`、`quick_schedule`、`quick_query` | 账小幽操作应用的工具层与确定性快路径（不调模型） |
| `cache_ext.py` | `CACHE_TIMEOUT`、`_generation_file` / `_bump_generation`、`statistics_data` / `recent_7_days_data`、`invalidate_record_caches` | 进程内缓存、代际号、按 uid 缓存与失效 |
| `ai_media.py` | `_decode_ai_image` / `_compress_ai_image` / `_save_ai_image_to_disk` / `_remove_saved_image` | 截图、借贷凭证、图标共用同一套图片校验与落盘口径 |
| `invoice_api.py` | `_validate_invoice_payload` + 4 个视图 | 模块化第一步：发票 4 路由 + `math.isfinite` 金额校验 |
| `debts_api.py` | 7 个视图（借贷 CRUD / 结清 / 还款 / 报销） | 借贷与报销闭环蓝图，凭证截图走 `ai_media` |
| `fixed_deposits_api.py` | `_validate_fixed_deposit_payload` + 4 个视图 | 定存蓝图：本金/利率/存期上限 + inf/nan 拦截 |
| `icons_api.py` | 6 个视图（图标库 + 用户图标覆盖） | 图标素材库蓝图：管理员 `?all=1` 与 16×16 下限校验 |
| `contacts_api.py` | 4 个视图（联系人 CRUD） | 通讯录蓝图：重名 409、字段类型 400 |
| `auth_guard.py` | `login_required` | 登录态装饰器（app.py 与各蓝图共用），未登录统一 401 `auth_required` |
| `phase2_api.py` | `_p2_*` 校验小工具 + 25 个视图 + 2 个蓝图级 errorhandler | Phase 2 蓝图：标签/预算/分账/分期/退款/合并/首页卡片/攒钱目标；数据层未就绪 503、`RecordError` 400/404 |
| `life_api.py` | `_v024_*` / `_validate_*` + 24 个视图 | 生活账务蓝图：黄金/订阅/日程/多币种；inf/nan、日期、HH:MM、枚举校验 |
| `data_ops_api.py` | 16 个视图（导出/排序/BIZ-V0151/三端同步） | 数据进出蓝图：CSV BOM 导出、拖拽排序、月度结账/周期模板/报销进阶、同步协议 v1；导出已中和公式注入 |
| `admin_guard.py` | `detect_version` / `_require_rbac_admin` / `_verify_operator_password` 等 | 后台共享守卫与版本号真相（v0.17） |
| `invest_api.py` | 20 个视图（投资平台/持仓/定投/行情/K线/统计） | 投资蓝图：外部行情异常降级 Mock，非法 limit 400 |
| `ledger_api.py` | 17 个视图（回收站/分类/账户） | 台账蓝图：账户余额有限性校验，亲情账户额度口径由 database 层统一 |
| `admin_api.py` | 35 个视图（Tips/帮助反馈/RBAC/工单/快捷语录/兼容别名） | 后台蓝图：别名接口与规范接口同样要求操作者密码二次验证 |
| `notify_api.py` | 12 个视图（通知/滚动通知/配图上传） | 通知蓝图：危险标签清洗，上传辅助由 ai_media 提供 |
| `tests/` | `conftest.py` + 22 个测试文件（含 `test_refactor_blueprints.py`、`test_ai_closed_loop.py`、`test_life_phase2.py`、`test_data_ops.py`、`test_admin_notify.py`、`test_invest_ledger.py`、`test_security_fixes.py`、`test_archive.py`、`test_voice_asr.py`、`test_mascot_actions.py`、`test_mascot_smart.py`） | 169 项回归：蓝图契约、AI 闭环、鉴权边界、CSV/同步/周期业务、安全修复、借贷/报销归档、语音转写降级契约与讯飞首帧参数、账小幽工具/快路径/日期推断、AI 快记快路径、收入分类与转账过滤、模型降级与超时封顶 |
| `static/auth-v012.js` | `window.fetch` 包装与 401 守卫 | fetch 包装注入 Bearer JWT 与 401 守卫 |
| `static/script.js` | `api`、`renderCharts`、`exportCsv`、`runAiStream` | API 封装、图表渲染、CSV 导出、AI SSE 消费 |
| `Dockerfile` / `requirements.txt` | `CMD`（`gunicorn -w 1 --threads 4`）/ 依赖清单 | 单 worker gthread 约束与依赖清单 |
| `docs/archive/*.mermaid` | 序列图与类图 | 早期设计已确立“before_request 注入 uid → AI 解析 → 分类补建 → add_record”链路 |
