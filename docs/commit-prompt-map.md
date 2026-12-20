# Prompt 编号 ↔ 功能模块 ↔ Commit 映射

> **用途**：把 `docs/prompts/NN-*.md` 的需求快照与真实 Git 提交一一对应，供比赛材料「过程可溯源」举证。
> **数据来源**：`git log --oneline --all`、`git log --diff-filter=A -- docs/prompts/<file>`（取快照首次入库的提交）、快照自身的「版本 / 功能」字段、`docs/dev-log.md` 的版本章节。
> **口径说明**：
> - 「首次入库 commit」= 该 Prompt 快照文件第一次被 `git add` 的提交（`--diff-filter=A`），多数情况下与该功能的实现提交同批；少数是「先实现、后补快照」，已在备注标出。
> - 本表**只建立映射，不改写任何历史**：所有 commit 都是仓库既有对象，未做 amend / rebase / filter-branch。
> - 仓库累计 **293 次提交、48 个 Tag**；Prompt 编号允许跳号（`04` 为早期实验分支未留快照，`21` 有两份同号不同版本）。

---

## 1 阶段一 · 基建与架构（Prompt 01–10、28–29）

| Prompt | 功能模块 | 首次入库 commit | 备注 |
| --- | --- | --- | --- |
| 01-flask-skeleton | Flask 骨架 / 极简输出契约 | `4187022` | 与 02 同批补快照 |
| 02-memory-api | 内存版账目接口 | `4187022` | 先内存后持久化 |
| 03-sqlite | SQLite 自动建表 | `ce8631e` | 实现提交 `33a98c1` 在前，快照后补 |
| 05-income-accounts | 收支类型 / 账户余额联动 | `aefa523` | 实现 `b303b84` 在前 |
| 06-pc-admin-ui | PC 后台布局 / 分钟级时间 | `767187f` | 实现 `d6f728b` 在前 |
| 07-two-level-categories | 二级分类 / 账户分组 | `bb83bd8` | 实现 `d16cf7c` 在前 |
| 08-transfer-calculator | 转账双边记账 / 公式 / 全局 Toast | `9729ad4` | 实现 `e5204b2` / `da4c66a` |
| 09-form-validation-ux | 三套表单双重校验 | `ef71ee4` | v0.06.3 收尾批 |
| 10-pc-dashboard-refactor | 三栏看板 / 1440px 栅格 | `ef71ee4` | 同上 |
| 28-v012-multiuser-import | 多用户 JWT / 数据隔离 / 导入 | `e77dfd0` | 架构级改造；补丁 `b20dbb4` |
| 29-v0121-import-auth-polish | 导入收敛 / 注册安全 / 401 统一 | `6dedef0` | — |

## 2 阶段二 · 核心业务与排雷（Prompt 11–27、30–45）

