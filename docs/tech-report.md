# 智汇账 · 技术报告（过程与方法）

> **项目**：智汇账（AI 记账管家 / SmartLedger）　**报告版本**：v0.17 基线（2026-12-23 数据更新）
> **技术形态**：Flask 3.x + SQLite + 原生 JS/CSS（零构建、零 npm）的单体 Web 应用，PWA 可安装
> **证据口径**：本文所有数字均来自仓库内可复核材料——`docs/prompts/50-v0152-vision-accuracy.md`、`docs/prompts/49-v0152-text-accuracy.md`、`docs/prompts/23/24/15/16`、`docs/dev-log.md`、`docs/bugs-and-solutions/`，以及开发期的技术报告与设计快照（下称「早期归档快照」，属过程资料、未随公开仓库分发，相关结论以当前代码与 `dev-log.md` 为准）；代码事实核对 `ai_service.py` / `mascot_actions.py` / `app.py` / `cache_ext.py` / `database.py` / `README.md`。**没有原始数据支撑的数字不写。**
> **篇幅**：PDF 版见 `docs/tech-report.pdf`（A4，共 9 页，≤30 页上限）。

---

## 1 摘要与真实数据

智汇账要解决的核心问题不是「记一笔账」，而是**记一笔账的成本太高**：传统记账 App 要选类型、挑分类、定账户、填日期，一天记三笔就足以让人放弃。产品把输入成本压缩到「一句话 / 一张图 / 一段语音 ≈ 3 秒」，同时用会计级约束守住数据一致性——**用 AI 降低输入成本，用会计级约束守住严谨性**。

项目由单人 + AI 结对完成，代码规模从 v0.14 的约 4.6 万行增长到 v0.16 系列，仓库累计 **370+ 次提交、61 个 Tag**（2026-12-23 实测 374+，以 `git rev-list --count HEAD` 为准），沉淀 **57 份 Prompt 快照**（`docs/prompts/`）。真实可复核的关键数据：

| 指标 | 真实数值 | 来源 |
| --- | --- | --- |
| AI 图像识别（早期 4 张财付通截图小样本） | **4/10 → 10/10**；压缩链路 **15/15 PASS**（早期轮次，非最终口径） | `prompts/50` 文件头、`dev-log.md` v0.15 |
| 图像识别最终口径（31 张真实截图） | 字段级准确率 **94.5% → 97.3%**、类型判定 **100%**、500/502=**0**、分类闭集外/空值=**0**、28 位单号识别准确率 **72.2%**（读错回落三元组，不影响正确性） | `dev-log.md` v0.15.2；`prompts/50` 验收线：字段级 ≥90%、类型 ≥95% |
| 压缩前后一致率 | 验收要求 **≥95%**（金额/类型/时间/对方名/category 五项），压缩比 20–30%、长边 ≥1600 | `prompts/50` 任务 3、验收 3 |
| 文本识别基线 → 目标 | 51/66=77.3% → **≥90%**；账户/联系人召回 4/12=33.3% → ≥75%；502=3 → **0** | `prompts/49` 基线与验收 |
| 文本识别实测（v0.15.2） | 账户/联系人召回 **83.3% → 100%**；unknown 示例 confidence 95→20；无金额改 `need_confirm` 不 502。**注意：66-case 最终总通过率未归档，只有基线 51/66=77.3%；confidence≥90 高分占比 82.8% 未达 ≤60% 目标——置信度校准未完成** | `dev-log.md` v0.15.2；`prompts/49` 验收 |
| 真实浏览器回归（截图记账闭环） | E2E **31/31**；v0.15 图像链路 **15/15** | `dev-log.md` v0.11、v0.15 |
| 语音链路 | 真实讯飞 IAT 闭环 **11/11 PASS**（非 mock）；**无 CER/WER 字错率评测** | `dev-log.md` v0.16.19 |
| 后端回归 | 迁移 39/39、API 109/109、AI SSE 48/48、隔离 49/49、T05 67/67 | `dev-log.md` v0.13.3 |
| 工程优化收口（v0.16.31） | 核心 E2E **22/22**、全链路 **17/17**、selfcheck 0 FAIL | `dev-log.md` v0.16.31 / v0.16.34.3 |
| 自动化回归（当前） | `python -m pytest tests -q` → **169 passed**（22 个测试文件） | `tests/` |
| 账小幽 Agent 与快路径（v0.17–v0.18.4） | 39 个工具（按意图裁剪）、写操作直接收尾、确定性快路径（账小幽：切主题/开页面/加日程/简单收支查询/寒暄；AI 快记：简单句）**不调模型**：线上复测账小幽 11~40 ms、AI 快记整条接口含写库 38~49 ms；文本模型升级 GLM-4.7-Flash，模型路径 8~27 s → 2.4~5.1 s；讯飞语音 5.55 s 音频转写约 1.0 s | `dev-log.md` v0.18.3–v0.18.4；`tests/test_mascot_smart.py` |
| 前端性能优化（v0.18.0） | 渲染进程内存 **253→227 MB**、JS 堆 **15.6→9.3 MB**、DOM 节点 **7004→4636**、事件监听 **2353→911**、首屏 JS **3.6→2.6 MB**、空闲 GPU/CPU≈0 | `dev-log.md` v0.18.0 |
| 安全 | `.env` / `.jwt_secret` / `*.db` 经 `.gitignore` 排除，密钥仅在运行时由 `os.getenv` 读取 | `.gitignore`、`ai_service.py` 的 `is_configured()` / `_client()`、`git ls-files` 核验 |

