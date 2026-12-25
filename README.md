# 智汇账

**话 / 图 / 音，3 秒记一笔 → 纠错反馈越用越准 → 月底 AI 消费洞察**

智汇账是面向个人与家庭日常账务的多用户 AI 记账应用。它把记账的输入成本压到一句话、一张截图或一段语音，用可解释、可删除的纠错记忆让识别越用越准，再把一个月的真实账目整理成看得懂的消费洞察。

**在线体验**：<https://8.148.195.195>　·　**Windows 客户端下载**：<https://8.148.195.195/static/downloads.html>　·　**仓库版本**：`v0.17`（线上演示环境已同步 `v0.17`）　·　**演示视频（B站）**：<https://www.bilibili.com/video/BV1FnSMzvESx>（07:58，1080p 30fps，含 2:16.8 AI 协同过程复现；录制脚本见 [docs/video-script.md](docs/video-script.md)）

**提交材料对照**：[docs/提交材料对照.md](docs/提交材料对照.md)（官方 5 项提交物 → 仓库位置 → 核验方式；评分维度自评与证据索引）

## 线上实测（2026-12-23）

| 核验项 | 结果 |
| --- | --- |
| 线上版本 | 线上 `/api/version` 返回 `v0.17`，与本仓库一致（含 13 个蓝图、169 项回归、账小幽 Agent 39 工具与确定性快路径（加日程/简单收支查询/切主题/跳页/寒暄不调模型）、AI 快记简单句确定性快路径（不调模型）、收入分类拆「奖金津贴」与账小幽金额排序默认只看支出、文本模型升级 GLM-4.7-Flash、讯飞语音真实可用（20ms 帧间隔 + 抗混叠降采样）、写操作直接收尾、口语金额归一、截图识别前自动缩图、首页迷你图表与 ECharts 懒加载、借贷/报销归档、安全修复、首屏与切页性能优化、SQLite WAL 与批量 meta 聚合、桌面弹窗统一等比定尺、转账卡片账户图标、账户页内记账默认带入当前账户、空闲态 60fps 自触发循环根除、交互性能优化、图表页滚动联动导航、首屏重资源按需加载、Windows 单文件 exe / 便携包 / 安卓预览版） |
| 可用性与响应 | `https://8.148.195.195` HTTP 200，约 0.07 s |
| 真实账本 | 2045 条在账账单 · 6 位用户 · 数据完整性 `integrity=ok` |
| 桌面端 | Windows 原生应用 `ZhiHuiZhang.exe`（pywebview + 系统 WebView2 加载同一套 `templates/static`，界面与桌面网页一致；下载页主按钮提供单文件 `.exe`，另附绿色便携压缩包），构建说明见 `Release/Windows/docs/依赖说明.md` |
| 项目自查（本地） | `python tools/selfcheck.py`：9 项检查、0 FAIL（干净克隆输出 9 行，其中 `drivedisk` / `temp` 为 SKIP；本机含 `temp` 两条提示输出 10 行） |

> 以上为线上环境在 2026-12-23 的实测快照，不是演示 Mock。本机复现会新建独立的本地账本，不会读写线上数据。

## 主线：从「记一笔」到「看懂这个月」

### 01 话 / 图 / 音，3 秒记一笔

| 入口 | 用户怎么用 | 背后做了什么 |
| --- | --- | --- |
| **话** | 在 AI 快记里说一句「昨天打车 30」 | 简单句式由前端 `aiQuickCommand()` 本地正则直接生成账单并走 `/api/records` 落库，不调用模型；复杂句式走 SSE 流式解析 `/api/records/ai/stream`，逐段回传识别进度 |
| **图** | 上传支付截图或小票，可一次多张 | 先识别高清原图，再压缩保存凭证；`glm-4v-flash` 逐张串行识别，结果进入可确认气泡；10 分钟内相似账目先做防重检查 |
| **音** | 按住麦克风说一句，识别文字填入输入框，确认后入账 | 讯飞 IAT 优先，百度短语音可选；任一方未配置、依赖缺失或调用失败都会自动回退到浏览器 Web Speech，并在状态条说明当前模式 |

