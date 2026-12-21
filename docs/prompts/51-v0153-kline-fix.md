# 51 · v0.15.3 K 线副图轴与 dataZoom 渲染异常修复

> 交付对象：投资 K 线模块负责人。
> 公开说明：本快照已把个人设备路径、测试凭据与内部临时文件位置替换为相对路径或占位符。

## 〇、开工前确认

本轮只修 K 线图渲染异常：副图成交量轴串刻度、dataZoom 与副图重叠。产出只涉及 `static/invest-v0133.js` 与 `static/invest-kline-v0143.css`。不要顺手改分类、主题、权限管理或品牌图标。

## 一、必读

| 文件 | 作用 |
|---|---|
| `docs/项目大脑.md` | 工程约定、测试隔离与已知坑 |
| `static/invest-v0133.js` | K 线全部前端逻辑 |
| `static/invest-kline-v0143.css` | K 线弹窗样式 |
| `invest_eastmoney.py` | 行情抓取（`fetch_kline`） |
| `invest_mock.py` | 降级模拟曲线（`synthetic_kline`） |

## 二、根因（已实证，不要重复排查）

用户截图：基金「易方达蓝筹精选混合 005827」K 线弹窗，主图价格轴正常，底部却出现 `0 / 0.5 / 1` 三个刻度，成交量柱不可见，底部有一个蓝色大矩形。用户描述是“偶尔”出现。

**这不是偶发渲染 bug，而是「基金没有成交量」造成的确定性结果：**

1. 场外基金走的是净值曲线聚合，不是股票 K 线接口 → `invest_eastmoney.py` 的 `_aggregate_fund_nav()`，返回的每个 point 中 `volume` 恒为 0，`source` 为 `"eastmoney-fund"`。
2. 前端 `static/invest-v0133.js` 的 `investKlineOption(points)` **无条件**渲染成交量副图：
   - `grid[1]` 固定 `height: 54`、`bottom: 66` → 没有成交量也占着 54px，主图被压；
   - `yAxis[1]` 带 `scale: true`；
   - `series` 里的 `bar` 使用 `volumes`，而 `volumes` 由 `investKlineNum(point.volume)` 得来，全为 0。
3. **全 0 数据 + `scale:true` → ECharts 自动把 min/max 算成 0~1，刻度就是 `0 / 0.5 / 1`。**
4. 柱子高度 0 → 肉眼看是“没有成交量”；`dataZoom` slider 的 `fillerColor: rgba(67,56,202,0.12)` 在副图占位被压到时表现为底部那块蓝矩形。
5. 为什么“偶尔”：**股票 / ETF 有真实成交量 → 正常；场外基金 volume 恒 0 → 异常**。同一份代码在不同标的上表现不同，不是随机。

## 三、白名单（越界即停）

**允许修改：**

| 路径 | 范围 |
|---|---|
| `static/invest-v0133.js` | 仅 K 线段：`investKlineNum`、`investKlinePriceText`、`investKlineVolumeText`、`investKlineRender`、`investKlineOption`；其余不碰 |
| `static/invest-kline-v0143.css` | 仅 `.ik-chart-wrap` / `#invest-kline-chart` 相关；可追加，不要改弹窗骨架 |
| `app.py` | 仅当 `/api/invest/kline` 返回结构确实缺字段时才改；优先在前端解决 |
| `invest_eastmoney.py` | 仅当需要给基金响应加 `has_volume: false` 标识时才改 `_aggregate_fund_nav` 或 `fetch_kline` 的返回体；不改抓取逻辑、不新增请求 |

**禁止：**

- `templates/index.html`、`static/v0151-theme.css`（其他任务占用）；
- `static/script.js` 的分类图标区；
- `static/auth-v012.js`、`database.py`、`ai_service.py`、`static/style.css`；
- 版本号（`APP_VERSION_FALLBACK` / `?v=` / `CACHE_NAME` / `ASSET_VERSION`）；
- `manifest.json`、`service-worker.js`；不执行批量暂存。

## 四、修复要求

### 1）无成交量时必须“整块隐藏副图”，而不是只隐藏柱子

当 `points` 全部 `volume <= 0`（或响应 `source === "eastmoney-fund"`）时：

- 只渲染**一个 grid**：`{ left: 62, right: 18, top: 24, bottom: 56 }`（不写死 height，让它自适应容器）；
- 不生成 `xAxis[1]`、`yAxis[1]`、成交量 `bar` series（数组长度各为 1 / 2 即可）；
- `dataZoom` 的 `xAxisIndex` 改为 `[0]`；
- tooltip 的“成交量”行自动省略（`investKlineVolumeText(0)` 返回 `—` 可保留，但整行不显示更好）。

### 2）有成交量时：刻度必须关闭，绝不出现 0/0.5/1