> 口径声明：上述准确率是**特定样本集上的回归数据**（真实截图/66-case 文本集），不代表任意分布下的泛化保证；局限见第 7 章。
> 确认口径：旧 AI 快记 / 截图是**解析后自动写库**；只有账小幽草稿、`invest_buy` 投资指令、疑似重复账目才需要用户确认。下文「用户确认」均指这几类，不是全部 AI 记账。

---

## 2 意图控制策略（核心方法）

4.6 万行以上代码由单人 + AI 协作完成，决定产出质量的不是「AI 会不会写」，而是**人能否把意图压缩成可执行、可证伪的约束**。策略分五层，配一条贯穿始终的管线。

### 2.1 Prompt 分层：需求快照 + 硬约束清单

每条多模块指令固定四段结构（写进 `docs/prompts/README.md` 维护约定）：**需求背景 → 核心 Prompt → 方案简述 → 踩坑结论**。禁令写成可断言条件，例如：

- 「`WHERE user_id = ? AND deleted_at IS NULL`」而非「注意多用户隔离」；
- 「`CACHE_NAME` 升到 `ai-accounting-v0.15.2`」而非「把缓存清掉」；
- 「`git add` 只加 `ai_service.py` / `app.py`」而非「别乱提交」。

**意图先于参数**：v0.08.1 把单一 `parse_record` 拆成 `parse_intent`，先判 `record/debt/contact/invest_buy/unknown`，再按 action 只取自己那组字段（`prompts/16`），避免模型把别的分支字段吐进当前分支。

### 2.2 上下文裁剪：只喂必要信息

- `_accounts_block(accounts, contacts)` 注入库内真实账户/联系人（最多 40 个），`_previous_record_block()` 注入原账单完整 JSON，`_memory_block(memories)` 只拼**关键词命中的 Top 3** 纠错记忆（`prompts/24`、`bugs/04`）——既不把整张 `ai_memory` 表塞进 Prompt，又让 Few-Shot 与当前输入相关。
- 视觉侧把「原文直传 → 识别原图 → 服务端压缩落盘」的顺序钉死：先识别高清原图，再压缩存储，压缩比 20–30%、长边 ≥1600（`prompts/50`、`dev-log.md` v0.15），避免「先压缩导致文字糊」。
- 输出通道极简：「后台直接写文件，聊天框禁贴全量代码，只说明改了哪个文件/函数与测试方式」，把 token 从与代码量成正比压到与改动点数成正比（归档技术报告 §2.1）。

### 2.3 模型路由

