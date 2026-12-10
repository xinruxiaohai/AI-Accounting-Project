# 56 · v0.16.27 多币种 + 收益历史 + 手机端收口

## 需求背景

用户在同一天连续提出六类需求：多币种账户（默认人民币，另支持欧元/日元/美元/韩元/卢布/英镑，其他法定货币也可加）、投资收益按真实历史区间展示、我的页顶部显示账户信息与 UID、手机端幽灵拖动/加号语义/记账全屏三项修复、资产页点账户跳独立页面、底栏第二位日历第三位资产。约束：桌面端与手机端布局必须分开，桌面零回归。

## 核心 Prompt（主控定契约）

- 多币种：金额存原币不换算入库；`netWorth` 必须是换算后人民币口径；汇率走 Frankfurter 免费源，失败降级不阻断记账。
- 收益历史：服务端 `holdings_daily_snapshot` 每日快照 + `GET /api/invest/return-series?days=7|30|365`，`periodPl/periodPlPct` 直接使用服务端值；首日 `insufficient` 如实显示「已有 N/M 天」，禁止显示 ¥0.00。
- 手机端：幽灵只保留 left/top 一个坐标系；加号仅在 `body.mascot-off` 出现且展开与电脑端相同的四入口；记账改全屏 sheet，不改表单 DOM。
- 2.4 资产页账户详情：复用 v0.15.2 `.assets-right` 全屏栈，不复制 DOM；真正拦截点是 `account-manager-v024.js:882` 的 document 捕获。
- 2.5 底栏：首页/日历/资产/图表/我的；日历面板单节点搬运（id 不变），桌面归位。

## 方案简述

后端 `database.py` 幂等加 `currency` 列 + `exchange_rates` 表 + 快照表；`exchange_service.py` 封装外部汇率；前端新增 `currency-v027.js/.css`、`profile-hero-v027.js/.css`、`mobile-nav-v027.js`、`calendar-page-v027.css`、`account-detail-v027.css`，避免大改 `script.js`。`script.js` 仅 `PAGE_TITLES` 一行 + 扇面 44px 几何 + `mascotClamp` 展开态判定。

## 踩坑结论

1. `account-manager-v024.js` 在 document 捕获阶段 stopPropagation，导致账户行点击永远到不了 `selectAccount`；新脚本必须在 window 捕获先拦。
2. 日历面板不能复制 DOM，否则农历/热力两套状态失同步；单节点搬运 + 跨断点归位是唯一安全解。
3. `mascotClamp` 无条件乘 1.05 会让收起态右侧多让 3px；只有 `is-open` 才预留。
4. 四入口热区从 36 提到 44 时，扇面弦长与整簇平移夹边必须同步改，否则贴边时按钮互相重叠。
5. 正式发版必须同步 `APP_VERSION_FALLBACK` / `ASSET_VERSION` / `CACHE_NAME` / 模板 `?v=` / SW 字面量五处，否则 PWA 吃旧缓存。
