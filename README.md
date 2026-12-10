# 智汇账 (SmartLedger) - 基于多模态大模型的 AI 资产管家

一个本地部署的多用户资产管家：手动记账、AI 自然语言/截图识别入账、多账户与往来账、投资持仓、图表看板、多用户隔离。

后端 Flask + sqlite3，前端原生 JS/CSS + Bootstrap 5 + ECharts，无构建步骤，起服务即用。

> **在线体验网址**：https://<DEMO_HOST>
> **演示视频链接**：[点击前往 B站观看](请填入你的B站链接)

## 🚀 10 分钟极速复现指南

### 1. 环境准备

- 确保已安装 **Python 3.10+** 及 **Git**。
- 准备一个智谱 AI 的 API Key（用于 AI 记账功能，选填）。

### 2. 克隆代码与安装依赖

打开终端，依次执行以下命令：

```bash
# 1. 克隆仓库
git clone https://github.com/xinruxiaohai/AI-Accounting-Project.git
cd AI-Accounting-Project

# 2. 创建并激活虚拟环境
python -m venv venv

# Windows 激活：
.\venv\Scripts\activate

# Mac/Linux 激活：
source venv/bin/activate

# 3. 安装依赖清单
pip install -r requirements.txt
```

### 3. 配置环境变量 (`.env` 模板)

在项目根目录新建 `.env` 文件（AI 相关 Key 可选，缺了只是 AI 记账不可用）：

```env
ZHIPU_API_KEY=你的智谱API_Key
# 如需邮箱验证码功能，请填入 SMTP 配置
MAIL_SERVER=smtp.qq.com
MAIL_PORT=465
MAIL_USER=你的邮箱@qq.com
MAIL_PASSWORD=你的邮箱授权码
```

**注意**：`.env` 换 Key 后必须彻底结束旧 Flask 进程再启动，否则读的还是旧的。

### 4. 启动与体验

打开终端，执行：

```bash
python app.py
```

打开浏览器访问 http://127.0.0.1:5000 。首次启动会自动建库 `records.db` 并写入默认分类。

---

## 技术栈

| 层   | 选型                                         |
| --- | ------------------------------------------ |
| 后端  | Flask + sqlite3（单文件 `records.db`）+ PyJWT   |
| 前端  | 原生 JS/CSS + Bootstrap 5 + ECharts          |
| 数据  | pandas / openpyxl（导入导出、统计）                 |
| 认证  | JWT HS256，7 天有效期；未登录统一 401 `auth_required` |
| PWA | `manifest.json` + `service-worker.js`      |

**没有 npm、没有构建、没有打包**——改 `static/` 和 `templates/` 后刷新即可生效（注意静态资源带 `?v=` 版本号，大改动要同步 bump，否则浏览器吃旧缓存）。

## 目录结构

```text
app.py                 Flask 路由（主入口）
database.py            全部 SQL 与表迁移（init_db 两段式：先 DDL 建表，再 DML 补种子）
ai_service.py          AI 记账 / 意图识别 / 截图识别
templates/
  index.html           主应用（五个页面都在这一份里，靠 .page 切换）
  admin.html           通知发布台
static/
  script.js            前端主逻辑（渲染、交互、状态管理）
  charts-v013.js       图表看板（独立脚本，切到该页才懒加载）
  auth-v012.js         JWT fetch 封装 + 登录遮罩
  style.css            全站样式（语义色令牌在 :root）
  service-worker.js    PWA 缓存
docs/                  见下
records.db             SQLite 数据库（不入库）
```

## 核心功能

- **记账**：手动 / AI 自然语言 / AI 截图识别，支持覆盖更新与纠错反馈（Few-Shot 记忆库）
- **分类**：两级分类，支出/收入严格隔离，可停用、可合并（合并只改分类，绝不动金额与余额）
- **账户**：分组管理、批量操作、合并、转账与手续费
- **投资**：接入东方财富免鉴权 API 实现股票基金搜索，持仓联动总资产重算
- **往来与报销**：借入/借出、待报销/已报销进度
- **图表看板**：年/季/月/周四周期、趋势线、分类饼图、markLine 最高/最低/均值
- **多用户**：JWT 隔离，分类/账目/账户全部按 `user_id` 隔离；本机偏好（折叠、显隐）也按用户分开存
- **导入导出**：CSV / Excel，含截图与报销字段
- **通知中心**：草稿/发布 + 定时可见