- **先给确定性的快路径**：能本地完成的简单句不绕大模型；复杂句、截图和语音才进入模型链路。
- **入账前保留确认权**：低置信度会黄牌提示核对；AI 只负责理解与抽字段，金额、日期、类型、账户还会在服务端再校验，写库统一回到 `database.py` 的高层 API。
- **「3 秒」是交互目标**：实际耗时取决于网络与模型响应；模型服务不可用时，简单句式仍可用本地正则快记。

### 02 纠错反馈，越用越准

记错不用重来。AI 气泡里可以直接说「改成微信零钱」「金额 50」，账单详情里也能打开 AI 纠错表单，改金额、分类、账户、备注和日期。

- **改得对账**：自然语言修改会继承未提及的原字段；跨账户修改先撤回旧账影响、再落新账，两个账户的余额一起校正。
- **留得下痕**：每次纠错都写入 `ai_correction_log`（改前/改后快照、来源、置信度）；分类被纠正时，额外把「原话 → 纠正结果」写入 `ai_memory`。
- **用得上一次的经验**：下一次解析前，按当前输入从记忆库挑最相关的 3 条作为 Few-Shot 注入 Prompt；记忆检索失败退回最近 3 条，仍失败就按无记忆解析，不阻塞记账。
- **看得见、管得住**：管理后台的「AI 大脑管理」可查看、补充、删除纠错记忆，并核对纠错审计中的改前/改后差异。

边界：「越用越准」指分类识别会参考可解释、可删除的共享纠错记忆，不是在线训练基础模型；金额、账户、日期等其他字段的修改只进入审计日志，不作为 Few-Shot。

### 03 月底 AI 消费洞察

数值先由确定性代码算清，AI 再把数字讲成人话。

- **图表页**：本月每日支出与月底预测、近 6 个月收支对比、资金流向桑基图、支出分类排行、消费人格标签。
- **月度结单**：收入、支出、净结余、分类 Top、同比变化、连续记账与消费人格，一页看完并可一键存成图片。
- **账小幽问答**：回答只基于当轮事实块（`_mascot_facts` 的只读聚合结果）；回复中的每个金额/百分比必须能在事实块中找到，收入/支出与月份归属还要通过硬校验；不通过先重试一次，仍不通过就用只引用事实原文的确定性兜底，不把编造的数字发给用户。

### 04 账小幽：一句话操作应用

账小幽不只是聊天，还能直接帮你操作应用（`mascot_actions.py`，39 个工具）：

- **能做什么**：记账、查账/汇总、设预算、加/改/删日程、新建账户/分类/联系人/借贷/周期账单、切主题、打开页面；改/删/批量/转账/结清等破坏性操作一律先弹确认卡，点确认才执行。
- **为什么快**：切主题/开页面/加日程/「上个月外卖花了多少」这类简单收支查询与寒暄走**确定性快路径**（正则解析 → 直接落库或查库），不调用模型，实测 11~40ms；**AI 快记的简单句**（如「午饭三十块五」「昨天打车花了30」「超市买东西花了128.5，用微信零钱」）也走服务端确定性快路径，实测整条接口含写库 40~50ms（此前调模型 5~27s），借贷/转账/投资/报销/多金额/问句等复杂句仍交模型；文本模型默认换成智谱新一代永久免费 **GLM-4.7-Flash**（实测 1.8~2.7s，旧 glm-4.5-flash 慢时 8~19s），限流/超时按 `glm-4-flash` → `glm-4.5-flash` 顺序降级，首选模型 10s 封顶、单模型不重试；其余指令按意图裁剪工具集（核心 4 个 + 命中业务组，而不是每次发 39 个），写操作成功后直接用工具结果收尾，不再等第二轮模型；等待时显示「正在思考 x.xs」计时，关掉聊天面板后台继续回答。
- **为什么准**：每轮注入【当前日期】与今年/明年；只说「X月X日」没说年份时，今年已过自动算明年（工具层 `_infer_future_schedule_date` 兜底）；口语金额（三十块五 / 一百二十块 / 1万2千块）在解析前确定性归一；模型没调工具却声称「已完成」会被系统纠正拦截。
- **边界**：只有快路径是 0 延迟；复杂多步指令仍依赖模型，免费模型高峰期可能等 10~30 秒。