- **文本/视觉双模型分工**：文本/意图默认 `glm-4.7-flash`（智谱新一代永久免费，降级 `glm-4-flash` → `glm-4.5-flash`），视觉 `glm-4.6v-flash`（降级 `glm-4v-flash`），OpenAI 兼容端点 `/api/paas/v4/`，换供应商只改 `BASE_URL` 与模型名（早期归档快照§1.3）。
- **双桶重试策略**（`ai_service.py` 的 `_client()` 按 `(timeout, retries)` 分桶）：记账桶 `timeout=20s, max_retries=2`（失败=用户丢一笔账，宁可多试）；mascot 聊天桶 `timeout=15s, max_retries=0`（有前端兜底话术，快速失败更重要），`OpenAI` 客户端按 `(timeout, retries)` 分桶缓存为模块级单例。
- **前后端降级路由**：SSE（记账路径是 `thinking → 识别金额 → 匹配分类 → 写入 → done` 的**阶段进度/固定文本分片**，不是 token 级流式；账小幽聊天是逐片 `yield` 的文本增量）失败自动回退普通 POST（`/api/records/ai`）；简单一句话在前端本地正则直接生成结构化账单走 `/api/records` 落库（模型服务挂掉也能记简单账）；吉祥物聊天失败回退 `mascotLegacyReply`；最终兜底是固定话术（`README.md` 容错表）。外部行情（东财）失败回落 Mock。
- **模型调用前本地校验防幻觉**：所有模型输出必须过 `_normalize_*` 本地校验——`action` 白名单、金额数值与正数、日期格式、类型枚举、转账必须有转入账户；**模型再准也不允许直接写库**，不合格抛 `AIServiceError` 走降级（`prompts/15`、`ai_service.py` 模块头约定、`README.md`）。
- **上下文/路由的防越权**：`login_required` 解 JWT → `set_current_user(uid)` 写 ContextVar，业务层 SQL 统一 `_uid()` 取用户，从架构上默认带 `WHERE user_id`（早期归档快照§3.1）。

### 2.4 管线图（mermaid）

```mermaid
flowchart TD
    A[用户输入<br/>话 / 图 / 音] --> B{本地极速拦截?}
    B -->|简单一句话≤40字| C[前端正则结构化<br/>直接 /api/records 落库]
    B -->|复杂 / 语音 / 截图| D[意图路由 parse_intent<br/>action 白名单]
    D --> E[上下文裁剪<br/>accounts ≤40 + 原账单 + 纠错记忆Top3]
    E --> F[模型路由<br/>glm-4.7-flash / glm-4.6v-flash<br/>候选降级 + 首选超时封顶]
    F --> G[本地校验 _normalize_*<br/>金额/日期/type/账户 + 分类闭集]
    G -->|不合格| H[AIServiceError<br/>降级: 话术 / POST回退 / 本地正则]
    G -->|合格| I[写库高层 API<br/>database.add_record<br/>余额联动 + 事务]
    I --> J[纠错反馈<br/>ai_memory / ai_correction_log]
    J -->|Top3 Few-Shot 回注| E
    I --> K[缓存失效<br/>清缓存 + 递增共享代际号]
    K --> L[输出<br/>SSE气泡 / Toast / 图表刷新]
```

### 2.5 全链路降级矩阵（诚实边界）

| 故障 | 行为（代码依据） | 局限 |
| --- | --- | --- |
| 未配 Key / 失效 | `is_configured()` 不发网络请求；聊天 503、记账 502，气泡固定话术 | 需正确配置并**重启进程** |
| 上游超时/断网 | SDK 层自动重试（记账 3×20s，聊天不重试），统一包装 `AIServiceUpstreamError`，路由映射 502，不回显原始异常 | 失败路径最坏约 60s，重试增加 token |
| SSE 不可用 | 自动回退 POST `/api/records/ai` | 多一次模型调用，仍依赖后端可达 |
| 模型挂掉 | 简单一句话本地正则落库 | 纯断网无法落库；复杂句式回 AI 链路 |
| 缓存/多 worker | 缺 Flask-Caching 时 `_NoCache` 退化恒等装饰器；写后递增代际号 | SimpleCache 进程内，多机需切 Redis |

---

## 3 创新点（3 条）

### 创新点一：多模态输入 + 意图路由（话 / 图 / 音 3 秒记一笔）

一句话、截图、语音三种入口统一汇聚到「意图先分类、字段后抽取」的路由层（`prompts/15/16/21`）：旧 AI 快记的简单句走服务端确定性快路径（`quick_record_intent`，不调模型），复杂句 / 截图走 `glm-4.7-flash` / `glm-4.6v-flash` 解析后**自动写库**，账小幽草稿、投资 `invest_buy`、疑似重复账目才弹确认卡；语音由浏览器重采样为 16kHz/16bit/mono WAV（v0.18.4 起降采样做抗混叠）→ 讯飞 IAT（20ms 帧间隔）→ 文字**只填输入框、用户确认才入账**（`dev-log.md` v0.16.18 / v0.18.4）。视觉侧先识别原图再压缩落盘，配合「原图 bytes `sha256` 精确判重 → 交易单号优先 → 三元组 `(amount, date_min, counterparty)` 兜底」三层去重；实测同一笔截图 dHash=4、不同账单 dHash=0，证明整图相似度不可用（`prompts/50`）。最终 31 张真实截图字段级 94.5%→97.3%、类型 100%、502=0；4/10→10/10 是早期 4 张小样本结果。