| Prompt | 功能模块 | 首次入库 commit | 备注 |
| --- | --- | --- | --- |
| 11-notification-center | 通知中心 / 发布台 | `ef71ee4` | — |
| 12-geek-interactions | 极客交互 / 快捷键 / Toast 兜底 | `ef71ee4` | — |
| 13-white-screen-fix | 白屏紧急修复（DOM 未闭合） | `d00d6d2` | 实现与快照同批 |
| 14-notification-and-csv-fix | 通知去黑 / CSV 日期列 | `e807457` | 与 15 同批 |
| **15-ai-quick-record** | **AI 一句话记账** | `e807457` | 实现 `e807457`；封版 `cc3fad9`；三条核心迭代之一 |
| **16-ai-intent-reimbursement** | **AI 意图路由 / 报销闭环** | `9e6aed4` | 后端 `a5b34d4` 在前、前端 `9e6aed4` 补快照 |
| 17-ui-skeleton | 全站 5:5 骨架 / 我的页卡片 | `9c6cd0e` | — |
| 18-assets-trash-calendar | 资产页重构 / 回收站 / 日历 | `e4c3290` | — |
| 19-bill-feed-assets-fab | 账单流统一 / 悬浮球 / Tooltip 源头 | `7ce8308` | — |
| 20-v010-full-refactor | SSE 流式 / PWA 骨架 / 气泡 | `9b2930c` | — |
| 21-image-receipt-album | 截图记账闭环 / 相册双删 | `304b12a` | 三条核心迭代之一（截图族起点） |
| 21-v0111-pwa-access-notify | 窗口控制 / 图片快记 / 访问密码 | `91da268` | 与 21 同号不同版本 |
| 22-v0113-admin-gate-trend-announce | 后台闸门 / 三线趋势 / 版本公告 | `1e0e52a` | — |
| **23-v0114-chart-ai-memory** | **置信度 / Few-Shot 记忆库 / 串行上传** | `6881bc1` | 记忆库起点；三条核心迭代之一 |
| **24-v0115-ai-precision-feedback** | **AI 精准识别 / 多轮覆盖 / 纠错中心** | `9e8593e` | 纠错 Few-Shot 强化；三条核心迭代之一 |
| 25-v0116-account-batch-ui | 账户编辑 / 跨账户纠错 / 批量 | `eb8f906` | — |
| 26-v0117-ui-notify | 完整表单纠错 / Ctrl 批量 | `b63d3a6` | 修复 `b2a7311` |
| 27-v0118-search-popover | 全局搜索浮窗 / 余额卡渐变 | `561bab4` | — |
| 30-v0122-account-security-settings | 账号安全 / 设置中心 | `a703b4f` | — |
| 31-v0123-security-debt-icons | 强密码 / 借贷强化 / 图标库 | `d12c280` | — |
| 32-v0124-ui-remediation | UI 遗漏整改 | `6a715b2` | — |
| 33-v0125-password-modal-icon-uid | 密码弹窗 / 图标选择器 / UID | `0284de0` | — |
| 34-v0126-handoff-icons-profile | HANDOFF 瘦身 / 侧栏头像 | `c28b265` | — |
| 35-v0127-icons-profile-dialog | SVG 图标 / 个人中心大弹窗 | `5537f49` | — |
| 36-v0130-interaction-category-charts | 可视化分类网格 / 图表看板 | `bfb2442` | — |
| 37-v0131-category-isolation-and-color | 分类隔离 / 语义色 / T05 双清单 | `3d7bb6c` | 实现 `28f00c7` / `fe4f7b8` |
| 38-v0132-frontend-experience | 流水折叠 / 页面动效 / 数字滚动 | `3d7bb6c` | 实现 `e96dec0` / `58166e8` |
| 39-v0133-investment | 投资账户体系 / 双视图 / `invest_buy` | `67644ab` | 实现同批 |
| 40-v0134-email-and-search | 邮箱验证码 / 东财搜索代理 | `16bff13` | 补丁 `ea8cc63` |
| 41-v0135-auth-and-ui | 注册强校验 / 登录页磨砂 | `3d63e8d` | — |
| 42-v0136-brand-avatar-logo | 品牌化 / 头像 Lightbox / Logo | `56ad1ee` | — |
| 43-v0137-security-sidebar-pwa | 报销越权修复 / 侧栏 / PWA 图标 | `bedcd2a` | 安全红线原文见 `prompts/README.md` |
| 44-v0137-mobile-cloudsync-pwa | 移动响应式 / 云同步强刷 / PWA 全屏 | `02c47c1` | — |
| 45-v0138-mobile-debt-reimburse | 真机安全区 / 借贷报销闭环 / SW 缓存 | `d12d0a1` | — |

## 3 阶段三 · 精度冲刺与交付（Prompt 46–56）

