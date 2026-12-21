# 52 · v0.15.3 发布前只读终审清单

> 执行方式：只读审查 + 截图汇报，禁止修改代码或配置。
> 公开说明：本快照已移除真实主机、账号口令、令牌文件、个人设备路径与内部哈希基线；使用占位符描述环境。

## 〇、绝对红线（违反即视为失败）

| 禁止 | 说明 |
|---|---|
| 修改项目内任何文件 | 禁止编辑、删除、移动仓库内任何文件（含文档、静态资源、模板） |
| git 写操作 | 禁止 `add` / `commit` / `push` / `checkout` / `restore` / `reset` / `stash` / `branch -f`；只允许 `status` / `diff` / `log` / `show` 等只读命令 |
| 改数据库 | 禁止写 `records.db`、禁止任何 `ALTER` / `INSERT` / `UPDATE` / `DELETE`；起服务必须用 `ZHZ_SQLITE_PATH` 指向临时副本 |
| 部署环境变更 | 禁止 `systemctl restart`、禁止上传部署、禁止改部署环境配置；只允许只读探测 |
| 自行修复 | 发现缺陷只记录，不修复，不改代码、配置或参数 |

**唯一允许写入的位置**：`temp/final-review/`（报告、脚本、隔离库副本、截图）。

## 一、审查环境

| 项 | 值 |
|---|---|
| 项目根 | 当前仓库根目录 |
| 主库 | `records.db`，测前测后校验值必须一致 |
| 部署主机 | `<DEPLOY_HOST>`，应用目录 `<APP_DIR>`，服务名 `<SERVICE_NAME>` |
| 部署端口 | Gunicorn `127.0.0.1:5000`，Nginx 反代 80（不是 8000） |
| SSH 私钥 | `<SSH_KEY_PATH>`（仅本地保存，不随包分发），首次连接需确认主机指纹 |
| 产物目录 | `temp/final-review/`（报告 + 截图，唯一可写） |
| 隔离服务 | 由审查者启动，设置 `ZHZ_SQLITE_PATH` 指向临时副本，使用独立端口 |
| 浏览器 | Edge 无头模式，先确认 `--headless` 可用；视口按下方清单设置 |

**测试账号**：通过环境变量 `<TEST_USER>` / `<TEST_PASSWORD>` 提供专用测试账号；不调用 `/register` 创建随机账号，不在脚本中写死口令或 JWT。

## 二、审查清单 A · 静态一致性（只读 grep / git）

1. **版本串一致性**：以下必须指向同一个版本号，逐处报出实际值与不一致项：
   - `app.py` 的 `APP_VERSION_FALLBACK`
   - `static/service-worker.js` 的 `CACHE_NAME` 与 `ASSET_VERSION`
   - `templates/index.html` 的 `?v=` 数量
   - `static/manifest.json`
   - `docker-compose.yml`
2. **模板签名完整性**（缺一个即为文件被覆盖事故）：`templates/index.html` 必须同时包含 `mobile-stack-v0152`、`biz-v0151-root`、`entity-icons-v0152`、`v0151-theme.css` 四个签名。
3. **实体图标资源**：`static/icons/entity/account/*.svg` 与 `category/*.svg` 的数量；坏文件判定 = 不以 `<svg` 开头 / 无 `viewBox` / 超过 8KB。
4. **品牌图标数量**：`static/icons/brand-*.svg` 应为 8 个。
5. **秘密泄露**：项目内（排除 venv / .git / temp）扫描硬编码 API Key、密码、`sk-`、`.env` 内容；确认 `.env` 未被 git 跟踪。报告只写文件与行号，不复制真实密钥。
6. **管理员信息泄露（安全项，最高优先）**：用户端 `templates/index.html` 与 `static/*.js` 中是否仍出现“权限管理”——用户端不得展示管理员相关内容。
7. **数据库红线**：全项目搜索 `Base.metadata.create_all`，应为 0 命中（venv 除外）。
8. **迁移备份路径硬编码**：`database.py` 的 `MIGRATION_BACKUP_DIR` 是否仍写死 Windows 路径（Linux 部署会失效，属已知坑）。
9. **未提交改动**：`git status --short` 与 `git diff --stat` 全量清单（只报告，不处理、不回滚）。