### 创新点二：纠错记忆驱动的少样本纠偏（按用户隔离的纠错记忆，越用越准）

`ai_memory` 表把人工纠错沉淀为「原话 → 纠正后分类」的少样本，解析前检索 Top 3 拼进 Prompt（`prompts/23`、`bugs/04`）；`ai_correction_log` 记录改前/改后供管理端审计（`prompts/24`）。**诚实说明：该记忆库已按用户隔离——`ai_memory` 含 `user_id` 字段（早期版本为全局共享，提交 `dd3b398` 起补齐列并按 user_id 隔离），`add_ai_memory()` / `list_ai_memories()` / `search_ai_memories()` 均按当前用户过滤（`WHERE user_id = ?`），Prompt 注入的 Top 3 记忆来自当前用户自己的纠错记录；但不同用户之间不互通经验，因此只能称「个人纠错记忆」，不能宣称跨用户共同学习或「千人千面」画像。** 配套工程兜底：账户/联系人 `difflib.SequenceMatcher` 相似度 ≥0.8 强制替换（别名表「威信→微信」、品牌写对保留子账户），置信度 <80 气泡变黄提示核对，多轮气泡覆盖走后端全量 UPDATE + 余额回滚（`prompts/24`）。文本召回实测 83.3%→100%，unknown 示例 confidence 95→20（`dev-log.md` v0.15.2）；但 confidence≥90 高分占比 82.8% 未达 ≤60% 目标，置信度校准**尚未完成**，不能声称「已校准」。

### 创新点三：会计级一致性约束 + 全链路降级

三条铁律：**余额是资金唯一真相**（`records` 只是流水，`_apply_effects` 负责支出减/收入加/转账双边移/手续费单扣）；**改余额必须留痕且不能复用记账接口**（`adjust_balance` 单事务 `UPDATE` 后裸插 `records`，否则余额改两次）；**软删除/还款/报销必须完整回滚且生成真实流水**（早期归档快照§3.2，`prompts/16`）。这一约束对 AI 路径同样生效——`ai_service.py` 不写库，写库回到 `database.py` 高层 API。外部依赖（模型、东财行情、缓存、SSE）全部可降级，功能永不因单一依赖失败而整体不可用（README 容错表、§2.5）。

---

## 4 准确率数据与验证

### 4.1 图像识别（`prompts/50` + `dev-log.md`）

| 轮次 | 样本 | 结果 |
| --- | --- | --- |
| v0.15 Agent D（早期小样本） | 4 张真实财付通截图 | 准确率 **4/10 → 10/10**；压缩链路 **15/15 PASS**；压缩比 21.2%。**早期结果，不与最终 31 张口径混用** |
| v0.15.2 Agent D（最终口径） | 31 张真实截图（微信/支付宝/银行短信/小票/无关图等） | 字段级 **94.5% → 97.3%**、类型判定 **100%**、500/502=**0**、分类闭集外 0 / 空值 0、28 位单号识别准确率 **72.2%**（读错回落三元组，不影响正确性） |
| 验收门限（`prompts/50`） | ≥20 张真实截图 | 字段级 ≥90%、类型 ≥95%、压缩前后一致率 ≥95%、500/502=0 |

专项修复：P04「借 200 还我」误判 income→502，靠 VISION_PROMPT 明确「还我钱=借出 debt/lend、我借你的=借入 debt/borrow」钉死；P07 便利店 category 空白补映射兜底确保非空（`prompts/50`）。

### 4.2 文本识别（`prompts/49` + `dev-log.md`）