## 闭环支撑

主线之外，这些模块负责让「记一笔」能长期坚持、让「月底洞察」有可信的数据底座：

| 支撑模块 | 在闭环中的角色 |
| --- | --- |
| 多账户与资产 | 账户分组、余额联动、转账与手续费；投资持仓、黄金、多币种与汇率、净资产与外币视图 |
| 预算与目标 | 月预算、今日建议消费、储蓄目标，把「月底才知道」变成「每天有数」 |
| 往来与报销 | 借入/借出、待报销/已报销进度；已结清借贷与已报销完账目可归档到「已归档」，默认列表保持干净，归档不删除记录、不动余额 |
| 日历与定期 | 月视图/年视图、农历与节气、定期账单提醒 |
| 分类与图标 | 两级分类、支出/收入隔离、停用与合并（只改分类，不动金额与余额）、可定制图标风格 |
| 导入导出 | CSV / Excel 导入导出，保留截图凭证与报销字段 |
| 多用户与后台 | JWT HS256（7 天）与 `user_id` 级隔离；通知发布、AI 记忆库、纠错审计、反馈工单 |
| 使用体验 | 桌面/手机响应式、深浅主题、多套主题色、液态玻璃、统一品牌分类图标、PWA 外壳缓存、`prefers-reduced-motion` 降级；手机端整屏搜索毛玻璃、转账页无空洞布局与手续费内联键盘；桌面端切页缓存与渲染优化（账单/图表/日历不再重复重建） |
| 桌面端 | Windows 原生单目录应用（pywebview + WebView2 加载同一套前端），本地 SQLite + 云端多设备同步，详见 `Release/Windows/docs/依赖说明.md` |

## 工程约束：让 AI 不碰坏账本

- **余额唯一真相**：任何账单增删改、转账、报销与平账都通过事务联动 `accounts.balance`；AI 不直接改余额。
- **模型只提案、不写库**：模型输出先经过本地 `_normalize_*` 校验（金额、日期、类型、账户、分类闭集），再走统一的写库 API。
- **隔离默认开启**：业务 SQL 显式按 `user_id` 过滤，缓存 key 含 uid；未登录 API 统一 401 `auth_required`。
- **交互一致**：错误以中文 Toast 和气泡呈现，不弹系统 `alert()`；支持键盘操作与减弱动效偏好。

## 技术栈

| 层 | 选型 |
| --- | --- |
| 后端 | Flask + SQLite（默认，单文件 `records.db`）+ PyJWT；提供 MySQL 兼容配置与 Docker Compose 样例 |
| AI | 智谱 GLM（免费模型）：`glm-4.7-flash`（文本/意图，降级 `glm-4-flash` → `glm-4.5-flash`）+ `glm-4.6v-flash`（视觉，降级 `glm-4v-flash`）；OpenAI 兼容 SDK；SSE 流式 |
| 语音 | 讯飞 IAT 实时转写（WebSocket v2，20ms 帧间隔，显式 `ptt/nunum/eos`；实测 5.55s 音频 ≈ 1.0s）；未配置/失败自动降级浏览器 Web Speech |
| 语音 | 讯飞实时语音转写 IAT（优先）/ 百度短语音 REST（可选）/ 浏览器 Web Speech（兜底） |
| 前端 | 原生 JS/CSS + Bootstrap 5 + ECharts；无 npm、无构建步骤 |
| 数据 | pandas / openpyxl（导入导出、统计） |
| PWA | `manifest.json` + `service-worker.js` |

## 目录结构