## 三、审查清单 B · 真实浏览器（隔离库，只读验收）

起隔离服务（`ZHZ_SQLITE_PATH` 指向临时副本），Edge `--headless` + CDP，注入专用测试账号的登录态，双视口 **390×844（dsf 2）** 与 **1440×900** 截图。

| 检查项 | 判定标准 |
|---|---|
| 五个主页面 | 首页 / 账单 / 资产 / 图表 / 我的 均能渲染，无空白页 |
| 设置页 · 外观模式 | 亮/暗 × 主题色可切，至少 2 张代表图（暗色 + 任一彩色主题） |
| 设置页 · 权限管理 | 用户端不存在“权限管理”Tab 或面板 |
| 设置弹窗定尺 | 切换 2 个以上 Tab，弹窗外框 `getBoundingClientRect().height` 差值 = 0 |
| 记账弹窗分类 | 一级网格 ≥20 个可见；某个一级的二级菜单展开后每项带图标 |
| 账户图标 | 微信为绿色双气泡 `#07c160`、支付宝为蓝色方块 `#1677ff`，非线稿兜底 |
| 移动端二级页 | 点账户后 `.assets-right` 的 rect = `{0,0,390,844}`（±1）且 `position:fixed`；`history.back()` 后恢复 |
| K 线 · 基金 005827 | 日线打开后底部不得出现 `0 / 0.5 / 1` 刻度，`getOption().yAxis.length === 1` |
| K 线 · ETF 510300 | `yAxis.length === 2`、`yAxis[1].axisLabel.show === false`，成交量柱肉眼可见 |
| 全局断言 | console error = 0；`/static/*` 404 = 0；双视口横向溢出 = 0 |

## 四、审查清单 C · 部署环境只读探测

全部只读，不得重启、不得部署：

| 探测 | 期望 |
|---|---|
| `curl -fsS https://<DEPLOY_HOST>/api/version` | 返回当前版本号（与本地一致） |
| `/static/mobile-stack-v0152.js` | 200 |
| `/static/icons/entity/account/wechat.svg` | 200 |
| `/api/biz/monthly-settlement` | 401（路由存在、鉴权正常，不是 404） |
| `/api/invest/kline` | 401 |
| `systemctl is-active <SERVICE_NAME>` | `active` |

## 五、输出物

1. **报告**：`temp/final-review/REPORT-<日期>.md`
   - 结论表：每项 PASS / FAIL / 未测 + 证据（命令输出、断言数字、截图文件名）
   - 阻断级问题单列（页面白屏、图标 404、管理员信息泄露、K 线刻度错乱等）
   - 主库校验值测前测后各一次（必须相同）
   - 一句话总裁决：`可发版` / `有条件发版` / `不可发版`
2. **截图**：`temp/final-review/shots/`，命名 `{mobile|desktop}-{序号}-{页面}.png`
3. **回报给用户**：报告路径 + 总裁决 + 阻断项数量 + 阻断项一句话摘要

## 六、遇到这些情况要照实记录，不要自作判断

- **工作区有未提交改动**（其他并行任务在跑）→ 记录为“审查时快照”，注明改动文件清单，不判定为失败、不回滚。
- **隔离服务起不来** → 记录环境错误与已尝试步骤；仍失败则该项记“未测”并写明原因。
- **CDP 连不上** → 检查浏览器启动参数与版本；服务、浏览器与 Node 脚本尽量在同一次 shell 调用中收尾。
- **某接口 5xx** → 记录状态码与响应体前 200 字符，不尝试修复。

## 复盘结论

1. **终审只读**：不改代码、不改数据库、不改配置，发现问题只记录；唯一可写目录是隔离的 `temp/final-review/`。
2. 审查按「静态一致性（版本四处同步 / 模板签名 / 资源）→ 真实浏览器（隔离库副本）→ 部署环境只读探测」三段式推进，避免在共享环境产生副作用。
3. 测试账号与口令通过环境变量注入，不在脚本里写死，也不调用 `/register` 造随机账号。
