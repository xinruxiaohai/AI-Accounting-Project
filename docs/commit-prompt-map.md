# Prompt 编号 ↔ 功能模块 ↔ Commit 映射

> **用途**：把 `docs/prompts/NN-*.md` 的需求快照与真实 Git 提交一一对应，供比赛材料「过程可溯源」举证。
> **数据来源**：`git log --oneline --all`、`git log --diff-filter=A -- docs/prompts/<file>`（取快照首次入库的提交）、快照自身的「版本 / 功能」字段、`docs/dev-log.md` 的版本章节。
> **口径说明**：
> - 「首次入库 commit」= 该 Prompt 快照文件第一次被 `git add` 的提交（`--diff-filter=A`），多数情况下与该功能的实现提交同批；少数是「先实现、后补快照」，已在备注标出。
> - 本表只建立映射，不新增功能提交。**2026-12-20 公开仓库做过一次全历史脱敏**（`git-filter-repo` 去除主机、密钥路径与本地账号），表内短哈希已按 `commit-map` 一一重映射：与脱敏前的旧记录哈希不同，但提交内容与先后关系一一对应（详见第 6 节）。
> - 仓库累计 **361 次提交、59 个 Tag**；Prompt 编号允许跳号（`04` 为早期实验分支未留快照，`21` 有两份同号不同版本）。

---

## 1 阶段一 · 基建与架构（Prompt 01–10、28–29）

| Prompt | 功能模块 | 首次入库 commit | 备注 |
| --- | --- | --- | --- |
| 01-flask-skeleton | Flask 骨架 / 极简输出契约 | `4661b35` | 与 02 同批补快照 |
| 02-memory-api | 内存版账目接口 | `4661b35` | 先内存后持久化 |
| 03-sqlite | SQLite 自动建表 | `07aa4e6` | 实现提交 `4bde471` 在前，快照后补 |
| 05-income-accounts | 收支类型 / 账户余额联动 | `2e4bb31` | 实现 `4996b3e` 在前 |
| 06-pc-admin-ui | PC 后台布局 / 分钟级时间 | `f3d55e0` | 实现 `fd25712` 在前 |
| 07-two-level-categories | 二级分类 / 账户分组 | `7fbceeb` | 实现 `ddf36d2` 在前 |
| 08-transfer-calculator | 转账双边记账 / 公式 / 全局 Toast | `643780c` | 实现 `dc2cf4f` / `cccf397` |
| 09-form-validation-ux | 三套表单双重校验 | `a464944` | v0.06.3 收尾批 |
| 10-pc-dashboard-refactor | 三栏看板 / 1440px 栅格 | `a464944` | 同上 |
| 28-v012-multiuser-import | 多用户 JWT / 数据隔离 / 导入 | `f24881f` | 架构级改造；补丁 `275d5b0` |
| 29-v0121-import-auth-polish | 导入收敛 / 注册安全 / 401 统一 | `898cc05` | — |

## 2 阶段二 · 核心业务与排雷（Prompt 11–27、30–45）