```text
app.py                  Flask 路由、鉴权与 SSE 推流（组合根）
auth_guard.py           登录态装饰器 login_required（app.py 与各蓝图共用）
database.py             SQL、事务、余额联动、用户隔离
ai_service.py           AI 文本/视觉/语音适配与本地校验（含口语金额归一、截图识别前缩图）
mascot_actions.py       账小幽工具层：39 个工具 + 确定性快路径（主题/跳页/加日程/简单收支查询）
ai_media.py             图片解码/压缩/落盘公共函数（截图、凭证、图标共用）
invoice_api.py          发票蓝图（4 路由 + 有限数值校验）
debts_api.py            借贷/还款/报销蓝图（7 路由）
fixed_deposits_api.py   定存蓝图（4 路由 + 上限校验）
icons_api.py            图标素材库蓝图（6 路由）
contacts_api.py         通讯录蓝图（4 路由）
phase2_api.py           标签/预算/分账/分期/退款/合并/首页卡片/攒钱目标蓝图（25 路由）
life_api.py             黄金/订阅/日程/多币种蓝图（24 路由）
data_ops_api.py         导出/拖拽排序/月度结账/周期模板/报销进阶/三端同步蓝图（16 路由）
insight_api.py          5 个只读财务洞察聚合接口
cache_ext.py            进程内缓存、写后失效、共享代际号
exchange_service.py     汇率；gold_service.py 金价；invest_eastmoney.py 行情
templates/index.html    主应用；templates/admin.html 管理后台
static/script.js        前端主逻辑
static/charts-v013.js   图表看板
static/voice-v017.js    语音输入与降级状态条
static/auth-v012.js     JWT 注入与 401 登录守卫
static/service-worker.js PWA 缓存
tests/                  pytest 回归（169 项，临时空库隔离运行，不碰 records.db）
tools/quickstart.py     一键本地启动 + 自测（装依赖 / 生成 .env / 演示数据 / 自测 / 启动服务）
tools/seed_demo.py      本地演示数据种子（演示账号 + 约 140 条示例账目，幂等）
tools/selfcheck.py      项目自查（9 项检查：git/版本/隔离/产物/文档等）
tools/reproduce.py      一键本地自测：自动发现 *.py 与 static/*.js + 自查 + 回归（只读/隔离）
start.bat / start.sh    根目录入口脚本（等价于 python tools/quickstart.py --demo）
docs/                   公开文档见 docs/README.md
```

## 10 分钟轻松复现

> 目标：不配任何密钥、不装数据库、不用 npm —— 从「打开仓库」到「亲手记一笔 + 跑通全部自测」不超过 10 分钟。

### 路线 A：直接看线上（0 分钟）

打开 <https://8.148.195.195> 注册即可体验（线上环境与本仓库均为 `v0.17`）。

### 路线 B：本地一条命令（约 30–60 秒；全新环境首次装依赖另加约 30–60 秒）

前置只有一项：Python 3.10+。在项目根目录执行：

```bash
python tools/quickstart.py --demo
```

这一条命令会依次完成：校验 Python 版本 → 缺依赖时自动执行 `pip install -r requirements.txt` → 没有 `.env` 时从 `.env.example` 复制（所有项都可留空）→ 往本地账本写入演示账号与约 140 条示例账目 → 运行 `tools/reproduce.py` 本地自测（预期 `总计: 4 步, FAIL 0, SKIP 0`；出现 FAIL 会中止启动并打印修复命令）→ 启动 <http://127.0.0.1:5000>，横幅打印访问地址、演示账号与停止方式（Ctrl+C）。Windows 也可直接双击根目录 `start.bat`；macOS / Linux 可执行 `./start.sh`。

- **演示账号**：`demo@zhizhang.local` / `Demo@2026!`（只写本地 `records.db`；幂等，重复执行会跳过写入）
- 不想写演示数据：`python tools/quickstart.py`，打开首页自行注册；加 `--check` 可先自测再启动
- 只做准备与自测不启动：`python tools/quickstart.py --demo --no-start`（末尾输出 `准备与自测完成（--no-start 未启动服务）。`）
- 自测未通过但想先看界面：`python tools/quickstart.py --demo --no-check`
- 想用独立账本：先设环境变量 `ZHZ_SQLITE_PATH` 指向临时文件，再执行同一条命令

### 路线 C：手动方式（想自己控制 venv / .env）

```bash
python -m venv venv
# Windows: .\venv\Scripts\activate    macOS / Linux: source venv/bin/activate
pip install -r requirements.txt
copy .env.example .env      # macOS / Linux: cp .env.example .env
python app.py
```

`.env.example` 已列出全部可选项（全部不填也能启动）：

