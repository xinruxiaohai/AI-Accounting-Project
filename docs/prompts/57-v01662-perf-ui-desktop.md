# 57 · v0.16.58–62 前端观感修复 + 切页性能优化 + 比赛材料与 Windows 原生封装

## 需求背景

用户在真实使用中连续反馈三类问题：

1. **手机端转账页有大块莫名空隙**：记账弹窗切到「转账」后，金额/备注与下方快捷选项之间空出一大片，键盘和内容脱节；此前一版直接删规则反而让空隙更大。
2. **手机端搜索背景模糊只覆盖一个椭圆**：搜索浮层虽然是全屏矩形，但毛玻璃只出现在中间椭圆区域，四角没有模糊。
3. **电脑端切换页面「卡卡的」**：首页 ↔ 账单 ↔ 图表 ↔ 设置来回切时能明显感到停顿，尤其账单页有上千条记录时。

随后用户要求把改动彻底改好并做视觉验证、继续优化卡顿与代码，再按比赛要求处理材料、封装一个原生 Windows exe（前端界面必须和桌面网页一模一样），并给出录屏素材收集建议。

## 核心 Prompt（要点摘录，非逐字原文）

- 空隙：「这个转账页面有莫名其妙的空隙，修一下。修完先截图对比，不要用删规则的方式把空隙变大。」
- 搜索模糊：「手机端搜索功能装了背景模糊，为什么模糊的范围不是整个界面而只有一个椭圆部分？要整屏毛玻璃。」
- 切页卡顿：「我现在使用电脑切换总会卡卡的，优化一下。先定位是哪一步在强制同步布局，不要凭感觉改。」
- 比赛与封装：「把改动完全改好并视觉验证 → 再优化卡顿与代码 → 按比赛要求处理 → 封装 exe（原生应用，前端界面和电脑端网页一模一样）→ 写录屏素材收集建议；开启团队模式，不断校验，力求完美。」

硬约束：

- 只改渲染与样式层，不改业务语义、余额联动与用户隔离；
- 所有视觉修复必须过 390×844 / 360×640 / 430×932 视口截图与 `qa-mobile-01662.py` 断言；
- 切页优化必须给出优化前后的长任务 / 强制布局数据对比，功能回归（账单/图表/日历/设置/资产）全 PASS；
- 桌面封装必须包含全部根模块与 13 个蓝图，窗口加载同一套 `templates/static`，不复制第二套界面。

## 方案简述

1. **转账空隙**：`static/action-controls.css` 手机端 `@media (max-width: 768px)` 下，`#record-modal[data-type="transfer"] #record-form` 由松散堆叠改为 `align-content: space-between`，并清掉 `#note-col` 的顶部外边距；对比 space-between / space-evenly / stretch / 卡片撑高等 4 种变体后选定，四段（账户→转入账户→备注/金额→选项→键盘）间距均匀，expense/income/debt 不受影响。
2. **整屏搜索模糊**：根因是 `mobile-glass-v036.css` 与 `action-controls.css` 里 `html[data-glass="liquid"] .topbar-search` 带了 `border-radius:999px !important` 与 44% 半透明底，覆盖了全屏浮层规则。新增更具体的 `html[data-glass="liquid"] body > .topbar-search.is-open`：`border-radius:0 !important`、`background: color-mix(in srgb, var(--surface) 72%, transparent) !important`、`backdrop-filter: blur(22px) saturate(160%) !important`，四角全屏生效。
3. **切页卡顿**（`static/script.js` 等）：
   - `switchPage()` 把 `.main/.content` 的 `scrollTop=0` 移到 `.page` active 切换**之前**，避免隐藏页写入触发整页同步布局；
   - `playPageEnterAnimation()` 仅在「切到当前已激活页」时才读 `offsetWidth` 强制回流；
   - 账单表格/卡片按当前断点互斥生成与挂载，切页时按 `[sig, limit, collapse, batchKey, m/d]` 命中缓存直接返回；`buildBillsTree()` 用 HTML 签名避免重复写 `innerHTML`；跨 768px 断点监听 `matchMedia` 重置缓存；
   - `mascotUpdateYield` 改 `mascotUpdateYieldSoon()`（rAF + setTimeout 0），避免在切页同一任务尾部读几何；
   - `calendar-lunar-v026.js` 的 `decorate()` 拆成「纯写建节点 → 纯读量几何 → 纯写摆放」三遍，并缓存测量结果；900ms 轮询先判网格可见再查询；
   - `fix-dates-v036.js` 的 `MutationObserver` 只处理新增节点与含 `undefined` 的文本变更，去掉定时全量扫描；
   - `charts-v013.js` 增加 `renderSignature()`，图表页二次进入且签名未变时只 `resizeChartsAll()`，不重建 ECharts 实例；
   - `subscription-v024.js` 切页检查节流到 45 秒。
4. **后端配套**（v0.16.61 已上线）：SQLite `WAL` + `synchronous=NORMAL` + `busy_timeout` + `idx_records_user_date` 复合索引；新增 `GET /api/records/meta?ids=...` 一次批量返回标签/分期/退款，替代前端逐条 3 请求；`app.py` 写后缓存失效增加只读/鉴权 POST 白名单。
5. **比赛材料与封装**：同步 v0.16.58–62 改动回主仓库并补齐细粒度提交与 Tag；更新 README / 提交材料对照 / 技术报告 PDF 中的版本与数字；`Release/Windows/build_windows.py` 改为自动收集根目录全部 `*.py` 并显式声明动态导入，重出单目录原生 exe（pywebview + WebView2，加载同一套模板与静态资源）。

## 踩坑结论

1. **隐藏元素上写 `scrollTop` 也会强制同步布局**：切页时先隐藏/显示再写 `scrollTop=0`，等于让浏览器对 6000 节点账单表立刻结算一次布局（≈50ms）；把滚动复位挪到切换之前即可避免。
2. **`void el.offsetWidth` 是切页长任务的常客**：只在真正需要重播动画（目标页本来已激活）时才读它；无条件读会让每次切页多一次强制回流。
3. **删除 CSS 规则不等于消除空隙**：旧版直接删掉 `#note-col` 的间距规则，结果 flex/grid 剩余空间被重新分配，空洞更大；正确做法是显式声明容器对齐方式（`align-content: space-between`）并统一各段外边距。
4. **液态玻璃的 `!important` 会跨文件污染**：`mobile-glass-v036.css` 把 `.topbar-search` 的圆角写成 `999px !important`，搜索浮层打开时仍继承该圆角；修复必须用更高特异性选择器覆盖，而不是删旧规则（会影响收起态搜索框）。
5. **`content-visibility: auto` 对表格行/表体无效**：实测无法打断长任务；真正有效的是「只渲染当前端 + 缓存命中不重建 + 延后吉祥物采样」。
6. **桌面封装不能只列 9 个根模块**：v0.16.41 之后新增的 13 个蓝图与 `auth_guard.py` / `admin_guard.py` / `ai_media.py` 等若不在 staging 列表里，exe 启动即 ImportError 或缺路由；改为自动收集根目录 `*.py` 并显式 hidden-import 全部根模块。
7. **比赛材料里的数字必须可复核**：提交数、Tag 数、Prompt 快照数、回归项数、线上版本与账单数，写进文档前都要用 `git rev-list --count`、`git tag | wc -l`、`pytest`、`/api/version` 实测一遍；文档提交本身也会改变提交数，需在最后一步统一核对。