| Prompt | 功能模块 | 首次入库 commit | 备注 |
| --- | --- | --- | --- |
| 11-notification-center | 通知中心 / 发布台 | `a464944` | — |
| 12-geek-interactions | 极客交互 / 快捷键 / Toast 兜底 | `a464944` | — |
| 13-white-screen-fix | 白屏紧急修复（DOM 未闭合） | `4805e4e` | 实现与快照同批 |
| 14-notification-and-csv-fix | 通知去黑 / CSV 日期列 | `2165785` | 与 15 同批 |
| **15-ai-quick-record** | **AI 一句话记账** | `2165785` | 实现 `2165785`；封版 `cb199b6`；三条核心迭代之一 |
| **16-ai-intent-reimbursement** | **AI 意图路由 / 报销闭环** | `0293b4e` | 后端 `eaad0a5` 在前、前端 `0293b4e` 补快照 |
| 17-ui-skeleton | 全站 5:5 骨架 / 我的页卡片 | `46b5d1d` | — |
| 18-assets-trash-calendar | 资产页重构 / 回收站 / 日历 | `858fbe0` | — |
| 19-bill-feed-assets-fab | 账单流统一 / 悬浮球 / Tooltip 源头 | `c5e3ab3` | — |
| 20-v010-full-refactor | SSE 流式 / PWA 骨架 / 气泡 | `af0c3de` | — |
| 21-image-receipt-album | 截图记账闭环 / 相册双删 | `53285e1` | 三条核心迭代之一（截图族起点） |
| 21-v0111-pwa-access-notify | 窗口控制 / 图片快记 / 访问密码 | `ce20090` | 与 21 同号不同版本 |
| 22-v0113-admin-gate-trend-announce | 后台闸门 / 三线趋势 / 版本公告 | `a001dc0` | — |
| **23-v0114-chart-ai-memory** | **置信度 / Few-Shot 记忆库 / 串行上传** | `6c2f6c0` | 记忆库起点；三条核心迭代之一 |
| **24-v0115-ai-precision-feedback** | **AI 精准识别 / 多轮覆盖 / 纠错中心** | `5c7ad98` | 纠错 Few-Shot 强化；三条核心迭代之一 |
| 25-v0116-account-batch-ui | 账户编辑 / 跨账户纠错 / 批量 | `a61557d` | — |
| 26-v0117-ui-notify | 完整表单纠错 / Ctrl 批量 | `ab55269` | 修复 `a454702` |
| 27-v0118-search-popover | 全局搜索浮窗 / 余额卡渐变 | `114202b` | — |
| 30-v0122-account-security-settings | 账号安全 / 设置中心 | `1dbf368` | — |
| 31-v0123-security-debt-icons | 强密码 / 借贷强化 / 图标库 | `5b21b59` | — |
| 32-v0124-ui-remediation | UI 遗漏整改 | `d70ffe8` | — |
| 33-v0125-password-modal-icon-uid | 密码弹窗 / 图标选择器 / UID | `7badbb0` | — |
| 34-v0126-handoff-icons-profile | HANDOFF 瘦身 / 侧栏头像 | `c1be916` | — |
| 35-v0127-icons-profile-dialog | SVG 图标 / 个人中心大弹窗 | `66a6e90` | — |
| 36-v0130-interaction-category-charts | 可视化分类网格 / 图表看板 | `bccd854` | — |
| 37-v0131-category-isolation-and-color | 分类隔离 / 语义色 / T05 双清单 | `c8d1f1a` | 实现 `7a28863` / `3f9393c` |
| 38-v0132-frontend-experience | 流水折叠 / 页面动效 / 数字滚动 | `c8d1f1a` | 实现 `38e8869` / `03ebaf4` |
| 39-v0133-investment | 投资账户体系 / 双视图 / `invest_buy` | `f596db8` | 实现同批 |
| 40-v0134-email-and-search | 邮箱验证码 / 东财搜索代理 | `c6747d8` | 补丁 `457d911` |
| 41-v0135-auth-and-ui | 注册强校验 / 登录页磨砂 | `389b0c3` | — |
| 42-v0136-brand-avatar-logo | 品牌化 / 头像 Lightbox / Logo | `7f08ddb` | — |
| 43-v0137-security-sidebar-pwa | 报销越权修复 / 侧栏 / PWA 图标 | `0c364f4` | 安全红线原文见 `prompts/README.md` |
| 44-v0137-mobile-cloudsync-pwa | 移动响应式 / 云同步强刷 / PWA 全屏 | `367a385` | — |
| 45-v0138-mobile-debt-reimburse | 真机安全区 / 借贷报销闭环 / SW 缓存 | `45348a6` | — |

## 3 阶段三 · 精度冲刺与交付（Prompt 46–56）