```env
# AI 文本 / 截图记账与账小幽聊天（可选）
ZHIPU_API_KEY=

# 邮箱验证码（可选）
MAIL_SERVER=smtp.qq.com
MAIL_PORT=465
MAIL_USER=
MAIL_PASSWORD=

# 后台管理员初始账号（可选，生产部署请修改默认值）
ADMIN_EMAIL=admin@example.com
ADMIN_INITIAL_PASSWORD=

# 语音识别（可选）
BAIDU_ASR_APPID=
BAIDU_ASR_API_KEY=
BAIDU_ASR_SECRET_KEY=
XUNFEI_APP_ID=your_app_id
XUNFEI_API_KEY=your_api_key
XUNFEI_API_SECRET=your_api_secret
```

- **AI 文本/截图记账与聊天**：填入 `ZHIPU_API_KEY`（智谱开放平台 API Key）；不配置时复杂 AI 解析、截图识别与账小幽聊天不可用，但手动记账、AI 快记的简单句（「午饭三十块五」「昨天打车花了30」走服务端确定性快路径）和其他功能不受影响。
- **邮箱验证码**：填写 `MAIL_USER` / `MAIL_PASSWORD`（QQ 邮箱授权码）后启用；不配置时验证码走控制台打印，便于本地自测。
- **管理员初始账号**：`ADMIN_EMAIL` / `ADMIN_INITIAL_PASSWORD` 在首次建库时写入；不填时默认 `admin@example.com` / `Admin@2026!`，仅建议本地体验，公网部署请务必修改。
- **JWT 密钥**：`JWT_SECRET` 不填时首次启动自动生成随机值并写入 `.jwt_secret`（已 gitignore）。
- **讯飞**：三项必须同时非空，并确保 `requirements.txt` 里的 `websocket-client` 可用；否则 `/api/asr/xunfei` 返回 `fallback=web_speech`，前端自动切到浏览器识别。
- **百度**：三项必须同时填写；任一项留空自动降级到浏览器 Web Speech API。
- **都不配也能启动**：模板里的 `your_*` 是占位符，不是真实凭证；未配置、占位未替换或调用失败都会回退到浏览器识别，不影响其他功能。Web Speech 需要 Chrome/Edge 等支持该 API 的浏览器与网络，中文精度和稳定性不如讯飞。
- 修改 `.env` 后需重启 Flask 进程才会生效；真实密钥不要提交到 Git。

打开 <http://127.0.0.1:5000> 即可体验：首次启动自动建库 `records.db` 并写入默认分类；本机账本与线上环境相互独立。想直接看有数据的界面，可先执行 `python tools/seed_demo.py`（写入与路线 B 相同的演示账号）。

### 10 分钟体验时间表

| 时间 | 做什么 | 命令 / 入口 | 预期看到 |
| --- | --- | --- | --- |
| 0:00–1:00 | 读本页「主线」三节 | 本页 | 产品要解决什么问题、闭环怎么转 |
| 1:00–2:00 | 一条命令启动（自动自测） | `python tools/quickstart.py --demo` | 准备 → 自测 `总计: 4 步, FAIL 0, SKIP 0` → 终端打印访问地址、演示账号与停止方式 |
| 2:00–4:00 | 体验主线：AI 快记说一句、手动记一笔、看图表与月度结单 | <http://127.0.0.1:5000>（演示账号登录） | 首页余额与图表有数据；不配 Key 也能用简单句本地快记 |
| 4:00–5:00 | 看纠错记忆与洞察 | 账单详情 → AI 纠错；图表页 / 月度结单 | 纠错记忆条目、趋势预测与分类占比 |
| 5:00–7:00 | 独立复核一键自测 | `python tools/reproduce.py` | `总计: 4 步, FAIL 0, SKIP 0`，169 项回归通过（约 30–60 秒） |
| 7:00–8:00 | 核对材料 | [docs/提交材料对照.md](docs/提交材料对照.md) | 官方 5 项提交物与证据索引 |
| 8:00–10:00 | 深挖过程 | [docs/architecture.md](docs/architecture.md)、[docs/tech-report.pdf](docs/tech-report.pdf)、[docs/commit-prompt-map.md](docs/commit-prompt-map.md) | 架构、方法、提交 ↔ Prompt 映射 |