## 开发纪律（很重要）

完整规则见 `docs/HANDOFF.md`，这里列最容易踩的几条：

1. **任何账单增删改都必须联动 `accounts.balance`**，只改 `records` 会让余额对不上
2. **改 UI 后必须同步改旧测试断言**——`temp/` 下的老测试会断言 HTML/CSS 字面量
3. **全站禁用 `alert()`**，统一 Toast；弹窗 Enter 提交、Esc 关闭；文案全中文
4. **CSS 同权重靠文件末尾覆盖**，深色主题补丁写在后面才生效
5. **测试脚本、截图一律放 `<LOCAL_WORKDIR>\temp\`**，禁止写进项目目录，并在 `temp/index.md` 建索引
6. **自动化测试不得盲删真实数据**，用唯一备注定位测试数据并在结束后清理
7. 分类网格点击后**不要重建 DOM**（只切 `.is-active`），否则 `event.target` 被摘出文档，外部点击监听会误收浮层

## 系统容错与降级机制

> 只列**代码中真实存在**的机制（核对基线：`ai_service.py` / `app.py` / `cache_ext.py` / `static/script.js` / `static/auth-v012.js`）。项目**没有独立 Mock 服务**；下面的“保底”指本地正则快记、固定话术与不缓存降级。

| 故障场景 | 系统行为（代码依据） | 用户感知 | 局限 |
| --- | --- | --- | --- |
| 未配置 `ZHIPU_API_KEY` / 密钥失效 | `_client()` 无 key 时抛 `AIServiceError`，`is_configured()` 不发网络请求（`ai_service.py:528-530, 548-557`）；聊天路由未配置回 503（`app.py:3538-3542`），记账接口捕获 `AIServiceError` 回 502（`app.py:1848-1850`） | 聊天气泡提示“模型还没配好，我先帮不上；想记账可以用「AI 快记」”（`static/script.js:18724-18725`）；记账失败走错误气泡 | 需正确配置 Key 并**重启进程**才恢复（`.env` 是启动时读取） |
| 大模型超时 / 网络断开 / 网关异常 | **有 SDK 层自动重试**：记账桶 `timeout=20s, max_retries=2`，聊天桶 `timeout=15s, max_retries=0`（`ai_service.py:538-542, 548-572`）；没有应用层手写退避循环。上游异常统一包装为 `AIServiceUpstreamError` / `AIServiceError`（`ai_service.py:1668-1671, 1884-1890`），路由映射 502，不回显原始异常文本（`app.py:3585-3588`） | 固定话术“我现在有点走神，稍后再试试？”；不暴露密钥片段/内网地址 | 记账失败路径最坏约 3×20s；重试会增加失败请求的 token 开销，聊天桶刻意不重试 |
| SSE 流式接口不可用（网络断、反代不 flush、5xx） | `runAiStream()` 校验 `text/event-stream` 与响应状态，异常或没有终态事件时调用 `fallbackAiRequest()` 改 POST `/api/records/ai`（`static/script.js:14302-14306, 14373-14375, 14398-14400, 14446-14456`）；重复确认与投资待确认仍走同一确认卡 | 气泡先显示“流式接口不可用，改用普通解析…”，再显示解析结果；彻底失败时气泡报错、恢复输入框并弹窗（`static/script.js:14412-14420`） | 回退会多一次模型调用；仍依赖后端可达 |
| 简单一句话记账、模型服务不可用 | `aiQuickCommand()` 本地正则直接生成结构化账单（≤40 字、排除转账/借贷等复杂句式，`static/script.js:14065-14115`），`runFastRecord()` 走 `/api/records` 落库，不调用大模型（`static/script.js:14117-14133`） | “极速识别中…”→“记账成功”气泡；模型服务挂掉也能记简单账 | **纯断网无法落库**（仍需后端 API）；复杂句式自动回落到 AI 链路 |
| 吉祥物流式聊天失败 / 限流 | 流式失败时 `mascotLegacyReply()` 回退 `/api/mascot/parse-record` + `/api/mascot/chat`（`static/script.js:18934-18951, 18784-18821`）；401/429/503 分别映射登录过期、稍后再聊、固定话术（`static/script.js:18700-18733`） | 同一条气泡里继续出回复；429 显示“说得有点快…”，未配置显示“想记账可以用「AI 快记」” | 没有本地 Mock 回复；最终兜底是固定话术 `MASCOT_CHAT_FALLBACK`（`static/script.js:16317`） |
| Flask-Caching 依赖缺失 / 多 worker 误部署 | 缺依赖时 `_NoCache` 让 `memoize` 退化为恒等装饰器、`delete_memoized` 空操作（`cache_ext.py:36-60`）；写后 `invalidate_record_caches()` 清缓存并递增共享代际号（`cache_ext.py:193-204`，调用点 `app.py:1300/3765/3813/4188/4987`）；部署固定 `gunicorn -w 1 --worker-class gthread --threads 4`（`Dockerfile:32-38`） | 功能照常，只是看板少一层加速；多 worker 靠代际号避免读到旧账 | SimpleCache 是进程内缓存；多机部署仍需切 `RedisCache`（`cache_ext.py:142-156`） |
| 报错与提示的统一呈现 | 全站 `toast(message, type, options)` 单实例、禁用 `alert()`（`static/script.js:432-474`）；AI 走 `createBubble` / `bubbleStatus` / `bubbleFinish` 气泡（`static/script.js:13718, 13831, 13982`）；`window.fetch` 被 `auth-v012.js` 包装以提示网络异常（`static/auth-v012.js:18, 75`；说明见 `static/script.js:18736-18738`） | 错误以中文 Toast + 气泡呈现，不用系统弹窗打断操作 | Toast 单实例会覆盖上一条提示；气泡错误文案为固定话术，不含诊断细节 |

更细的 token/成本口径见 `docs/cost-analysis.md`。

## 自测

```bash
.\venv\Scripts\python.exe -m py_compile app.py database.py ai_service.py
node --check static/script.js
node --check static/charts-v013.js