| Prompt | 功能模块 | 首次入库 commit | 备注 |
| --- | --- | --- | --- |
| 46-v015-multiagent-parallel | v0.15 四 Agent 并行分工 | `e01b187` | 实现主提交 `d2381b9` |
| 47-v0152-entity-icons | 账户/分类图标体系 | `dbd53af` | 实现 `6ff6ba5` |
| 48-v0152-mobile-interaction | 账户详情全屏二级页 / 导航栈 | `dbd53af` | 实现 `12bff12` |
| **49-v0152-text-accuracy** | **文本识别召回 / 置信度校准** | `dbd53af` | 实现 `118b7fc`；准确率数据见技术报告 §4.2 |
| **50-v0152-vision-accuracy** | **图像识别扩样本 / 去重 / 压缩一致** | `dbd53af` | 实现 `73eedd2` + `6207582`；准确率数据见技术报告 §4.1 |
| 51-v0153-kline-fix | K 线副图刻度修复 | `0fc2145` | 实现 `645db1b` |
| 52-final-review | 只读终审 Agent | `0fc2145` | 脱敏提交 `bc875fb` |
| 53-demo-seed | 演示数据种子 | `0fc2145` | 脱敏 `bc875fb` |
| 54-demo-seed-v2 | 演示数据补新分类 | `3b743a4` | 脱敏 `bc875fb` |
| 55-theme-sync-login-devices | 主题跨设备 / 登录设备 | `1b3ae0c` | — |
| 56-v01627-currency-mobile-nav | 多币种 / 手机导航收口 | `e054340` | — |

---

## 4 三个 > 10000 行大提交说明（版本合并实现，非单功能）

以下三个提交按 `git log --numstat` 统计新增+删除行数均 > 10000 行。经核对 `git show --stat`，它们是**多文件、多模块的版本合并实现**（含整文件重排/格式化导致的海量 diff），不是单一功能的一次性新增；此处如实标注，不拆分、不改写历史。

| Commit | 行数（增+删） | 版本 | 性质与模块 |
| --- | --- | --- | --- |
| `b3b5c9b` | **43,954**（+22,019 / −21,935） | v0.16.34.1 | `fix(web)` 预算双源同步（写 `/api/budgets`、读 `/api/budgets/status`）+ 账单分组行对比度；主体是 `static/script.js` 43,746 行整文件重排（格式化/换行归一），功能改动仅 `app.py` 2 行、`ui-v032.css` 22 行等少量行。**版本合并实现**。 |
| `78117c9` | **37,003**（+18,855 / −18,148） | v0.16.34 | `feat(web)` 商业级 UI 统一层接入（新增 `static/ui-v032.css` 622 行）+ 对比度/热区/深色同步 + 版本四处 bump；`app.py`、`templates/index.html`、`templates/admin.html` 整文件行尾/格式归一产生大 diff。**版本合并实现**。 |
| `27deb88` | **10,112** | v0.16.32 | `fix(v0.16.32)` 余额卡币种口径显式化 + 清债；绝大多数行数来自首次纳入 `design/zhangxiaoyou-3d/` 与 `design/zhangxiaoyou-3d-v2/` 两个吉祥物 3D 设计稿目录（viewer.js 3,842 + viewer-v2.js 4,066 及模型/字体二进制），业务改动仅 `app.py` 2 行。**版本合并实现（设计资产入库）**。 |

> 判读提示：`b3b5c9b` / `78117c9` 的海量 diff 以**整文件格式化重排**为主，评估「实际改动量」时应看 `git show --word-diff` 或按文件过滤，不应把 4 万行当作 4 万行新逻辑；`27deb88` 则是**新增设计资源目录**导致，属于资产入库而非业务膨胀。

---

## 5 反向速查（功能模块 → Prompt / Commit）