### 常见问题（复现排障）

| 现象 | 原因 / 处理 |
| --- | --- |
| 提示端口 5000 被占用 | 换端口：把 `app.py` 末尾改为 `app.run(debug=False, port=5001)`，或先结束占用 5000 的进程 |
| `pip install` 很慢或超时 | 换国内镜像：`python -m pip install -r requirements.txt -i https://pypi.tuna.tsinghua.edu.cn/simple` |
| `quickstart` 提示本地自测未通过并中止 | 看上方 `[FAIL]` 行定位（常见为缺少 pytest 或代码语法错误）；修复后重跑 `python tools/quickstart.py --demo`，只想先体验界面可加 `--no-check` |
| 未安装 pytest | `python -m pip install -r requirements.txt`（已含 `pytest>=8`）或 `python -m pip install pytest`；未安装 Node.js 时前端语法检查自动 SKIP，不影响通过 |
| 没有配置 `ZHIPU_API_KEY` | 正常：手动记账、AI 快记简单句确定性快路径、图表/预算/借贷/导入导出等全部可用；只有复杂 AI 解析、截图识别与账小幽聊天需要 Key |
| 没装 Node.js / Docker | 不影响：Node 只用于可选的前端语法检查，Docker 只用于容器化部署样例 |
| 想重置本地账本 | 停止服务后删除项目根目录 `records.db`（可选同时删 `.jwt_secret`），再次启动会自动重建空库 |
| 想确认不会写线上数据 | 本仓库脚本只读写本机 SQLite；`tests/` 用临时空库，`seed_demo.py` 只写 `ZHZ_SQLITE_PATH` 或本机 `records.db` |

## 系统容错与降级机制

> 只列代码中真实存在的机制（核对文件：`ai_service.py` / `app.py` / `cache_ext.py` / `static/script.js` / `static/voice-v017.js` / `static/auth-v012.js`）。项目没有独立 Mock 服务；下面的「保底」指本地正则快记、固定话术、浏览器语音识别与不缓存降级。外部行情不可用时，投资模块会回落到内置的本地证券字典（`invest_mock.py`）。