- 基线 51/66=77.3%、账户/联系人 4/12=33.3%、confidence≥90 占 93.5%、502=3；
- 验收门限：总通过率 ≥90%、召回 ≥75%、confidence≥90 占比 ≤60% 且 ≥5 个 <70、502=0；
- 实测（v0.15.2）：账户/联系人召回 **83.3%→100%**、unknown 示例 confidence 95→20、无金额改 `need_confirm` 不再 502；意图分类 12/12、多轮补改 10/10、余额回滚 1/1 不回归。
- **诚实缺口**：66-case 的**最终总通过率未归档**——不能声称「文本准确率 90%+」；confidence≥90 高分占比 **82.8%**，未达到 ≤60% 的目标，置信度校准**未完成**。已归档的只有基线 51/66=77.3% 与上述单项指标。

### 4.2.1 语音识别（`dev-log.md` v0.16.17–19）

- 真实讯飞 IAT 全链路闭环 **11/11 PASS**（浏览器录音重采样 16kHz/16bit/mono WAV，后端识别文字只填输入框，用户确认才入账；非 mock）；
- **无 CER/WER 字错率评测数据**，不宣称任何语音识别准确率百分比。

### 4.3 自动化与浏览器回归（`dev-log.md`）

- 后端：迁移 39/39、API 109/109、AI SSE 48/48、隔离 49/49、T05 67/67；
- 真浏览器 CDP：v0.13.1 阶段 81/81（F1 头像 27/27、F2 配色 29/29、F3 弹窗 25/25）、截图记账 31/31、v0.16.34.3 核心 E2E 22/22、v0.16.34.6 全链路 17/17；
- 纪律：**先红后绿**（先跑出失败基线再修）、**断言关系而非字面量**（差值断言 `|netAfter-netBefore-88|<0.05`）、**隔离与自清**（唯一备注定位测试数据、`ZHZ_SQLITE_PATH` 隔离库、主库 md5 前后一致）。

### 4.4 工程性能与桌面封装回归（v0.16.58–62，`docs/prompts/57`）

| 项 | 优化前 → 优化后（实测） | 说明 |
| --- | --- | --- |
| 桌面端切页同步脚本耗时（1295 条账目、1440×900） | 30–82 ms → 9–18 ms | `scrollTop` 复位前移、去掉无条件 `offsetWidth` 读取、账单表格/卡片按断点互斥渲染并缓存签名 |
| 账单页 DOM 节点 | 23186 → 19875 | 只挂载当前端（桌面表格 / 手机卡片） |
| 账单页切页 API 请求 | 1 次（check-due）→ 0 次 | 切页检查节流 45 秒 |
| 图表页二次进入长任务 | 131 ms → 无 | `renderSignature()` 命中后只 `resizeChartsAll()`，不重建 ECharts |
| 设置页切页 LayoutCount | 212 → 26 | 消除隐藏态强制布局 |
| 手机端视觉回归 | 4 视口 × 4 记账类型 + 2 视口 × 浅/深搜索浮层全 PASS | 转账四段间距均匀（gap≈4px）；搜索浮层 `border-radius:0`、`blur(22px) saturate(160%)` 整屏生效 |
| 后端 | SQLite WAL + `synchronous=NORMAL` （每请求独立连接；测试期连接池已回退，未进入正式版）+ `idx_records_user_date`；`/api/records/meta` 批量 120 条/次替代逐条 3 请求；`/api/records?limit=N` 透传 SQL LIMIT；写后缓存失效白名单 | 169 项 pytest 全通过；`tools/reproduce.py` 4 步 0 FAIL |
| Windows 原生封装 | PyInstaller 单目录 exe + pywebview(WebView2) 加载同一套 `templates/static`；自动收集全部根模块（28 个 `.py`） | 界面与桌面网页一致；用户数据写 `%APPDATA%\ZhiHuiZhang`，包内不含 `.env`/`.jwt_secret` |

### 4.5 账小幽 Agent 与 AI 记账提速（v0.17–v0.18.5）

v0.17 把账小幽从「只会聊天」升级为「能操作应用」的 Agent，v0.18.3 针对「加日程要等 30 秒」做了系统提速，v0.18.4 继续把提速扩到 AI 快记、语音与截图三条链路，v0.18.5 收口两处边界：收入分类拆出「奖金津贴」、账小幽按金额排序默认只看支出。方法仍是**把能确定性完成的事交还给代码，只在必须理解自然语言时才调模型**：