| Prompt | 功能模块 | 首次入库 commit | 备注 |
| --- | --- | --- | --- |
| 46-v015-multiagent-parallel | v0.15 四 Agent 并行分工 | `0318930` | 实现主提交 `47b50ec` |
| 47-v0152-entity-icons | 账户/分类图标体系 | `9c92c9c` | 实现 `2d34144` |
| 48-v0152-mobile-interaction | 账户详情全屏二级页 / 导航栈 | `9c92c9c` | 实现 `587e65e` |
| **49-v0152-text-accuracy** | **文本识别召回 / 置信度校准** | `9c92c9c` | 实现 `7c5e4f5`；准确率数据见技术报告 §4.2 |
| **50-v0152-vision-accuracy** | **图像识别扩样本 / 去重 / 压缩一致** | `9c92c9c` | 实现 `48a0e5e` + `12467c0`；准确率数据见技术报告 §4.1 |
| 51-v0153-kline-fix | K 线副图刻度修复 | `a809129` | 实现 `8dab683` |
| 52-final-review | 只读终审 Agent | `a809129` | 脱敏提交 `f702a1f` |
| 53-demo-seed | 演示数据种子 | `a809129` | 脱敏 `f702a1f` |
| 54-demo-seed-v2 | 演示数据补新分类 | `197ceb5` | 脱敏 `f702a1f` |
| 55-theme-sync-login-devices | 主题跨设备 / 登录设备 | `adadcfb` | — |
| 56-v01627-currency-mobile-nav | 多币种 / 手机导航收口 | `df065da` | — |

---

## 4 三个 > 10000 行大提交说明（版本合并实现，非单功能）

以下三个提交按 `git log --numstat` 统计新增+删除行数均 > 10000 行。经核对 `git show --stat`，它们是**多文件、多模块的版本合并实现**（含整文件重排/格式化导致的海量 diff），不是单一功能的一次性新增；此处如实标注，不拆分、不改写历史。

| Commit | 行数（增+删） | 版本 | 性质与模块 |
| --- | --- | --- | --- |
| `d776e49` | **43,954**（+22,019 / −21,935） | v0.16.34.1 | `fix(web)` 预算双源同步（写 `/api/budgets`、读 `/api/budgets/status`）+ 账单分组行对比度；主体是 `static/script.js` 43,746 行整文件重排（格式化/换行归一），功能改动仅 `app.py` 2 行、`ui-v032.css` 22 行等少量行。**版本合并实现**。 |
| `9b0749c` | **37,003**（+18,855 / −18,148） | v0.16.34 | `feat(web)` 商业级 UI 统一层接入（新增 `static/ui-v032.css` 622 行）+ 对比度/热区/深色同步 + 版本四处 bump；`app.py`、`templates/index.html`、`templates/admin.html` 整文件行尾/格式归一产生大 diff。**版本合并实现**。 |
| `55f0d98` | **10,112** | v0.16.32 | `fix(v0.16.32)` 余额卡币种口径显式化 + 清债；绝大多数行数来自首次纳入 `design/zhangxiaoyou-3d/` 与 `design/zhangxiaoyou-3d-v2/` 两个吉祥物 3D 设计稿目录（viewer.js 3,842 + viewer-v2.js 4,066 及模型/字体二进制），业务改动仅 `app.py` 2 行。**版本合并实现（设计资产入库）**。 |

> 判读提示：`d776e49` / `9b0749c` 的海量 diff 以**整文件格式化重排**为主，评估「实际改动量」时应看 `git show --word-diff` 或按文件过滤，不应把 4 万行当作 4 万行新逻辑；`55f0d98` 则是**新增设计资源目录**导致，属于资产入库而非业务膨胀。

---

## 5 反向速查（功能模块 → Prompt / Commit）

| 功能模块 | Prompt | 关键 commit |
| --- | --- | --- |
| 一句话记账 | 15 | `e807457` → `cc3fad9` |
| AI 意图路由 / 报销 | 16 | `a5b34d4` → `9e6aed4` |
| 截图记账闭环 | 21 | `304b12a` |
| 置信度 + Few-Shot 记忆库 | 23、24 | `6881bc1` → `9e8593e` |
| 多用户隔离 | 28、29、37、43 | `e77dfd0` → `28f00c7` → `bedcd2a` |
| 投资体系 | 39 | `67644ab` |
| v0.15 并行精度冲刺 | 46、49、50 | `47b50ec` → `7c5e4f5` / `48a0e5e` / `12467c0` |
| UI 统一层 / 手机端重构 | 56、v0.16.34 系列 | `df065da` → `9b0749c`（大提交） |
| 预算双源同步 | —（v0.16.34.1 快照） | `d776e49`（大提交） |
| 吉祥物 3D 设计资产 | —（design/ 目录） | `55f0d98`（大提交） |