| 故障场景 | 系统行为（代码依据） | 用户感知 | 局限 |
| --- | --- | --- | --- |
| 未配置 `ZHIPU_API_KEY` / 密钥失效 | `ai_service.is_configured()` 不发网络请求；`_client()` 无 key 抛 `AIServiceError`；`/api/mascot/chat` 未配置回 503，`/api/mascot/stream` 发 `err(not_configured)`；`/api/records/ai` 简单句走确定性快路径（不需要 Key），复杂句捕获后回 502 | 流式聊天提示「模型还没配好，我先帮不上；想记账可以用「AI 快记」」；旧聊天接口 503 回固定兜底话术；AI 记账失败走错误气泡 | 改 `.env` 后需重启进程；AI 不可用时仍可手动记账，AI 快记的简单句（「午饭三十块五」「昨天打车花了30」）仍可走服务端确定性快路径 |
| 大模型超时 / 网络断开 / 网关异常 | 依赖 OpenAI SDK 重试：记账/视觉解析 `timeout=20s/45s, max_retries=0`（失败立刻换候选模型）；聊天非流式 15s、流式首包 20s/整条 60s，`max_retries=0`；无应用层手写退避循环。聊天上游异常统一转成 `AIServiceUpstreamError` 固定话术 | 聊天显示「我现在有点走神，稍后再试试？」；AI 记账失败显示错误气泡，可重新提交 | 记账解析最坏约 2 个候选模型各 20s（视觉 45s）；失败换模型会重复消耗 token；流式聊天最长可等 60s |
| AI 记账 SSE 流不可用（网络断、反代不 flush、5xx） | `runAiStream()` 校验响应状态、body 与 `text/event-stream`；抛错或流结束没有终态事件时调用 `fallbackAiRequest()`，改 POST `/api/records/ai`；重复确认与投资待确认不触发回退，仍走同一确认卡 | 气泡先显示「流式接口不可用，改用普通解析…」，再显示解析结果；彻底失败时气泡报错并恢复输入 | 回退会多一次模型调用；仍依赖后端可达 |
| 简单一句话记账、模型服务不可用 | `aiQuickCommand()` 本地正则直接生成结构化账单（≤40 字，排除借/还/报销/转账/联系人/查询/修改等复杂句式）；`runFastRecord()` 走 `/api/records` 落库，不调用大模型 | 「极速识别中…」→「记账成功」气泡；模型服务不可用时也能记简单账 | 纯断网无法落库（仍需后端 API）；复杂句式走 AI 链路 |
| 语音识别增强未配置 / 调用失败 | 讯飞三项或 `websocket-client` 缺失时，`/api/asr/xunfei` 返回 `200 {"ok":false,"fallback":"web_speech"}`；百度三项不全或调用失败时，`/api/records/ai/asr` 同样回退；`voice-v017.js` 收到回退后切 Web Speech 并提示状态 | 仍可语音输入，状态条显示「已切换到浏览器识别」或具体失败原因 | 浏览器识别依赖 Chrome/Edge 等支持 Web Speech 的环境与网络，精度/稳定性不如讯飞；不支持时只能手动输入 |
| 账小幽流式聊天失败 / 未配置 / 忙 | 未收到任何内容且属于无流、网络异常或 5xx 时，`mascotLegacyReply()` 回退 `/api/mascot/parse-record` + `/api/mascot/chat`；401/429 不回退，直接映射为登录过期/稍后再聊；未配置在流式发 `not_configured`，旧接口 503 走固定话术 | 同一条气泡继续出回复；429 分别提示「我这边正忙…」或「说得有点快…」；未配置显示「模型还没配好…」或固定兜底话术 | 没有本地 Mock 回复；最终兜底是固定话术 `MASCOT_CHAT_FALLBACK`；回退可能多一次请求 |
| Flask-Caching 依赖缺失 / 多 worker 误部署 | 缺依赖时 `_NoCache` 让 `memoize` 退化为恒等装饰器、`delete_memoized` 空操作；写后 `invalidate_record_caches()` 清缓存并递增共享代际号；Dockerfile 固定 `gunicorn -w 1 --threads 4` | 功能照常，只是看板少一层加速；同机多 worker 靠代际号换 key，避免读到旧缓存 | SimpleCache 是进程内缓存；多机部署需切 `CACHE_TYPE=RedisCache` 并配置 `CACHE_REDIS_URL` |
| 报错与提示的统一呈现 | `toast(message, type, options)` 单实例；AI 走 `createBubble` / `bubbleStatus` / `bubbleFinish` 气泡；`auth-v012.js` 包装 `window.fetch` 自动注入 Bearer JWT，401 `auth_required` 时清理会话并弹登录遮罩 | 错误以中文 Toast + 气泡呈现，不用系统弹窗打断操作；登录过期统一回到登录遮罩 | Toast 单实例会覆盖上一条提示；气泡错误文案以固定话术为主，不提供诊断细节 |

## 自测

以下命令都在项目根目录执行，不依赖项目外的测试脚本：

```bash
# 0) 一条命令跑完全部自测（自动发现根目录 *.py、tools/*.py 与 static/*.js；约 25–30 秒；只读 / 隔离执行）
python tools/reproduce.py

# 1) Python 语法检查（与 reproduce.py 口径一致：自动发现根目录 *.py + tools/*.py）
python -c "import glob, py_compile; [py_compile.compile(p, doraise=True) for p in sorted(glob.glob('*.py') + glob.glob('tools/*.py'))]; print('py_compile OK')"

# 2) 前端语法检查（可选，需要 Node.js；reproduce.py 自动全量检查 static/*.js，未装 Node 时 SKIP）
node --check static/script.js

# 3) 项目自查：9 项检查，0 FAIL（干净克隆输出 9 行，drivedisk/temp 为 SKIP；本机含 temp 两条提示输出 10 行）；出现 FAIL 时退出码为 1（reproduce.py 已包含此步）
python tools/selfcheck.py

# 4) 仓库内核心 API 回归（169 项；自动使用临时空库，不碰本机 records.db）
pip install -r requirements.txt   # 已安装可跳过；含 pytest>=8
python -m pytest tests -q

# 5) 本地账本完整性（只读）
python -c "import sqlite3; c=sqlite3.connect('file:records.db?mode=ro', uri=True); print(c.execute('PRAGMA integrity_check').fetchone()[0]); c.close()"

# 6) 启动后的健康检查（可选）
curl -s http://127.0.0.1:5000/health
curl -s http://127.0.0.1:5000/api/version
```