| 手段 | 做法 | 实测 |
| --- | --- | --- |
| 确定性快路径（账小幽） | `mascot_actions.quick_command`（切主题/开页面）、`quick_schedule`（加日程：正则解析标题/日期/时间，只说月日没说年份时今年已过自动算明年）、`quick_query`（「上个月外卖花了多少」等时间段收支查询）、寒暄固定回复；不调模型、直接走 `execute()` 落库或查库 | 加日程 / 查账 / 寒暄 **11~40 ms**（线上复测 0~25 ms）；同一批指令走模型时 2.2~54 s |
| 确定性快路径（AI 快记） | `ai_service.quick_record_intent()`：金额带 块/元/¥ 或「花了/到账…」后的唯一数字 + 单一分类关键词（餐饮/交通/居住/医疗/教育/娱乐/购物/工资薪酬/其他收入）+ 账户名匹配 + 相对/绝对日期；借贷、转账、投资、报销、联系人、多金额、问句一律交回模型；命中后仍走同一套 `_normalize_intent` 校验 | 整条 `/api/records/ai` 含写库 **38~49 ms**（此前调模型 5~27 s）；未配置模型 Key 时简单句也可用 |
| 收入分类与查询边界（v0.18.5） | `quick_record_intent` 收入分类拆细：工资/薪水/薪资/月薪/薪酬 → 「工资薪酬」，奖金/绩效/提成/补贴/津贴 → 「奖金津贴」，其余仍「其他收入」；`query_records` 按金额排序且未传 `type` 时默认只查支出（显式传 `type=income/transfer` 按传入查），避免「支出最高三笔」混入转账 | 新增 4 条回归用例，全量 165 → **169 passed** |
| 按意图裁剪工具 | `select_tools()`：核心 4 个查询工具 + 命中业务组；全不命中才回退全量 39 个（全量约 15.2k 字符，日程类约 4.1k） | 单轮输入显著缩短 |
| 写操作直接收尾 | `_MASCOT_DIRECT_REPLY_TOOLS`：日程/账户/分类/联系人/借贷/预算/周期/主题/跳页成功且无草稿/确认卡时，工具 `message` 即最终回复，跳过第二轮模型 | 每轮少 1 次模型调用（省 10~30 s），日期/金额不被二次转述说错 |
| 快路径跳过事实块 | 命中快路径时 `facts=None`，不聚合近 6 月/分类前三/最近 5 笔 | 省 DB 聚合与 prompt 体积 |
| 免费模型升级与降级链 | 默认文本模型换成智谱新一代永久免费 `glm-4.7-flash`（实测同提示词 1.8~2.7 s；旧 `glm-4.5-flash` 慢时 8~19 s 且官方已列入下线计划），429/超时按 `glm-4-flash` → `glm-4.5-flash` 降级；视觉保持 `glm-4.6v-flash` → `glm-4v-flash`（429 时 0.1~0.4 s 内切换） | 模型路径：记账解析 8~27 s → **2.4~5.1 s**；账小幽记账 5.3 s → **4.0 s**；截图识别 6.7 s → **3.9 s**（含 4.6v 429 降级） |
| 模型调用策略 | `mascot_agent_chat`：timeout 30→22 s、max_tokens 900→700、temperature 0.6→0.4；记账解析/视觉解析/公告生成 `max_retries=0`；首选候选模型超时 10 s 封顶（`PRIMARY_MODEL_TIMEOUT_CAP`），超时立刻降级，避免「干等 20 s + 再降级」拖到 26 s+ | 慢尾缩短 |
| 口语金额归一 | `normalize_spoken_amounts()`：三十块五→30.5块、一百二十块→120块、1万2千块→12000块、30块5→30.5块（纯确定性，模型少算一步） | 文本/语音记账前置，单测覆盖 |
| 讯飞语音链路 | 已配置讯飞 IAT 三项凭证并实测可用；v0.18.4 帧间隔 40→20 ms、显式带 `ptt`（标点）/`nunum`（阿拉伯数字）/`eos`（3000 ms）；前端降采样由线性插值改为窗口平均（盒式低通，抑制混叠噪声） | 5.55 s 音频转写 1.54 s → **1.01 s**（线上 HTTP 1.02 s，本地 0.84 s）；转写结果「欢迎大家来体验达摩院推出的语音识别模型。」 |
| 截图识别预处理 | `_prepare_vision_image()`：最长边 >1600 或体积 >600KB 的原图先缩到最长边 1600 的 JPEG（q86）再送视觉模型；识别后仍由 `_compress_ai_image` 压展示图落盘 | 上传体积降 1/3~1/8，模型读图更快 |
| 日期锚点与年份推断 | 每轮注入【当前日期】+ 今年/明年；工具层 `_infer_future_schedule_date()` 兜底：只说「X月X日」且已过 → 顺延明年 | 12 月说「1月8日」稳定落到明年 1 月 8 日 |
| 安全边界 | 改/删/批量/转账/结清等破坏性工具只返回 `needs_confirm`，前端弹确认卡，点确认才执行；模型未调工具却声称「已完成」会被系统纠正并拦截 | 测试覆盖：口头完成检测、确认卡、写操作短路 |