| 功能模块 | Prompt | 关键 commit |
| --- | --- | --- |
| 一句话记账 | 15 | `2165785` → `cb199b6` |
| AI 意图路由 / 报销 | 16 | `eaad0a5` → `0293b4e` |
| 截图记账闭环 | 21 | `53285e1` |
| 置信度 + Few-Shot 记忆库 | 23、24 | `6c2f6c0` → `5c7ad98` |
| 多用户隔离 | 28、29、37、43 | `f24881f` → `7a28863` → `0c364f4` |
| 投资体系 | 39 | `f596db8` |
| v0.15 并行精度冲刺 | 46、49、50 | `d2381b9` → `118b7fc` / `73eedd2` / `6207582` |
| UI 统一层 / 手机端重构 | 56、v0.16.34 系列 | `e054340` → `78117c9`（大提交） |
| 预算双源同步 | —（v0.16.34.1 快照） | `b3b5c9b`（大提交） |
| 吉祥物 3D 设计资产 | —（design/ 目录） | `27deb88`（大提交） |

---

## 6 重构、测试与脱敏阶段（2026-12-20，无独立 Prompt 快照）

以下提交属于「按评分维度做的工程收口」，不新增业务功能、不改变前端结构与行为，因此没有对应的功能 Prompt 快照，按重构任务单独立表备查（提交信息即任务说明）：

| Commit | 类型 | 内容 | 验证 |
| --- | --- | --- | --- |
| `23930fd` | refactor | 抽出发票蓝图 `invoice_api.py`（4 路由 + `math.isfinite` 金额校验） | `pytest` 33 项 + 路由表 238 条核对 |
| `6446a3c` | refactor | 抽出图片落盘公共模块 `ai_media.py`（解码/压缩/落盘/删除 + 上传目录与大小上限常量） | `py_compile` + 33 项 |
| `2e0067f` | refactor | 抽出借贷蓝图 `debts_api.py`（借贷 CRUD / 结清 / 还款 / 报销 7 路由） | 路由注册核对 + 33 项 |
| `99b9d13` | refactor | 抽出定存蓝图 `fixed_deposits_api.py`（4 路由 + 上限与 inf/nan 校验） | 33 项 |
| `b7bfe6c` | refactor | 抽出图标素材库蓝图 `icons_api.py`（图标库 CRUD + 用户图标覆盖 6 路由） | 路由表 238 条核对 + 33 项 |
| `abc9304` | refactor | 抽出通讯录蓝图 `contacts_api.py`（联系人 CRUD 4 路由） | 33 项 |
| `8f748e2` | fix | 修复全历史脱敏规则误伤：`static/script.js` 语法错误、关于页演示链接、备份/缓存默认目录改为系统临时目录 | `node --check` 全部静态 JS + Playwright 40 项前端回归 |
| `cabceca` | fix | 新建联系人字段类型校验（非字符串 400 而非 500） | 新增用例 |
| `7c30457` | test | 新增蓝图回归 `tests/test_refactor_blueprints.py`（6 项） | 47 项全过 |
| `9466ee8` | test | 新增 AI 闭环回归 `tests/test_ai_closed_loop.py`（8 项：SSE/纠错/改写/截图） | 47 项全过 |
| `b705388` | chore | 签发 JWT 改用 timezone-aware UTC，消除 `utcnow` 弃用告警 | 47 项 0 warning |
| `d429666` | chore | 版本号四处同步 bump 到 `v0.16.45` | `selfcheck --only version` PASS + Playwright 40 项 |
| `452ec59` | refactor | 抽出 Phase 2 增效功能蓝图 `phase2_api.py`（25 路由 + 2 错误处理器：标签/预算/分账/分期/退款/合并/首页卡片/攒钱目标） | 路由表 238 条核对 + 47 项 |
| `cc6d126` | refactor | 抽出登录态装饰器 `auth_guard.py` 与生活账务蓝图 `life_api.py`（24 路由：黄金/订阅/日程/多币种）；v0.16.24 校验辅助函数一并迁出 `phase2_api.py` | 55 项 + 路由表 238 条核对 |
| `4852a6e` | test | 新增 `tests/test_life_phase2.py`（8 项） | 55 项全过 |
| `8b9e741` | refactor | 抽出数据进出与周期业务蓝图 `data_ops_api.py`（16 路由：导出/排序/月度结账/周期模板/报销进阶/三端同步） | 62 项 + 路由表 238 条核对 |
| `9720469` | test | 新增 `tests/test_data_ops.py`（7 项） | 62 项全过 |
| `c4bbad9` | chore | 版本号四处同步 bump 到 `v0.16.49` | `selfcheck --only version` PASS |
| `929c1a2` | feat | 新增 `tools/quickstart.py`（一条命令装依赖/生成 .env/写演示数据/启动）与 `tools/seed_demo.py`（演示账号 + 约 140 条示例账目，幂等），`app.py` 启动打印访问地址与账本路径 | 全新克隆实测：一键启动 `/health` 200、演示账号登录 200、12 个页面接口 200 |
| （收尾文档提交，哈希见 `git log -1`） | docs | 最终提交材料整理：README 重写「10 分钟轻松复现」、新增 `docs/提交材料对照.md`、同步文档计数与 PDF | `tools/reproduce.py` 4 步 0 FAIL；干净克隆 62 passed |