> 复现计时（Windows / Python 3.12 / 隔离目录，2026-12-20 实测）：复制源码 1.2 s + 建 venv 4.5 s + 装依赖 49.3 s + 首次启动到 `/health` 200 为 1.4 s + 五项接口校验 0.4 s ≈ **56.8 s**。其中依赖下载是大头；AI Key 与语音 Key 均为可选项，不配置也能跑通主流程。

> 当前实测结果：`python tools/reproduce.py` 输出形如「`总计: 4 步, FAIL 0, SKIP 0, 用时 29.2s`」（干净克隆实测约 30–50 秒，随机器与测试量波动）；其中 `tools/selfcheck.py` 为「总计: 9 项, FAIL 0」（干净克隆，`drivedisk` / `temp` 为 SKIP；本机含 `temp` 两条提示为 10 项）、`python -m pytest tests -q` 为「169 passed」；未提交改动或临时目录不整洁时会出现 WARN，但不阻塞。本机账本在首次启动时自动创建，与线上账本相互独立，数据量以实际使用为准；线上快照见文首。

## 文档

| 文档 | 内容 |
| --- | --- |
| [docs/README.md](docs/README.md) | 公开文档导航（推荐下一站） |
| [docs/提交材料对照.md](docs/提交材料对照.md) | 最终提交材料对照：官方 5 项提交物、评分维度自评、数字核对命令 |
| [docs/architecture.md](docs/architecture.md) | 架构速览（5 分钟版） |
| [docs/tech-report.md](docs/tech-report.md) | 技术报告：过程与方法、意图控制与证据口径（PDF 版：[docs/tech-report.pdf](docs/tech-report.pdf)） |
| [docs/commit-prompt-map.md](docs/commit-prompt-map.md) | Prompt 编号 ↔ 功能模块 ↔ Commit 映射（过程溯源） |
| [docs/conversation-cases.md](docs/conversation-cases.md) | 三段核心迭代：提问、AI 建议、引导修 Bug 与结果 |
| [docs/video-script.md](docs/video-script.md) | 演示视频录制脚本（成片已上传 B站：<https://www.bilibili.com/video/BV1FnSMzvESx>） |
| 录屏素材清单（归档） | 演示视频素材收集建议：录制准备、分镜素材清单、AI 协同段规范、数字口径与上传前自检；已随录制素材归档，不随仓库分发 |
| [docs/cost-analysis.md](docs/cost-analysis.md) | AI Token 与成本估算（工程口径，非财务账单） |
| [docs/UI规范-v0.16.34.md](docs/UI规范-v0.16.34.md) | UI 设计规范（v0.16.34 基线） |
| [docs/bugs-and-solutions/](docs/bugs-and-solutions/) | 9 篇工程踩坑复盘 + 00 总览 |
| [docs/archive/](docs/archive/) | 历史需求与设计归档（仅作演进记录） |
| [docs/公开文档说明.md](docs/公开文档说明.md) | 公开材料范围与历史归档说明 |

> **历史材料说明**：`docs/archive/`、`docs/prompts/`、`docs/dev-log.md` 等历史归档与开发过程文档仅作开发过程记录；其中出现的 IP、SSH、账号、JWT 等信息均为历史环境信息，不代表当前生产配置，不作为部署依据。公开阅读请以本页与 [docs/README.md](docs/README.md) 列出的文档为准。

## 版本

仓库当前版本为 `v0.17`（线上演示环境已同步 `v0.17`）。版本显示优先级为 `APP_VERSION` 环境变量 > `APP_VERSION_FALLBACK`；发布时 `APP_VERSION_FALLBACK`、`CACHE_NAME`、`ASSET_VERSION` 与静态资源 `?v=` 同步更新。