回归：`tests/test_mascot_smart.py` 42 项（快路径解析/拒绝用例、年份边界、写操作短路只调 1 次模型、口语金额、视觉缩图、记账快路径命中/拒绝、首选模型超时封顶、晚间时段归一/借贷还款拒绝/奖金津贴分类）、`tests/test_mascot_actions.py` 18 项（含金额排序默认只看支出）、`tests/test_voice_asr.py` 3 项（含讯飞首帧参数与帧间隔），全量 `pytest` 169 passed。

---

## 5 架构约束（不可越过的红线）

### 5.1 四层架构

系统严格按「表现 → 入口 → 业务 → 数据」四层切分，跨层调用视为缺陷（早期归档快照§1.4）：

```mermaid
flowchart TD
    subgraph UI["表现层 · 浏览器 / PWA"]
        U1["templates/index.html · 五页面骨架"]
        U2["static/script.js · 状态/渲染/事件委托"]
        U3["static/charts-v013.js · 看板"]
    end
    subgraph EDGE["入口层 · Flask 路由与鉴权"]
        E1["@app.route · /api/..."]
        E2["login_required → set_current_user(uid)"]
    end
    subgraph BIZ["业务层"]
        B1["database.py · 账簿/统计/迁移"]
        B2["ai_service.py · 意图/结构化/视觉（不写库）"]
    end
    subgraph DATA["数据层"]
        D1[("records.db · SQLite 单文件")]
        D2["static/uploads · 图片凭证"]
    end
    UI -->|fetch + Bearer| EDGE
    EDGE -->|ContextVar user_id| BIZ
    BIZ --> DATA
    B2 -->|OpenAI 兼容协议| EXT["智谱 GLM"]
```

收益：鉴权单点化；AI 只是业务层插件（不直接写库）；前端零构建，AI 改完刷新即验证。

### 5.2 缓存代际号与单 worker 约束

- `cache_ext.py` 用进程内 `SimpleCache`，每次写操作 `invalidate_record_caches()` 清缓存并**原子递增共享代际号**（默认写到项目外暂存区，如 `temp/.cache_generation`），代际号进入 memoize key，让所有 worker 自动换 key（`cache_ext.py` 的 `_generation_file()` / `_bump_generation()`）。
- 生产固定 `gunicorn -w 1 --threads 4`：多 worker 时 SimpleCache 只清一个进程、SQLite 并发写易撞 `database is locked`；Dockerfile 固定 `--worker-class gthread --threads 4`。
- **多机/多容器部署必须先切 `RedisCache`**（`CACHE_TYPE=RedisCache`、`CACHE_REDIS_URL`），代际号文件无法跨主机共享——这是明确写在 README 与早期归档快照（公开版已移除）§1.5.1 的部署红线。
- Nginx 必须 `proxy_buffering off`（否则 SSE 打字机退化为整块），`proxy_read_timeout 300s`。

### 5.3 版本单一真相

`APP_VERSION_FALLBACK` 钉死版本号（当前 v0.17，`admin_guard.py` 顶部常量区），仅允许 `APP_VERSION` 环境变量覆盖；发版时 `APP_VERSION_FALLBACK` / SW `CACHE_NAME` / `ASSET_VERSION` / 全站 `?v=` 四处同步 bump，避免「写完看到旧数据」。

---

## 6 安全实践（无密钥入库）