- `yAxis[1]` 增加 `min: 0`；`axisLabel.show: false`、`splitLine.show: false`（副图不印数字）；
- `grid[1]` 改为相对高度（如 `height: "18%"`）+ `bottom: 62`，与主图 `height: "58%"` 拉开，不允许副图压住主图或被 dataZoom 压住。

### 3）dataZoom 固定在底部，不叠在任何图上

- slider `bottom: 10, height: 18`；
- `inside` 与 `slider` 的 `xAxisIndex` 必须与实际渲染的 xAxis 数量一致（1 个就 `[0]`，2 个才 `[0,1]`）；
- 容器 `#invest-kline-chart` 建议给固定高度（如 320px），CSS 写在 `static/invest-kline-v0143.css`。

### 4）横轴拥挤与边界

- 数据点 >180 时 `xAxis.axisLabel.interval` 自适应（保留现有 `rotate: 42` + `hideOverlap: true`）；
- 边界三态都要不崩、不出现 0 刻度：
  - 空数据（`points.length === 0`）→ 走既有 `investKlineShowState("empty", ...)`；
  - 单点（1 根）→ 不崩、不出现 min==max 的空白；
  - 停牌 / 净值无波动（open=close=high=low 全部相同）→ 主图 yAxis 因 `scale:true` 会算成 min==max，需要给 `min`/`max` 加 ±0.5% 的 padding。

## 五、验收（必须交数字 + 截图，不许只写“已修复”）

1. 基金 005827 日线（`klt=101`）打开 K 线：
   - `chart.getOption().yAxis.length === 1`、`series.length === 1`、`grid.length === 1`；
   - 截图中不存在 `0 / 0.5 / 1` 三个刻度（用 OCR 或目视 + 断言 option 里无第二个 yAxis 双证）。
2. 股票/ETF（任一有成交量的标的，如 `510300`）日线：
   - `yAxis.length === 2` 且 `yAxis[1].axisLabel.show === false`；
   - 成交量柱 `series[1].data` 存在非 0 值，柱子肉眼可见。
3. 日 / 周 / 月三周期各切一次，零 console error、零 404。
4. 边界三态（空数据 / 单点 / 停牌）各跑一次，无异常抛出、无 0 刻度。
5. dataZoom 拖到中段再拖到最右，副图与 slider 不重叠（用 `getBoundingClientRect()` 断言 `grid[1]` 底部 < slider 顶部）。

**截图（至少 3 张，放 `temp/invest-kline/shots/`）：**

| 文件名 | 内容 |
|---|---|
| `01-fund-005827-day.png` | 基金日线，底部无 0/0.5/1，主图占满高度 |
| `02-etf-510300-day.png` | ETF 日线，成交量柱可见、副图无数字 |
| `03-fund-zoom-mid.png` | 基金日线 dataZoom 拖到中段，验证不重叠 |

## 六、环境说明

- 使用项目虚拟环境的 Python 3.12+；任何 Python 进程 `import app` 前必须先设 `ZHZ_SQLITE_PATH`，否则 `init_db()` 会重写主库。
- 隔离服务与浏览器测试脚本尽量在同一次 shell 调用中启动与收尾，避免子进程被回收。
- 浏览器使用 Edge 无头模式时，先确认当前版本支持 `--headless`；CDP 连接、登录注入与 localStorage 键名以仓库现有测试脚本为准，不写死账号令牌。
- 登录态通过环境变量 `<TEST_USER>` / `<TEST_PASSWORD>` 获取；不提交令牌、用户信息或截图。

## 七、红线

- 不改表结构、不改后台业务路由、不碰 `script.js` / `index.html` / `v0151-theme.css`、不 bump 版本号；
- 测试产物全放 `temp/invest-kline/`；
- 不调用公开注册接口创建随机账号；使用隔离库 + teardown，主库校验值测前测后一致；
- 不要用 AI 生成的假 K 线图凑验收，必须走真实接口（`/api/invest/kline`）+ 真实浏览器截图。

## 八、交付

文件清单（改动文件 + 行数）、根因复述一句（证明自己验证过，不是照抄）、5 项断言逐条结果、3 张截图路径、遗留风险；只提交本次相关文件，不改版本号。

提交信息：`fix(invest): v0.15.3 修复基金无成交量时副图轴 0/0.5/1 刻度与 dataZoom 重叠`

## 复盘结论

1. **"偶尔出现"往往是确定性的数据分支**：场外基金 `volume` 恒为 0，ECharts 在 `scale:true` 下把全 0 数据算成 0~1 刻度，还白占 54px 副图高度；没有成交量就不该渲染成交量副图。
2. 先实证根因（区分股票/ETF 与场外基金的数据源差异）再改，改动限定在 K 线相关函数与样式白名单内。
3. 验收必须交数字与截图，不接受"已修复"。