# 接口级回归（脚本在 <LOCAL_WORKDIR>\temp\）
.\venv\Scripts\python.exe <LOCAL_WORKDIR>\temp\test_v0131_iso.py      # 分类隔离 49 项
.\venv\Scripts\python.exe <LOCAL_WORKDIR>\temp\test_v0131_t05_api.py  # 停用/合并 67 项
```

界面级验证走真实 Chrome CDP（项目无 Playwright），范式见 `<LOCAL_WORKDIR>\temp\final_common.py` 与 `<LOCAL_WORKDIR>\temp\cdp_v0132_ui.py`。

## 文档

| 文件                             | 用途                               |
| ------------------------------ | -------------------------------- |
| `docs/HANDOFF.md`              | **最高红线规则** + 数据模型 + API 速查 + 已知坑 |
| `docs/dev-log.md`              | 每个版本的技术路径与测试结果                   |
| `docs/v0.16-更新公告.md`       | v0.16 系列用户版更新公告                     |
| `docs/tech-report.md`          | **比赛技术报告 (架构设计与意图控制)**           |
| `docs/archive/prd-v0131.md`    | v0.13.1 增量需求（已归档）                |
| `docs/archive/design-v0131.md` | v0.13.1 增量设计（已归档）                |
| `docs/prompts/NN-*.md`         | 每版的需求背景 / 核心 Prompt / 方案 / 踩坑结论  |
| `docs/video-script.md`         | 演示视频剧本                           |
| `docs/bugs-and-solutions/`     | 历史 Bug 与解法                       |

## 版本

当前为 v0.16 系列，最新已发布版本 `v0.16.28.2`，静态资源版本串为 `0.16.28.2`。
版本显示的优先级是 Git Tag > `APP_VERSION_FALLBACK`。

版本号规则：功能 / 大版本迭代用三段式 `v0.16.x`（`APP_VERSION_FALLBACK` 与 `?v=`/`ASSET_VERSION`/`CACHE_NAME` 四处同步 bump）；针对某个位置的小补丁用四段式 `0.16.14.2`（第三段 = 被补丁的版本号，第四段 = 补丁轮次）。