1. **密钥不入库**：`.gitignore` 排除 `.env`、`.env.*`（保留 `.env.example`）、`.jwt_secret`、`*.db`、`temp/`、`static/uploads/`；`git ls-files` 核验无密钥类文件被跟踪，仓库另有脱敏提交 `bc875fb`（移除提示词里的 SSH 私钥本地路径）。
2. **运行时读取**：`ZHIPU_API_KEY` 等一律 `os.getenv` 读取（`ai_service.py` 的 `API_KEY_ENV` / `is_configured()` / `_client()`），不打印、不进日志；上游异常文案固定，绝不带入含 token 的 URL 或响应原文（ASR 部分见 `ai_service.py` 的 `_asr_http_json()`）。
3. **鉴权与隔离**：JWT HS256，未登录统一 401 `auth_required`；多用户按 `user_id` 物理隔离；邮箱验证码只存 `sha256(JWT_SECRET:code)`；`int(user_id or ADMIN_USER_ID)` 越权后门已修为只判 `None`（早期归档快照§3.1）。
4. **前端安全**：`debug=False`、去掉硬编码 JWT（`8365716` 安全加固提交）；全站禁 `alert()` 统一 Toast；本地校验失败不拼网络错误副文案。

---

## 7 局限与未来

**诚实边界**：

1. 并发上限：SQLite + 单机适合个人/家庭级（<10 QPS），多人协作需迁 PostgreSQL（SQL 已收敛在 `database.py` 一层，成本可控但未做）。
2. 准确率是**特定回归集**数据：图像最终口径为 31 张真实截图（以财付通/微信支付为主），字段级 97.3%、类型 100%、28 位单号识别仅 72.2%（读错回落三元组，不影响正确性）；早期 4 张小样本 4/10→10/10 不与最终口径混用。文本集 66 case 的**最终总通过率未归档**，只有基线 51/66=77.3%；confidence≥90 高分占比 82.8% 未达 ≤60% 目标，置信度校准未完成。泛化到新模板需持续扩样本。
3. 纠错记忆库**已按用户隔离**（`ai_memory` 带 `user_id`，查询按当前用户过滤），各用户的纠错记忆只服务于本人；跨用户经验共享未做。
4. 语音链路只有真实闭环 11/11 PASS，**无 CER/WER 字错率数据**；不声明识别准确率百分比。
5. 行情为 Mock + 东财免鉴权 API，持仓真实行情需付费源；PWA 真机差异（iOS/Android）自动化只覆盖 CSS 层。
6. AI 成本与延迟：文本默认 `glm-4.7-flash`（免费，实测 1.8~2.7 秒），高峰期或限流时降级到 `glm-4-flash`（约 5~8 秒），免费模型并发受限时仍可能排队；已用 SSE 阶段进度、思考计时、确定性快路径（账小幽：主题/跳页/加日程/简单收支查询/寒暄；AI 快记：简单句「午饭三十块五」「昨天打车花了30」）、首选模型 10 s 超时封顶与写操作短路缓解，但**复杂多步指令仍依赖模型**，非快路径指令不承诺秒回；失败重试有 token 成本。
7. 缓存多机需切 Redis（现为 SimpleCache + 代际号，仅同机有效）。

**未来规划**：补全文本 66-case 最终对照与置信度校准（目标高分占比 ≤60%）；把纠错记忆库按 `user_id` 隔离为真正的个性化记忆；语音识别补 CER/WER 评测；本地缓存命中记忆库跳过重复模型调用；投资标的换标确认卡；周期账单模板；报销进阶（部分进度/按人筛选/导出）；SQLite 一键备份恢复；截图上云与多端同步。

---

## 附：交付物索引

| 交付物 | 位置 |
| --- | --- |
| 评分/意图控制方法（本文） | `docs/tech-report.md` |
| Prompt ↔ 模块 ↔ commit 映射 | `docs/commit-prompt-map.md` |
| 三条核心迭代对话链 | `docs/conversation-cases.md` |
| 演示视频脚本（5–8 分钟） | `docs/video-script.md`（含拍摄前清单与诚实口径） |
| 版本更新公告（用户版） | `docs/更新公告-v0.17.md` |
| Prompt 快照（57 份 + 索引） | `docs/prompts/` |
| 开发日志 / 踩坑集 | `docs/dev-log.md`、`docs/bugs-and-solutions/` |
| 技术报告 PDF（≤30 页） | `docs/tech-report.pdf` |
| 历史技术报告快照 | 早期归档快照（过程资料，未随公开仓库分发） |

总结：这个项目真正的产出不是代码行数，而是一套**「人给约束与判据，AI 给实现与证据」**的协作方法——约束写成可断言条件，失败沉淀成可复盘的快照，代码会重构，方法会留下。