> 脱敏说明：脱敏前的历史提交哈希已全部改变（本地旧 `268f62f` → 新 `48e30a9` 等）；`docs/dev-log.md`、本表与 `docs/tech-report.md` 中引用的哈希均已按 `commit-map` 重映射。

---

## 7 团队模式重构与安全修复（2026-12-21，无独立 Prompt 快照）

四名子 agent 并行：api-splitter 负责蓝图拆分与应用层修复，db-fixer 负责数据库隔离与余额口径，test-engineer 负责回归，backend-reviewer 负责独立审查（ponytail-review 口径）；后两者因账号额度限制中断，由 team lead 接手完成。均为工程收口，不新增业务功能、不改前端结构与行为。

| Commit | 类型 | 内容 | 验证 |
| --- | --- | --- | --- |
| `cba3e62` | refactor | 抽出投资与行情蓝图 `invest_api.py`（20 路由） | 路由表 238 条 + 62 项 |
| `88d8967` | refactor | 抽出分类/账户/回收站蓝图 `ledger_api.py`（17 路由） | 路由表 238 条 + 62 项 |
| `560d5d5` / `c9a4847` | refactor | 抽出后台共享守卫 `admin_guard.py`、邮件 `mail_helpers.py` 与后台蓝图 `admin_api.py`（35 路由） | 81 项 |
| `1dfaab8` / `fd74a19` | refactor | 上传辅助迁入 `ai_media.py`，抽出通知蓝图 `notify_api.py`（12 路由） | 81 项 + 路由表 238 条 |
| `9a6c9aa` | fix | `invest_api` 日志改 `current_app.logger`（蓝图内无 `app` 名） | 新回归测试抓到并锁定 |
| `b99bfb9` | feat | 一键复现：`quickstart --demo` 默认先自测再启动，`reproduce` 自动发现模块与 static/*.js，新增 `start.bat`/`start.sh` | 干净克隆实测 4 步 0 FAIL |
| `dd3b398` | fix(db) | AI 记忆/纠错日志/反馈按 `user_id` 隔离（老库幂等补列归 1 号）；亲情账户增删改恢复统一走 `_v024_apply_record_effects(reverse)`；`update_debt` 联系人归属校验 | 临时库实测跨用户不可读/删、亲情账户余额恒 0 |
| `51edb79` | test | 后台/通知与投资/分类账户蓝图回归 19 项 | 81 项 |
| `8d81e29` | fix(app) | Infinity/NaN 与字段类型校验；ai-revise 负手续费；游客首页泄露；访问密码失败锁定；非 dict JSON 400 | 91 项 |
| `e1ba5ef` | fix(api) | 别名接口补密码校验；CSV 公式注入；账户余额有限性；limit=inf；life_api 日志；AI 异常文案 | 91 项 |
| `de85a52` | test | 安全修复回归 10 项 | 91 项 |
| `1ca251b` | chore | 版本号四处同步 bump 到 `v0.16.54` | `selfcheck --only version` PASS |

---

## 8 归档功能、性能优化与上线（2026-12-21）

| Commit | 类型 | 内容 | 验证 |
| --- | --- | --- | --- |
| `a3b524f` | feat | 借贷/报销归档：`archived_at` / `reimbursement_archived` 幂等迁移，`/api/debts/<id>/archive`、`/unarchive` 与 `/api/biz/reimbursements/<id>/archive`、`/unarchive`、列表/导出 `?archived=` 过滤；前端借贷「已归档」筛选与报销明细「待报销/已报销/已归档」切换 | pytest 98 passed；桌面归档 UI 17/17 |
| `4fbb56d` | perf | 图片资源压缩（logo/吉祥物 9.2MB→0.6MB），版本 bump `v0.16.55`；线上 Nginx 开启 JS/CSS/JSON gzip（script.js 800KB→240KB、style.css 547KB→136KB、首页 264KB→61KB） | 线上 `/api/version`、`content-encoding: gzip`、首页 200 |
| `e1c458d` | fix(mobile) | 借贷台账事件委托从 `#debt-manager-modal` 改挂 `document`：手机端子页会搬走 `.modal-dialog`，原委托收不到点击，导致归档/结清/编辑/删除无响应 | 手机端归档 UI 6/6 PASS；桌面 17/17 + 40/40 |
| `e7ab374` | chore | 版本号四处同步 bump 到 `v0.16.56` 并重新部署 | 线上 `/api/version=v0.16.56`、`/health=good`、语音 `ok:true`、DB integrity ok（1969 账单/6 用户） |

---

## 9 前端观感修复、切页性能与比赛封版（v0.16.58–62，2026-12-22）

| Commit | 类型 | 内容 | 验证 |
| --- | --- | --- | --- |
| `a1adbd1` | feat(web) | 同步 v0.16.58–62 前端交付：统一品牌分类图标、动作控件/动效层/概览水纹、手机设置胶囊 tab、转账页布局与手续费内联键盘、手机整屏搜索毛玻璃、桌面切页/日历/账单/图表渲染优化；版本号四处 bump 到 `v0.16.62` | `qa-mobile-01662.py` 4 视口×4 类型 + 搜索浅深全 PASS；`qa-desktop-01662.py` 全 PASS；切页同步脚本 30–82ms→9–18ms |
| `4c12988` | perf(backend) | SQLite WAL/`synchronous=NORMAL`/`busy_timeout`/`idx_records_user_date`；`GET /api/records/meta` 批量聚合（替代逐条 3 请求）；写后缓存失效白名单 | `pytest` 98 passed；`reproduce.py` 4 步 0 FAIL |
| 本次 docs 提交 | docs | 同步 `v0.16.62` / 352 提交 / 53 Tag / 57 份 Prompt 快照，新增 `prompts/57-v01662-perf-ui-desktop.md` 与 `录屏素材清单.md`，重导出技术报告 PDF | `selfcheck` 0 FAIL；数字核对命令见 `提交材料对照.md` §4 |

> Prompt 快照：`docs/prompts/57-v01662-perf-ui-desktop.md`（转账空隙 / 整屏搜索模糊 / 切页卡顿 / WAL 与批量 meta / 比赛材料与原生 exe 封装）。

---

## 10 弹窗统一等比定尺与转账卡片（v0.16.63–64，2026-12-22）

| Commit | 类型 | 内容 | 验证 |
| --- | --- | --- | --- |
| `68d64c6` | fix(web) | v0.16.63：桌面弹窗统一走 `desktop-dialog-frame.css` 945:612 等比定尺（删设置子 tab 438/500px 与记账弹窗 600px 覆盖）；手机转账页去空隙；Windows 客户端下载页上线 | 弹窗 4 类型 + 5 主 tab + 6 子 tab 比例恒 1.544；`qa-mobile/desktop-01663.py` 全 PASS |
| `00e5efd` | chore | 下载入口加版本串 `downloads.html?v=0.16.63` 并同步文档统计 | 线上下载页 200、zip 哈希一致 |
| 本次提交 | fix(web) | v0.16.64：转账卡片显示账户图标（`entityIconHtml` 复用，转出/转入各自同步）、手机卡片定高 `clamp(88px,16.5dvh,160px)` 收敛过大高度、桌面卡片改 flex 单行；重封装 Windows 便携包并更新下载页 | `pytest` 98 passed；桌面/手机 QA 全 PASS；打包版 `/api/version=v0.16.64` |
| 本次提交 | feat(web) | v0.16.65：账户页内记账默认带入当前账户（`currentAccountPageName()`：手机账户全屏层 / 桌面资产页选中账户；其他页面回退现金）；重封装 Windows 便携包并更新下载页 | `qa-account-default-01665.py` 12 项全 PASS；`pytest` 98 passed；打包版 `/api/version=v0.16.65` |

---

## 11 全量体检与单文件 exe（v0.16.66，2026-12-22）

| Commit | 类型 | 内容 | 验证 |
| --- | --- | --- | --- |
| `aa54efc` | fix(perf) | v0.16.66：根除 `fab-stack-v031.js` 空闲 60fps 自触发循环（class/style 写入前判变化）；`mascot3d.js` 尺寸/dpr 未变不重设、3D 关闭档不 mount WebGL；`mobile-viz-v036.js` 轮询按需自停；`schedule-v024.js` / `calendar-lunar-v026.js` 900ms 轮询加日历页可见守卫；下载页主按钮改为单文件 `ZhiHuiZhang.exe`；重封装单文件 exe 与便携包 | 空闲 10s `TaskDuration` 0.213s→0.0071s、rAF 302→0、`RecalcStyleCount` 301→3；`pytest` 98 passed；桌面/手机 QA 全 PASS；exe 冒烟 `/api/version=v0.16.66` |

---

## 12 登录页粒子动画停表与星点合成层动画（v0.16.67，2026-12-22）

| Commit | 类型 | 内容 | 验证 |
| --- | --- | --- | --- |
| 本次提交 | fix(perf) | v0.16.67：`auth-v012.js` 登录页粒子背景 `loop()` 改为可停表（登录遮罩收起 / 标签页隐藏 / 画布不可见时 `cancelAnimationFrame` 不再预约下一帧，`showGate`/`hideGate`/`visibilitychange` 联动启停）并节流到 30fps；`eff-daynight-v036.css` 星点闪烁从逐个 SVG `.dn-star` 动画改为整个 `.dn-stars` 容器 opacity 呼吸（合成层，消除 60 次/秒主线程样式重算）；重建单文件 exe 与便携包 | 登录后空闲 5s：`TaskDuration` 0.125s→0.0008s、`RecalcStyleCount` 300→0、rAF 0；登录页 rAF 60fps→30fps 节流；`pytest` 98 passed；exe 冒烟 `/api/version=v0.16.67` |

---

## 13 交互性能专项：移除高频 :has 与账户流水增量渲染（v0.16.68，2026-12-22）

| Commit | 类型 | 内容 | 验证 |
| --- | --- | --- | --- |
| 本次提交 | perf(web) | v0.16.68：`script.js` 账户流水改增量渲染（首屏 24 条按天对齐，滚动追加，`feedGroupsHtml` 增 `aggregateRecords/carry/carryOut`）；切页/弹窗/搜索/批量/账户栈/设置子页/期间面板等状态改由 JS 维护 body 状态类，替换高频 `body:has(...)` 与后代型 `:has()`（`overview-water.css` 首页规则、`style.css` 原图/详情/子页、`ui-v032.css` 期间面板等）；搜索浮层监听改 passive；重封装 Windows 单文件 exe 与便携包 | `page:assets` Task 465→121.5ms（Recalc 234→7.2ms）、`page:home` 224→143.5ms（Recalc 134→7.7ms）、`page:charts` 232→149.1ms、`modal:open-record` 212→170.7ms；`verify-01668.py` 29 项全 PASS（增量 DOM 与旧版全量逐字节一致）；`pytest` 98 passed；桌面/手机 QA 全 PASS；exe 冒烟 `/api/version=v0.16.68` |


## 14 图表页滚动联动、手机时间段紧凑化与后端连接池（v0.17 测试迭代 1，2026-12-22）

| Commit | 类型 | 内容 | 验证 |
| --- | --- | --- | --- |
| 本次提交 | feat(web)+perf(backend) | v0.17：`charts-v013.js` 图表页滚动联动子菜单高亮（桌面 `.chart-main` / 手机 `.main`，吸顶导航底边判定线，点击 320ms 程序化滚动锁，滚到底高亮 summary）；`overview-water.css` 手机端 `.chart-periods` 缩为居中 190×42 胶囊、按钮 44×34；`database.py` 原生 sqlite3 进程内连接池（复用连接省去 1.4~4.4ms/次打开库开销）；`app.py` `/api/records?limit=N` 透传 SQL LIMIT；`tools/selfcheck.py` 版本正则支持两段式 | `probe-charts-017.py` 全 PASS；`verify-01668.py` 29 项 PASS；`qa-desktop/mobile-01663.py`、`qa-account-default-01665.py` FAILS: []；`pytest` 104 passed；`node --check` 通过；打包 exe 冒烟 `v0.17` 一致 |


## 15 首屏重资源按需加载与时间段滑块去 :has()（v0.17 测试迭代 2 / v0.17.1，2026-12-22）

| Commit | 类型 | 内容 | 验证 |
| --- | --- | --- | --- |
| 本次提交 | perf(web) | v0.17.1：移除已废弃的 `three.min.js`+`mascot3d.js` 同步加载（3D 自 F7 恒关闭）；`math.min.js` 改公式输入时按需加载（`__zhzLoadScript`/`ensureMathLib`，保存前 await 兜底）；`html2canvas.min.js` 改月度结单点击导出时按需加载；SW 预缓存移除两库；图表时间段滑块 `:has()` 改 `data-active-period` 属性驱动 | `probe-lazyload-0171.py` 全 PASS；时间段四档联动；`probe-charts-017.py`、`verify-01668.py`、`qa-desktop/mobile-01663.py`、`qa-account-default-01665.py` FAILS: []；`pytest` 104 passed；打包 exe 冒烟 `v0.17.1` 一致 |


## 16 正式版 v0.17：版本号统一 + 移除连接池（测试版本收敛，2026-12-22）

| Commit | 类型 | 内容 | 验证 |
| --- | --- | --- | --- |
| 本次提交 | fix(backend)+release | 正式版统一为 v0.17（v0.17.1 / v0.17.2 等中间版本作为 v0.16 补丁测试版本）：`database.py` 移除 SQLite 进程内连接池，恢复每请求独立连接（测试版上线后出现 `database disk image is malformed`，无法复现定位，数据安全优先回退）；`tests/test_conn_pool_v017.py` → `tests/test_conn_v017.py`（连接语义 + `limit` 6 项）；版本串统一回 `v0.17`；桌面端 exe / 便携包重建 | `pytest` 104 passed；`probe-lazyload-0171.py` 全 PASS；`node --check` 通过；`selfcheck --only version` PASS；打包 exe 冒烟 `v0.17`；线上 `/api/version=v0.17`、`/health=good`、`integrity=ok` |
