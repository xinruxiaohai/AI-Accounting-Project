开发日志

版本命名规则：
格式：v[主版本].[次版本].[修订号]-[阶段标识]
主版本：目前开发期为 0；比赛最终交卷时升级为 1。
次版本：代表核心功能大迭代，固定两位数递增（01, 02...），绝不重置倒退。
修订号：可选。代表在核心功能基础上的小补丁或细节优化（01, 02...）。
阶段标识（三个全大写字母）：
1. DEV（Development）：研发版。功能正在开发、联调中。
2. TST（Testing）：测试版。功能开发完毕，正在集中测试找 Bug。
3. REL（Release）：正式版。准备交卷或发布的最终稳定版本。

打标原则：
不按每次 Commit 打标，而是按“功能里程碑”打标。完成一个完整大功能后才打一次 Tag，并同步更新交接文档与日志。

————————————————————————

v0.01-DEV 2026-10-25 项目基建与基础 CRUD
对应提交：f56bbf0 → 03f9f22

技术路径：
1. 用 winget 安装 Python 3.12.10。项目根目录建 venv，安装 Flask 3.1.3，依赖锁进 requirements.txt。
2. .gitignore 排除 venv/、__pycache__/、*.db、.env。环境、缓存、本地数据和密钥不进 Git。
3. database.py 使用内置 sqlite3。提供 get_conn()、init_db()、add_record()、list_records() 四个函数。
4. 启动时执行 CREATE TABLE IF NOT EXISTS records，建表幂等，重启不重复建表。
5. 前端使用 templates/index.html、static/style.css、static/script.js，原生 JS，不引框架。表单 POST 成功后清空输入并刷新列表。
6. 项目迁移到 <LOCAL_WORKDIR>\AI-Accounting-Project，保留 .git 历史，重建 venv。

验证：
1. 杀进程再重启，GET /api/records 数据仍在，count 不变。
2. 零新增依赖，requirements.txt 只有 flask>=3.0。

————————————————————————

v0.02-DEV 2026-10-25 文档与版本规范
对应提交：docs: complete dev log, bug tracker, and prompt snapshots

技术路径：
1. 确立功能里程碑 Tag 策略。Tag 使用 git tag -a，带打标人和说明。
2. 补齐 docs/prompts/ 三份 Prompt 快照。固定记录目标、原始 Prompt、AI 方案、验证记录、踩坑结论。
3. 新增 docs/bugs-and-solutions.md，沉淀终端切盘、Git root-commit、Python 商店占位符三个问题。
4. docs/dev-log.md 改为按里程碑分段，作为版本演进时间线。

————————————————————————

v0.03-DEV 2026-10-25 基础账本与账户余额
对应提交：feat: support income/expense with account balances → docs: add v0.03 dev log and income-accounts prompt snapshot

技术路径：
1. records 用 ALTER TABLE ADD COLUMN 增加 account 和 type。带默认值加列，老数据不丢，迁移幂等。
2. 补齐 DELETE /api/records/<id> 和 PUT /api/records/<id>。PUT 采用整条覆盖语义，避免漏传字段被静默清空。
3. GET /api/records 显式 ORDER BY id DESC，把倒序写入接口契约。
4. 新建 accounts(name 主键, balance)，预置现金、微信、支付宝、银行卡。写账目时账户不存在会自动落库。
5. 增、改、删账目都在同一个 with conn: 事务里改记录和余额。修改时先撤销旧账，再记新账。
6. GET /api/statistics 返回总收入、总支出、总余额。总余额取 SUM(accounts.balance)，允许手工修正余额。
7. 余额口径选择如实记录历史，允许负余额。界面标红提示，不做静默归零。
8. 前端引入 Bootstrap 5.3.3 CDN。增加统计卡片、表格、账户管理弹窗、账户筛选和收支分段按钮。

决策：
1. 负余额不归零。现金 -773.23 如实展示。
2. 账户筛选只重拉列表，不动统计。

————————————————————————

v0.04-DEV 2026-10-26 PC 后台与分钟级时间
对应提交：feat: support minute-level record time → docs: add v0.04 dev log and prompt snapshot

技术路径：
1. 老数据只有 YYYY-MM-DD。normalize_date() 只在读时补 00:00，库中物理值不动。
2. 新数据写入 16 位 YYYY-MM-DD HH:MM。_parse_datetime() 接受多种常见格式，秒截断到分，空值取当前时间，非法格式返回 400。
3. 前端使用 <input type="datetime-local">，默认值由服务端注入，避免时区导致空白。
4. PC 后台改为左侧 220px 深色侧边栏加右侧主区。100vh 不出整页滚动条，只有 .content 滚动。
5. 顶栏固定 64px。记账改为居中 Bootstrap Modal。弹窗关闭时统一复位表单。
6. Bootstrap 改为本地引用，放在 static/vendor/，断网可运行。
7. script.js 重写为“拉数据、渲染、事件委托”三段式。refresh() 用 Promise.all 拉统计、账户、记录。
8. 编辑复用同一个弹窗，用 editingId 区分 POST 和 PUT。hidden.bs.modal 事件里复位状态。
9. 表格行和账户行动态生成，用事件委托绑定，重渲染不丢监听。
10. 日历不额外请求接口，直接复用列表数据按日期聚合。

验证：
1. Node 加 DOM 桩跑真实接口，34 条断言通过，alert 触发 0 次。
2. Edge headless 复核真实页面，统计卡片、表格、资产页、日历均正常。

————————————————————————

v0.05-DEV 2026-10-26 二级分类与资产页
对应提交：feat: support two-level categories and grouped accounts → docs: add v0.05 dev log and prompt snapshot

技术路径：
1. 新增 categories(id, name, parent_id) 自关联表。parent_id IS NULL 表示一级分类。
2. 唯一索引建在 COALESCE(parent_id, 0) 上，保证同一父级下不重名，一级分类也能正确去重。
3. records 增加可空 category_id，同时保留 category 文本列作为显示名。改名时两处同步，旧接口和导出不受影响。
4. accounts 增加 group_name，默认“资金账户”。账户从一维列表变成“大类到账户”两层。余额仍按单账户记，大类金额前端求和。
5. 升级只用 ALTER TABLE ADD COLUMN 和 CREATE TABLE IF NOT EXISTS，不重建表。DDL 和 DML 分两个 with conn:，避免 SQLite 隐式提交破坏事务预期。
6. 启动时 _backfill_category_ids() 三步回填：登记文本分类为一级分类，按一级同名回填，再按任意层级同名兜底。
7. 记账接口仍接受纯文本 category。未知分类自动建一级分类，旧页面不改也能继续记账。
8. 新增分类接口：GET/POST /api/categories、PUT/DELETE /api/categories/<id>。
9. 账户接口返回平铺列表和大类分组，支持新增、改余额或大类、删除。
10. 删除带保护。分类下有子分类或有账目在用、账户下还有账目时返回 409 和中文原因，不做级联删除。
11. GET /api/records 增加 category_id 和 parent_id 筛选。parent_id 同时命中该一级分类和它的二级分类。
12. 前端一级分类下拉由分类表重建。有子分类时才显示二级下拉。提交时优先取二级 id，没有二级用一级 id。
13. 账户下拉用 <optgroup> 按大类分组，选项文字带当前余额。
14. 资产页按大类渲染账户卡片，点卡片选中并显示该账户专属流水。
15. 快捷记账预选当前账户。弹窗关闭时复位锁定状态。
16. 分类管理弹窗树形展示，可新增一级或二级分类。删除失败时直接显示后端原因。

验证：
1. 迁移 33 条断言、接口 47 条断言通过。
2. 前端 42 条断言通过，alert 0 次。
3. Edge headless 复核真实页面，账户卡片、日历、总余额均正常。

————————————————————————

v0.06-DEV 2026-10-26 转账、公式与 Toast

技术路径：
1. records 新增 formula、to_account、fee 三列。仍用 ALTER TABLE ADD COLUMN，老库升级不丢数据。
2. type 扩展为 expense / income / transfer。转账分类固定为“转账”，category_id 置 NULL。
3. 新增 _balance_effects()，把一笔账对余额的影响统一成“账户和变化量”列表。收入加金额，支出减金额，转账转出减金额加手续费，转入加金额。
4. 删除旧的 _signed()。新增、编辑、删除都走同一份效果表。编辑时先按旧值撤销，再按新值施加。
5. 校验集中到 _transfer_problem()。转出和转入不能同名，两个账户必须存在，余额不足拒绝。加 1e-9 容差避免浮点误差。
6. 转账要求账户必须存在。避免手滑写错账户名时凭空建新账户，导致钱对不上。
7. 余额不足只卡转账。支出仍允许负余额，延续 v0.03 的如实记录原则。
8. 后端接收 formula、to_account、fee。转账时强制分类为“转账”，category_id 置空。
9. GET /api/records?account= 同时匹配转出账户和转入账户。一笔转账在两个账户流水里都能看到。
10. 删除账户的引用检查补上 to_account。
11. _parse_formula() 只校验类型和长度，不解析算式。结果由前端算好再提交，避免两边算出不同结果。
12. 前端金额框改为文本输入。输入带运算符时实时显示结果，算不出来红字提示。保存时提交结果金额和原公式。
13. 计算用本地 math.js，不用 eval。alert() 全部换成全局 toast()，删除操作保留 confirm。
14. 转账时隐藏分类，显示转入账户和手续费。列表显示“转出到转入”和转账徽章。转账不计入总收入总支出，但改变总余额和两个账户余额。

验证：
1. 后端自测 47/47 通过，覆盖转账主流程、非法请求、公式留存、编辑删除回滚、账户保护。
2. 前端自检 52/52 通过，alert 0 次。
3. Edge headless 复核真实页面，表格、账户卡片、日历、统计卡片均正常。

————————————————————————

v0.06.2-DEV 2026-10-27 三栏看板、详情弹窗、通知中心、视觉修复

技术路径：
1. 首页改三栏看板。中栏放主卡、预算环、近 7 天分组、全部账单。右栏放日历和当日明细。
2. 顶栏用 grid 三段布局，搜索框居中。右侧放信封、主题切换、记一笔。
3. 侧栏支持汉堡折叠，宽度 76px。小于 1200px 自动收起。用户手动选择存 localStorage。
4. 主题变量拆成 :root 和 [data-theme="dark"] 两套。切换主题不闪。
5. 图标按钮统一挂 Bootstrap tooltip，悬停 0.5 秒出现。
6. 表格删除最后一列“编辑、删除”按钮列。整行可点击，支持键盘 Enter 和空格，打开详情弹窗。
7. 详情弹窗支持 Esc 关闭，Enter 进入编辑。按钮和输入框自己的 Enter 不被抢。
8. 表格设置最小宽度和响应式容器。1439px 隐藏账户列，1199px 隐藏备注列，金额始终可见。
9. 热力图透明度封顶 0.35。删除深色底白字规则，结余固定深灰，收入绿，支出红。
10. 通知中心后端新增 notifications 表，提供列表、创建、删除接口。空表时插入一条上线通知。
11. 新增上传接口 POST /api/upload。支持常见图片格式，限制 5MB，uuid 重命名存 static/uploads/。
12. 新增 /admin 发布台。支持标题计数、contenteditable 富文本、封面上传、发布时间可空、右侧列表删除。
13. 前台信封打开右侧滑出面板。通知倒序、图文混排。富文本用 DOMParser 白名单清洗后插入。未读红点打开面板后写 localStorage 已读。
14. 前端新增 recordRowHtml、accountRowHtml、listRowHtml，去掉操作列。行点击、键盘、最近记录用事件委托。
15. 修复 refresh() 调用不存在的 loadStatistics() 导致首页渲染失败。改为拉账户、记录、日历记录后统一 renderDashboard()。

验证：
1. py_compile 和 node --check 通过。
2. Edge headless 访问主要页面和接口均 200。
3. 同源 iframe 模拟点击 19 条断言全 PASS，页面 0 报错。
4. 接口自测完成通知创建、图片上传、访问图片、删除通知。

遗留：
1. ECharts 饼图和 30 天折线、悬浮球、分页、CSV 导出、PWA 尚未进入本版。
2. style.css 仍有少量旧规则，已不再被 DOM 命中，暂不影响。

————————————————————————

v0.06.3-DEV 2026-10-27 ECharts 图表、预算悬浮球、账单分页与滚动加载

技术路径：
1. ECharts 下载到 static/vendor/echarts.min.js，本地引用，不走 CDN。
2. 中栏预算卡下方增加图表面板，包含饼图和趋势图。副标题实时显示本月支出笔数和近 30 天合计。
3. monthExpenseByCategory() 按分类汇总本月支出，超过 8 类时前 7 类加“其他”。
4. dailyExpenseSeries(30) 用 shiftDateKey 补零，保证折线固定 30 个点。
5. 饼图和折线图共用 Toolbox，支持保存图片和恢复。restore 事件回灌最新数据。
6. 图表实例懒初始化。renderDashboard() 里调用 renderCharts()。切页、切主题、容器变宽都重画。
7. 右下角悬浮球展开预算面板。显示本月预算剩余、进度条、已花和上限。超支时剩余金额转红，进度条封顶 100%。
8. 全局快捷键：N 记一笔，Ctrl+K 聚焦搜索，Esc 关闭弹窗或面板。输入框内打字不抢键。
9. 账单分页支持 20、50、100、不分页。选择存 localStorage。
10. 分页模式渲染页码条，显示总笔数、当前区间和页码按钮。
11. 不分页模式先渲染 20 条。底部哨兵用 IntersectionObserver 监听，滚到底追加 20 条。滚动容器是 .content，监听用 capture。
12. 搜索或新增账单后 resetPaging() 回第一页。新账目按时间倒序在第一行，避免停在旧页以为没存上。
13. 修复侧栏折叠后图表宽度不更新。window.resize 在回流前触发，改为 ResizeObserver 加 rAF 防抖。
14. 容器宽度为 0 时跳过 resize，避免 ECharts 把画布压成 0。
15. 修复空列表显示“第 0–0 条”。renderPager 增加 total=0 分支，只显示“共 0 笔”。

验证：
1. node --check 通过。
2. Chrome headless 加 CDP 驱动 9 组脚本打真实页面。
3. 饼图 6 类，折线 30 点，Toolbox 保存图片存在。
4. 分页验证 45 条数据，默认 3 页，每页 50 变 1 页并写 localStorage。不分页从 20 到 40 到 45，无重复。
5. 悬浮球预算剩余、已花、进度条、超支红字、快捷键均通过。
6. 端到端新增一笔 1.23，首行即新账，饼图对应分类加 1.23。删除后数据和统计回到基线。
7. 1280、1024、768、390 宽度无横向溢出。图表宽度与容器一致。页面 0 报错，仅既有 favicon 404。

遗留：
1. CSV 导出、PWA、软删除、借贷、桑基图、分享长图按蓝图 Step 6 到 10 继续。
————————————————————————

v0.06.3-DEV 2026-10-27 终极补丁：PWA、CSV 导出、极客交互与系统兜底

技术路径：PWA 用根目录 manifest.json 和 service-worker.js，由 Flask 显式路由返回并声明 Service-Worker-Allowed，前端注册后导航请求走 network-first，静态资源走 stale-while-revalidate，接口与管理页不缓存；导出接口读取 sqlite3 记录后用 csv.writer 写流，首部拼接 \uFEFF BOM，前端 fetch 取 blob 触发下载，版本接口优先环境变量、否则读取 git describe，模块级缓存后注入侧栏与我的页。

交互层用原生事件完成，全局 keydown 接管 Ctrl+K 与 N，账单列表代理 contextmenu 弹自绘菜单并按视口钳位，分类与账户引入本地 Sortable.js，排序结果写入新增的 sort_order 列，接口校验同一父级后按数组下标回写；兜底部分统一封装 fetch 用 AbortController 控制 10 秒超时，online/offline 驱动顶部红绿横幅，404 由 errorhandler 分流为 JSON 或独立模板。

踩坑结论：Sortable 实例在列表重绘后必须 destroy 重建，Service Worker 注册不能挂在 window.load，CSV 的 mimetype 只写 text/csv 避免重复 charset，headless 合成拖拽不可靠，最终以接口幂等和 DOM 结构断言兜底。

v0.06.4-DEV 2026-10-27 白屏紧急修复：断网横幅未闭合

技术路径：浏览器按 HTML 容错解析后，断网横幅的 div 一直没闭合，把整个 .app 三栏布局吞成了自己的子节点；横幅是 position: fixed 且默认透明，于是页面只剩白底，控制台没有 JS 报错，只剩一条无关的 PWA meta 警告。修复为给 #net-banner 补上结束标签，让它成为 body 下的空占位节点。

排查手段：先用 curl 确认页面与静态资源均 200，再用 headless Chrome 加 CDP 读取 body 直接子节点、.app/.sidebar/.main 的几何尺寸和 canvas 宽度，发现 body 只剩 toast-stack 与 net-banner，最终定位到未闭合标签。修复后侧栏回到 232px、主区 1192px，图表 canvas 恢复 304 宽。

踩坑结论：Flask 模板能正常渲染不代表 DOM 结构正确，白屏且无 JS 报错时优先用 DOM 树和布局几何定位，而不是继续翻 JS；新增 fixed 浮层务必确认成对闭合，否则会静默吞掉整页。

————————————————————————

v0.07.0-DEV 2026-10-27 通讯录与双向借贷前端

技术路径：通讯录放在“我的”页底部，左侧联系人列表、右侧详情卡，点开时按 /api/debts?contact_id= 拉取该人的全部借贷并汇总待收/待还。记账弹窗类型增加“借贷”，复用同一套表单：切换后隐藏分类与备注，显示联系人下拉、借出/借入单选和资金账户。余额联动放在数据库事务里，借出扣减、借入增加，改金额或换账户时先回滚旧影响再套用新值，避免前端两步请求出现半成功状态。

验证：接口 18 项断言（重名 409、金额校验、按联系人/状态筛选、结清不改余额、删除借贷精确回滚、有借贷时联系人不可删）；headless 实测新增联系人、借出 30 后现金 20517→20487、删除后回到 20517，普通支出保存无回归。

v0.07.1-DEV 2026-10-27 CSV 日期、通知编辑与通讯录对齐

本版把导出 CSV 的日期列强制按文本输出，Excel 不再把它误认成数字而只显示一串井号，文件开头的 BOM 与中文编码保持不变。开发者后台补上通知编辑：点已有通知即可把标题、正文、封面与时间回填到表单，保存时走更新接口，也可以随时取消编辑。通讯录的说明文字补齐了与卡片标题一致的左内边距，通知抽屉的硬边框换成了柔和阴影。测试覆盖导出内容、更新与取消编辑、浅色与深色下的面板样式。

v0.07.2-DEV 2026-10-27 通知正文去黑

通知面板发黑的根源不在容器，而是通知正文从聊天界面粘贴时自带了深色背景和浅色文字。本版在展示层统一清掉正文及其子元素的背景色，让文字跟随主题，浅色模式下面板固定纯白底、淡边框与极轻阴影，只有深色模式才使用深灰底。遮罩透明度同时下调，浅色下几乎不压暗页面。headless 截图复核两种主题均无黑块。

v0.08-DEV 2026-10-27 AI 快记：一句话记账真实联调通过

顶栏新增「AI 快记」输入框，用户输入一句话后由后端转交智谱 GLM-4-Flash 解析成金额、类型、分类、账户、日期等字段，再复用普通记账的入库逻辑写库并联动余额。模型只负责抽字段，金额、类型、日期到本地还会再过一遍校验，分类不存在时自动建一级分类，写库失败与转账余额不足仍按原规则返回 400。密钥继续只从 .env 读取，不落日志、不进代码。

真实联调结果：「昨天打车花了30」解析出金额 30、type expense、分类交通、date 2026-10-26 00:00；POST /api/records/ai 落库 id=97，现金 10517→10487、本月支出 +30，删除后统计与余额精确回到基线。此前 401 的根因是 5000 端口残留旧 Flask 进程仍在用旧密钥，验证必须在读取新 .env 的干净进程里做。

v0.08.1-DEV 2026-10-27 AI 意图路由 + 快记弹窗 + 报销闭环

本版把 AI 从「只会记账」升级成意图路由：模型先判断一句话属于记账、借贷、添加联系人还是听不懂，再只抽该分支需要的字段，后端 /api/records/ai 按 action 分流到 add_record、create_debt（按姓名查联系人，没有就自动建，写库失败回滚）与 create_contact，听不懂返回 400「AI 无法理解您的指令」。前端删掉顶栏单行输入，改成「+ 记一笔」旁的蓝紫渐变【AI 快记】按钮，点开多行弹窗，发送时按钮转圈，成功关窗并按 action 弹对应 Toast，听不懂保留原文并提示，支持 Esc 关闭与 Ctrl+Enter 发送。报销闭环同期落地：账单详情弹窗加报销开关，开启后选报销人与金额（默认全额），可标记已报销；后端新增 PUT /api/records/<id>/reimbursement，资产页顶部实时显示待报销与已报销金额，报销变化不影响账户余额。

真实联调：四种意图全部命中，借出 20 现金 -20、借入 100 现金 +100；报销链路跑通开启 / 已报销 / 关闭并精确回基线，超额、收入账目与非 bool 参数均被拦截。踩坑：GLM-4-Flash 会把姓名里的「测试」前缀或数字当废话删掉，Prompt 必须明确「姓名原样保留」；Bootstrap 弹窗开合动画期间 hide() 会被忽略，保存后立刻关闭需补一次延时重试。

v0.09-DEV 2026-10-28 全站骨架 5:5 与「我的」页四卡统一

本版只动布局骨架，先把全站分块从 6:4 调成 5:5，左侧深色侧栏由 232px 收到 176px，刚好容纳导航与品牌文字；窗口低于 1024px 时主区自动降级单列堆叠，窄屏不再横向挤压。

「我的」页把原先占满下半屏的通讯录收成与「我的账本」同尺寸的小卡片，联系人列表与详情整体移入弹窗，按钮通过 data-bs-toggle 打开，原展开/收起逻辑随之删除；同排新增回收站占位卡，四张卡片统一内边距 22px、圆角与间距，并用 grid-auto-rows:1fr 让它们等高。

验证：无头浏览器断言侧栏 176px、首页两栏各 591px、四卡同为 246px 且无内容溢出、通讯录弹窗宽 840px 正常展开、900px 首页单列与 780px「我的」页单列均无横向滚动。

v0.09.1-DEV 2026-10-28 资产页重构 + 回收站实装 + 日历与预算细节

资产页整段重写：顶部渐变卡展示总净资产，下方小字拆出总资产（正余额账户 + 待收借出）与总负债（负余额账户 + 待还借入），再用四张小卡显示借入、借出、待报销、已报销；账户仍按大类分组，点账户后流水按日期分块，每块先给当日收/支小计再列明细。

回收站接上 records.deleted_at：DELETE 改为软删并回滚余额，新增回收站列表 / 恢复 / 彻底删除三个接口，「我的」页卡片点开弹窗，恢复会重新扣减余额，彻底删除只在软删数据上生效。预算从 window.prompt 换成 Bootstrap 弹窗（Enter 提交、Esc 关闭、非法值红框），日历用 repeat(7,minmax(0,1fr)) 锁死七列等分，今天改淡蓝高亮、年月按钮圆角、图例居中，深色模式把红绿提亮并略提透明度。

踩坑与修复：Bootstrap 弹窗动画期间 hide() 会被忽略，抽了 hideModalSafe 统一兜底；软删必须与余额回滚同事务，否则回收站里的账仍占着余额。验证：回收站全链路（软删→列表→恢复→再删→彻底删→404）与无头 UI 断言（侧栏 176px、日历七列 73px 等宽、净资产卡与四小卡、流水 3 天分组、预算弹窗 5200、回收站弹窗恢复与彻底删除）全部通过，测试后余额回基线。

补丁：用户验收提出资产页必须左右分块，遂把账户列表与流水包进 .assets-split（左 4 成、右 6 成），进入页面默认选中「现金」并直接出流水，选中卡片改为淡蓝底 + 左侧蓝色竖条，1024px 以下自动上下单列。

v0.09.2-DEV 2026-10-28 全站账单流去表格化 + 资产页与悬浮球重构 + 金额语义色

全站金额改为语义上色：只有 type=income 用绿色、type=expense 用红色，转账与借贷资金流转统一回正文深灰，日历、首页、资产页共用同一套 amt-income / amt-expense / amt-neutral 类。首页账单、日历当日明细、资产页流水三处 <table> 全部换成 App 列表流（feed）：月表头带当月收支汇总，日表头只写「25日」并省略年份，行内左侧灰色时间、中间分类与备注、右侧金额加当时余额快照；余额快照按账户当前余额倒推每笔流水影响计算，因此老数据也能直接显示。资产页把净资产卡收窄到左 4 成，新增小眼睛一键隐藏金额与自定义背景图（图片压到 1600px 转 JPEG 存 localStorage，代码里留了后续上云同步的 TODO），右侧借入/借出/待报销/已报销四卡压成 2×2 并可点开明细弹窗，账户列表改为彩色圆标列表流。右下角悬浮球换成蓝色钢笔，点击径向弹出普通记账、AI 文本快记、AI 截图识别三个分支，悬停 0.5 秒出 Tooltip，3 秒无操作或再点钢笔自动收回，截图识别先留文件入口。侧栏锁死 140px 并缩按钮内边距，导航文字保持不截断，ECharts 两个实例补上 resize 防抖。

踩坑与验证：AI 借贷余额联动本来就由 database.create_debt 在同一事务里调用 _apply_effects 完成，真实接口回归「借给测试乙12.5元」现金 -8272 → -8284.50、「向测试丙借了8元」→ -8276.50，删借贷后回 -8272 基线；但姓名里带数字（如 测试乙41215）会让模型把数字当金额解析成 6607712.5，测试数据必须用干净姓名。验证：node --check、账单流/侧栏/资产页/统计弹窗/悬浮球/图表 resize 的无头断言全部通过，样式探针确认真实比例为 40:60、统计卡 2 列、净资产卡占 40%、支出 rgb(220,38,38) 与收入 rgb(5,150,105) 不同色，测试后库内 15 条账目、联系人回收站均回基线。

v0.10-DEV 2026-10-28 AI 流式解析 + PWA 骨架 + 账单页 + 全局气泡与四向悬浮球

本版先补后端 AI 底座：智谱解析从一次性 JSON 升级为意图路由加代买报销场景，模型先判断记账 / 借贷 / 加联系人 / 听不懂，再把 is_reimbursable 与 contact_name 一并抽出，报销账目自动关联联系人并按金额计入待报销；金额提取强制「只认带元、块、¥ 等货币单位的数字」，姓名原样保留。新增 /api/records/ai/stream 用 Flask stream_with_context 以 SSE 分阶段推送 thinking → 识别金额 → 匹配分类 → 写入 → done / unknown / error，另建 ai_feedback 表与反馈接口记录原始文本、AI 结果与用户纠正，/admin 补上「AI 反馈与记忆」Tab 可标记已处理。

全站骨架改为锁 100vh、body 不滚动，左侧导航、中栏、右栏各自 overflow-y:auto；manifest 切到 window-controls-overlay，用 env(titlebar-area-*) 给顶栏留出窗口控制按钮安全区并设拖拽区，首页卡片整体缩 20%，资产页收成左 4 成（净资产卡 + 借入 / 借出 / 待报销 / 已报销四卡）右 6 成流水。新增「账单」页：左侧年月树带当月收支，右侧关键词、类型、账户、日期区间、金额区间筛选配八列大表格，账单流统一支持年 / 月 / 日三级折叠并记住状态；金额语义色全局生效，侧栏点击后强制收起残留 Tooltip，资产统计四卡点击弹对应明细。

交互层把 AI 入口做成「极速拦截 + 气泡」：输入框先过正则，命中「午饭30」这类格式且未写账户就自动补现金，直接 POST /api/records 入库并弹成功气泡；其余指令立即关闭弹窗，在右下角生成可并发气泡，走 SSE 接口做打字机与思考动效，成功后带标识并可点击打开详情，3 秒后淡出，悬停或页面失焦暂停倒计时。悬浮球钢笔改为径向四分支（普通记账、AI 文本快记、AI 截图识别占位、帮助），3 秒无操作自动收回，帮助弹窗列出快捷键与功能速览。

踩坑与验证：Bootstrap 弹窗在开合动画中会忽略 hide()，重试从单次 400ms 改为 200ms 轮询 15 次才稳定关闭；SSE 的 done 事件里记录 id 在 payload.id 而不是 payload.record.id，前端取错会丢详情入口；unknown 的 status 是字符串而非 HTTP 400，气泡与旧接口 400 需分开判断。验证：py_compile 与 node --check 通过，SSE 事件序列、报销落库（现金 -12.5、待报销 +12.5、联系人小王）、反馈 POST → processed → 清理、旧接口 400 兜底全部断言通过；无头浏览器实测三级折叠、账单页树与筛选、资产页 4:6、四统计卡明细、悬浮球四分支与 3 秒收回、极速拦截生成「现金 / 餐饮 / 30」并出气泡、SSE 报销气泡点击进详情、unknown 恢复原文，测试数据全部清理，余额回 -8272 基线。

v0.10.1-DEV 2026-10-28 视觉与布局六项补丁

本补丁只修验收中暴露的前端细节，不动业务逻辑。日期字段原先用原生 date/datetime-local，占位符固定英文 yyyy/mm/日，用户端与 /admin 发布时间都无法直观回显；改为「可见 text 输入框（占位 年 / 月 / 日）+ 全尺寸透明原生选择器覆盖层」，原生 change 时把值写回文本框并触发 input 事件，重置按钮同时清空两层，管理后台编辑回填也同步。资产页右侧大面积留白源于 .assets-split 的 align-items:start，改为 stretch 并让右栏 flex 撑满，空账户时也保留 220px 空态高度；首页图表被 #page-home 覆盖压到 188px，补容器 min-height 240px、画布 210px；悬浮球四向坐标原先带正 X 位移，1440 宽下 AI 截图与帮助图标越出右边界，全部改为向左上方展开并同步窄屏断点；侧栏 Tooltip 的 trigger 含 focus，点击后会被重新唤起，改为 nav 仅 hover 触发、点击时 hide() 并 blur()；账户名补 ellipsis 与块级宽度，余额 flex:0 0 auto 不再被挤。

踩坑与验证：原生 date 输入框在浅色主题下文字颜色继承主题变量，视觉上容易误判为「没回显」，实际值是正常的，换成人眼可见的文本框后问题彻底消失。无头浏览器断言：图表盒 249px / 画布 210px 且底部未被切、资产页左右均 817px 等高、空账户仍留 220px 空态、FAB 四图标右边界 1280-1374 全部小于视口、Tooltip 悬停出现且点击后 0 残留、长账户名省略号且与金额仍留 10px 间距、账单页选 2026-10-01 后文本框回显且 billsFilter.dateFrom 同步、重置两层皆空、/admin 选 2026-11-05 10:30 后文本框回显为「2026-11-05 10:30」，浅色与深色主题下日期文字颜色都跟随 --text-main，页面无 JS 报错。

v0.10.2-DEV 2026-10-28 真实浏览器布局抢救：资产页高度链 / 图表 280px / 悬浮球圆弧

本补丁针对用户在真实浏览器强刷后仍看到的三处观感问题，只动 layout 不动业务。资产页原来只靠 .assets-split 的 align-items:stretch 撑高，实际上外层没有高度约束，左右两栏按内容高度渲染，右栏流水少或账户为空时下方漏出一大片灰底；改为 #page-assets.active 自身 display:flex、flex-direction:column、overflow:hidden，.assets-split flex:1 1 auto + height:100% + min-height:0，左右两栏各自 height:100% + overflow-y:auto，右栏 panel 再套一层 flex column 让 .bill-feed-scroll 用 flex:1 吃掉头部以外的全部高度，空态也 flex 撑满，整页高度链才算闭环。

首页 ECharts 之前只补了 min-height 240 / 画布 210，真实浏览器里仍显得扁且图例挤在一起；这次直接给 #page-home .chart-canvas 锁 height:280px !important、外层 .chart-box min-height:310px，窄屏降为 240 / 270，并把 scheduleChartResize 的节流改为 setTimeout 100ms、initCharts 末尾补一次延迟 resize，等 CSS 高度落定后再让 ECharts 量容器，画布不再按旧尺寸绘制导致折线下半截被裁。

悬浮球原先四个方向各自手写位移，数值过近导致图标叠在一起；改成标准圆弧算法：以主球圆心为中心、半径 118px 取 180° / 150° / 120° / 90° 四个角度（record -118,0 / help -102,-59 / ai -59,-102 / shot 0,-118），相邻中心距 61px，1024px 与 576px 断点分别缩到半径 104 / 92，保证窄屏也不重叠、不出视口。

踩坑与验证：v0.10.2 的媒体查询一度把 #page-assets.active 在 1023px 以下改回 display:block，导致单列时高度链断裂，回退必须只保留给 .assets-split；圆弧展开是否重叠要用图标中心距而不是肉眼估。用真实 Chrome（headless=new）在 1440x1000 / 1920x1080 / 1366x768 / 900x1000 四档拉缩断言：资产页 split 高度与可用高度一致、左右栏等高、右栏流水与空态均撑满且无灰带；画布 280（900 宽 240）上下未裁切、图例不重叠；FAB 图标中心距 61px、右边界全部小于视口，悬停 0.5 秒 tooltip 正常，页面无 JS 报错。


补充修复（同日）：首页中栏 / 右栏此前虽然写了 overflow-y:auto，但栏内的卡片是 flex 子项、默认 flex-shrink:1，会被固定高度的栏压缩到 327px / 158px，内容从卡片盒子里溢出来压住下一张卡——日历网格底部被「账单明细」盖住、近 7 天账单也只在自己内部滚。修复给 `.dash-center > .panel` / `.dash-rail > .panel` 加 `flex: 0 0 auto`，卡片按自身内容自然撑开，滚动全部交给中栏 / 右栏两个外层容器；同时删掉 `.recent-groups` 的 max-height:460 与 `#page-home .bill-feed` 的内部滚动，让外层统一接管。1440 / 1920 / 1366 / 900 四档实测：中栏 scrollHeight 2833、右栏 1963，各自 scrollTop 可独立到 333 / 222，整页 window.scrollY 恒为 0，日历卡底边 <= 日明细顶边（不遮挡），近 7 天内部不再出现滚动条。


补充修复 2（同日）：首页「本月预算」卡片重写为左右两栏。左栏固定 96px、只放环形进度（19px 百分比 + 「已用」）并垂直居中；右栏 flex:1，三段式纵向排布——顶部「本月预算」+ 右对齐「改预算」、中间「已花 ¥xxx / 预算 ¥xxx」、底部「日均 / 剩余日均额度」+ 8px 长条进度条，进度条贴底且撑满右栏宽度。原先卡片在 1280px 以下被旧媒体查询强制竖排、圆环与文字上下堆叠造成大面积留白；现在明确 flex-direction:row，仅 576px 以下才堆叠。四档视口实测卡片高 131px（原 141px）、圆环上下留白各 17/18px（等于内边距，无多余空白）、右栏与圆环等高、三行间距各 5px、进度条宽 = 右栏宽。


补充修复 3（同日）：资产页左栏滚动层错位。原先 `overflow-y:auto` 加在 `.assets-left`（整列）上，账户一多就是整列一起滚、净资产卡和统计卡被顶走，面板本身也没有真正受限高度。改为标准高度链：`#page-assets .assets-left` 用 `display:flex;flex-direction:column;height:100%;min-height:0;overflow:hidden`；`.assets-hero`/`.asset-stats` 设 `flex:0 0 auto` 不被压缩；`.accounts-panel` 设 `flex:1 1 auto;min-height:0;display:flex;flex-direction:column;overflow:hidden`；真正滚动的是内部 `.account-groups`（`flex:1;min-height:0;overflow-y:auto;overscroll-behavior:contain`），`.panel-head` 固定不滚。1440/1920/1366/1200 四档实测：账户列表 scrollHeight 1513、可视 491/571/259/391，滚动位移 1022/942/1254/1122，左栏自身滚动位移恒为 0，净资产卡 150px、统计卡 157px 始终不被压，滚动到底部最后一个账户完整可见；<1024 单列时回退为页面滚动 + 列表 60vh 上限。

v0.11-DEV 2026-10-28 AI 截图记账闭环：视觉模型解析 + 图片持久化 + 相册与悬浮球交互

本版把「截图记账」从占位提示做成完整闭环。后端 ai_service 增加 parse_image：图片以 Base64 dataURL 塞进多模态 content 数组，交给 glm-4v-flash，配一份与文本版同约束的视觉 Prompt（金额只取实付、分类按商户、时间按小票，非账单返回 unknown），模型返回严格 JSON 后复用文本版的归一化与字段校验。app.py 新增 POST /api/records/ai/image：校验并解码 Base64（限制 5MB）→ 调视觉模型 → 命中 record 时复用原有意图分流入库 → 把前端压缩后的图片写入 static/uploads/ 并把路径回填 records.image_path（新增列，走既有 PRAGMA 迁移）；未知/非账单返回 422，图片解析失败 502。同时补 GET /api/records/images 相册列表与 DELETE /api/records/<id>/image 双删（清空 image_path 并删本地文件，账目本身保留）。

前端把悬浮球【截图】换成真实文件选择：Canvas 按最长边 800px 等比缩放、白底转 JPEG（质量 0.82）再上传，避免大图超时；上传全程复用非阻塞气泡，先显示「正在识别截图…」，成功后标题「截图记账成功」并带 recordId 可点击直达详情，失败弹红色「无法识别该截图」。账单详情在有 image_path 时多一块「截图凭证」缩略图，点开走统一的「查看原图」预览弹窗；「我的」页新增相册卡片，弹窗以三列网格展示所有带图账目，点缩略图先收起相册再开对应账单详情，右上角删除按钮同时清库与删本地文件。悬浮球收回逻辑重写：点钢笔展开后不设倒计时，点菜单功能也保持展开，只有鼠标离开悬浮球及全部子图标范围才启动 3 秒计时，移回立即取消；子图标的文字提示统一改到图标左侧竖排居中，彻底避开主球与屏幕右/上边缘。

踩坑与验证：视觉 Prompt 里自带 JSON 花括号，若用 str.format 注入当前时间会抛 KeyError(action)，改成占位符 replace；Base64 解码用逐字节 decode 会因跨 chunk 断开 UTF-8 而报错，改为一次性解码并只做长度/前缀校验；前端相册项的角标按 data-album-open 挂在按钮上，测试若按 data-record-id 取会拿不到，补了 item 级 data-record-id 才统一。真实 Chrome（headless=new）E2E 断言 31/31 通过：悬浮球展开 4.2 秒不收回、四子图标圆形中心距 61px 且全在视口内、提示居中在图标左侧且不压主球、选中 1600x1022 的图后压缩为 800x511、账目落库 amount 30/餐饮/expense/image_path 且文件在 uploads、成功气泡可点、相册网格出现 ¥30.00、详情显示截图凭证、原图预览同图、删图后账目仍在而本地文件消失、移出 3 秒收回且移回取消倒计时、页面无 JS 报错；后端脚本断言识别/落盘/相册/双删/非账单 422/坏 Base64 400 全通过，测试账目全部清理、余额与 uploads 回基线。

v0.11.1-DEV 2026-10-28 应用化四件套：窗口控制按钮适配 / 图片快记 / 通知起草审核 / 全站访问密码

本补丁把项目再往「真正可交付的本机应用」推一步，四块一起做。PWA 侧 manifest 改为 window-controls-overlay，CSS 用 env(titlebar-area-*) 把 topbar 的右侧让给系统窗口按钮，按钮区标记 no-drag。AI 快记弹窗新增【上传图片】入口，文件选择后用 FileReader 本地生成 dataURL 缩略图，旁边标注文件名、大小与「发送时自动压到 800px」，点发送时优先走 /api/records/ai/image 并复用全局气泡，无图仍走文本解析。

通知体系升级为「AI 起草 + 人工审核」：ai_service.generate_notification 按主题生成标题与 1./2./3. 序号正文，草稿以 status=draft 存进 notifications 表；GET /api/notifications 默认只返回 published，管理端显式 ?include=drafts；/admin 新增 AI 起草输入框、待审核草稿（可发布/编辑/删除）与已发布通知两栏，PUT /api/notifications/<id>/publish 只改状态。全站访问密码用 admin_config 存密码哈希与免密时长（10 分钟~1 天滑块可调）、access_sessions 存验证会话：未设密码不拦；设了密码后 static/access-guard.js 先于主脚本启动，插全屏遮罩并锁滚动，验证通过把 token 与验证时间写 localStorage 并刷新，超时或任何 401 access_required 立刻重新上锁且保留已填内容；/admin 设置齿轮 Modal 管理密码增删与时长，改密、删密、调时长距上次验证超过 5 分钟必须弹框重新输当前密码，服务端同样以 5 分钟会话二次校验兜底。

踩坑与验证：首次设置密码的瞬间全站进入保护态，但当前页还没有 token，随后 loadSettings 会 401，导致密码列表空白——改为首次设密成功后自动刷新，交给遮罩接管登录；测试模拟「免密期已过」必须同时回拨浏览器 localStorage 验证时间与服务端会话时间，只改数据库时前端仍认为在 5 分钟内。验证：py_compile 与 node --check（含 admin 两段行内脚本提取后检查）通过；后端脚本 31/31 通过（保护开关、401 拦截、错误密码、5 分钟重验证、草稿发布、测试数据回基线）；真实 Chrome（headless=new）E2E 全绿——AI 弹窗选图后缩略图 84px、dataURL 预览、说明含大小与压缩提示、发送后气泡成功且可点、入库 30/餐饮/招商银行储蓄卡/image_path 落盘；/admin AI 起草出草稿并可发布到已发布列表、设置面板空态与滑块 60↔30 双向保存、新增密码后自动刷新出遮罩（z-index 9999、锁滚动、接口 401）、错误密码提示「密码不正确」、正确密码解锁并写入 token、回拨 10 分钟后删密码弹出重新验证、验证后密码删空恢复免密，测试账目/通知/上传图全部清理，余额回 -8272、通知回 14 条。


v0.11.2-DEV 2026-10-29 后台齿轮图标 / 日志驱动通知起草 / 密码明文查看

本补丁按验收反馈补三处「能看见的小毛病」。/admin 顶栏设置按钮此前只塞了一个 SVG、没有任何样式，浏览器按默认按钮渲染成一个丑白框；这次补全 .admin-gear-btn：40×40、11px 圆角、1px 描边、var(--surface)/var(--text-main)/var(--shadow-sm) 跟随主题变量，hover 旋转 45° 并切到品牌蓝底白图标，focus-visible 描蓝边，深色主题下底色自动变成 #131c2b、图标变浅灰。

通知 AI 起草以前只看主题自己编，容易写出日志里不存在的功能；ai_service 新增 latest_dev_log_entry()，先把 docs/dev-log.md 最后一个版本段的正文读出来（去尾部分隔线、截断到 3600 字符），拼进 NOTIFICATION_PROMPT 的【绝对依据】段落，并明确要求「只能基于日志已有内容润色成面向用户的公告，不得编造」。读不到日志时给保守兜底提示，不会让模型自由发挥。

访问密码改为可回显的新格式：v0.11.1 存的是「盐$SHA256」，单向不可逆，无法做「查看明文」。v0.11.2 起新密码存 p1$ + urlsafe Base64（_encode_password/_decode_password），_password_matches 同时兼容旧格式校验；密码列表接口只回序号与掩码，绝不回明文或哈希。新增 POST /api/access/passwords/reveal：必须 body.password 当场验证任意一个当前密码（走 _fresh_admin_check 之外的独立校验，会话超 5 分钟也照样能查），验证通过返回该序号明文；旧格式密码返回「这个密码是旧版哈希存储，无法回显；请删除后重新添加」。前端密码列表默认全是 ******，点【查看密码】弹独立小窗输当前密码，错密只回内联错误、不泄露明文，验证通过后该行变明文并加 is-plain 标记，Enter 可直接提交。

踩坑与验证：Bootstrap 弹窗刚弹出就立刻验证时还处在入场动画里，hide() 会被忽略导致弹窗卡住不关，补 350ms 延时兜底重试一次；测试要模拟「免密过期」必须同时回拨 localStorage 的 verifiedAt 与服务端会话时间。后端脚本 27/27 通过（旧哈希可登录但提示无法回显、新格式可回显、任意当前密码可验证、错密 401/缺密 400/越界 400、超 5 分钟 reveal 仍独立通过、AI 起草正文引用真实日志关键词、草稿不出现在用户端、测试后配置逐字恢复）；真实 Chrome E2E 38/38 通过（遮罩 z-index 9999 与滚动锁、齿轮 40×40 + SVG 21×21 + 11px 圆角、hover 蓝底 rgb(37,99,235) 且 matrix 旋转 0.7071、深色底色 #131c2b、密码两行全掩码、独立弹窗错密内联报错、Enter 验证回显 [演示口令已脱敏] 且第二行仍掩码、回拨 10 分钟后仍可查看第二行 [测试口令已脱敏]、AI 起草卡片引用「通知/密码/访问」并清理、页面无 JS 报错、admin_config 与 access_sessions 逐字恢复）。
v0.11.3-DEV 2026-10-29 后台限定密码 / 三线趋势图 / 版本号自动公告

密码鉴权收回到后台。static/access-guard.js 新增 isAdminPage()，只有 URL 命中 /admin 时才建遮罩、开超时上锁与 401 重锁；用户端首页、账单、资产、我的全部免密直接可用。验证凭证从 localStorage 换成 sessionStorage，关掉标签页或浏览器再打开必定重新输密码。所有危险操作（查看密码、删除密码、改免密时长）的二次验证层统一加 .modal.verify-top-modal / .settings-reauth，z-index 固定 100000 !important 并配套 99999 的 backdrop，永远压在设置弹窗之上。

后端两处行为修正：手动 POST /api/notifications 强制 status=draft，AI 起草与人工填写都先落在「待审核草稿」，发布必须显式走 PUT /api/notifications/<id>/publish；访问守卫抽成 _needs_access()，/api/access/*、/api/upload 与通知写操作需要有效会话，通知读、账单读、版本号等公开。首页近 30 天趋势图从单线改为三线：红-每日支出、绿-每日收入、灰-每日结余，dataZoom 去掉、legend 与 tooltip 逐条输出金额，空态文案保留；侧栏版本号去掉「· 开发中」。

版本公告全自动：/api/notifications/draft 不再要求主题，服务端用 detect_version() 取当前 tag，ai_service.dev_log_entry_for_version() 从 docs/dev-log.md 精确抓该版本段落，拼进「版本公告撰稿人」Prompt，要求标题严格以「[版本号] 版本更新：」开头、纯文本无表情分点 3-5 条、只能基于真实日志不得编造；后端再兜底重写标题前缀。admin 起草区从「输入主题 + 起草」换成单个大按钮【一键起草当前版本更新公告】，空请求、成功后刷新草稿箱。

踩坑与验证：版本号来源单一，detect_version() 依赖 git tag，没打 tag 时一键起草会拿到上一版，所以必须先 tag 再验证；Bootstrap 弹窗层级不能靠 DOM 顺序，必须给 .modal 与 .modal-backdrop 显式 100000/99999；sessionStorage 下「刷新保留、关标签失效」，测试关标签等价于清空 sessionStorage 再 reload；AI 会自作主张在标题加方括号或换格式，后端必须剥旧前缀再拼。后端脚本 28/28 通过（版本号公开、用户端读接口免 token、通知写与设置接口 401、手动通知落 draft 且公开列表不可见、发布后可见、一键起草标题「v0.11.3-DEV 版本更新：后台安全与趋势图优化」且正文分点引用真实日志、测试后通知 15 条/草稿 0/密码与会话逐字回基线）；真实 Chrome E2E 23/23 通过（首页无遮罩无 localStorage token、侧栏「v0.11.3-DEV」无「开发中」、趋势图 3 条 series 支出#dc2626/收入#059669/结余#9ca3af 各 30 点、/admin 弹遮罩、验证后 token 只进 sessionStorage、清空 sessionStorage 重载再次要密码、查看密码弹窗 z-index 100000 且 backdrop 99999、elementFromPoint 命中 reveal-password、一键起草出「v0.11.3-DEV 版本更新：后台密码与趋势图优化」并清理、页面无 JS 报错、余额 -8272 与通知 15 条不变）。

v0.11.4-DEV 2026-10-30 趋势图可读性 / AI 同义词与置信度 / 多图串行识别 / 防重与 AI 记忆库

四组改动一起封版。首页近 30 天趋势图把 legend 放到 top:30、toolbox 收到右上角，grid.top 留到 60；收入、支出两条实线，结余改用 dashed 虚线并压到 z:1 底层，补半透明渐变 areaStyle，三线统一 opacity 0.8，图例不再压线、三条线不再糊成一团。

AI 预处理层：ai_service 新增 CATEGORY_MAPPING（滴滴/打撤→交通、星巴克/奶茶→餐饮、淘宝→购物、房租/水电→居住等），在归一化阶段强制把商户名式分类改写成标准分类；SYSTEM_PROMPT 字段扩到 16 个并要求每次返回 confidence（0-100 整数），同时明确「分类必须是标准分类名、不要把商户名当分类」；/api/records/ai 与 /api/records/ai/stream 接收 previous_record_id，命中时往 Prompt 注入「用户正在补充修改账单，请覆盖原数据」并走覆盖更新分支，返回体带 confidence；解析前还会取最近 3 条 ai_memory 当 few-shot 注入。

前端交互：截图入口 input 改 multiple，上传改成 for...of + await 的串行队列（严禁 Promise.all），每张最长边压到 800px 后逐张 POST，独立气泡显示「识别中 i/N」；成功气泡按 confidence<80 变黄并提示核对；气泡内嵌迷你输入框，用户输入「改成微信」后带账单 ID 调纠错接口，文案提示「已改为 X（已记入 AI 记忆）」；详情弹窗新增【AI 纠错】按钮走同一纠错接口。防重：保存前用 /api/records/duplicate-check 预检最近 10 分钟金额相同、商户/账户相似的账目，命中弹自定义确认框，SSE/JSON/截图三条路径都接 409 duplicate 与 force 重发。

AI 记忆库：新建 ai_memory 表（original_text / raw_category / corrected_category / note / created_at），纠错成功即落一条，解析前取最近 3 条注入 Prompt；/admin 新增「AI 纠错记忆」Tab，可查看、手动补一条、删除。

踩坑与验证：本机沙箱一度把项目目录设成只读（写 records.db 报 readonly），端到端测试前必须先确认目录可写；纠错接口返回记忆对象形如 {"memory":..,"record":..}，而 /api/ai-memory POST 直接返回记忆本体，前端两个调用要分开解析。后端脚本 14/14 通过（三文件语法、首页与管理页 200 且新弹窗/多选结构命中、ai_memory 增删查、纠错接口 其他→交通且写记忆、防重命中与不同金额不命中、分类映射、confidence 夹取），node --check 通过，测试数据全部按唯一备注清理、数据库回到原状；未做真实浏览器点测（本机未起服务）。

v0.11.5-DEV 2026-10-30 AI 账户/联系人精准匹配 / 气泡多轮全量覆盖 / 纠错反馈中心

三模块一起封版。AI 精准度：ai_service 把数据库里真实存在的账户与联系人清单注入 Prompt，明确要求「用户提到具体子账户（微信零钱、支付宝余额、招行卡尾号1234）时原样保留、不要向上合并」；新增 difflib 模糊匹配（阈值 0.8）与 ACCOUNT_ALIASES 别名表（威信/薇信/维信/威信支付→微信、银行/银行卡支付→银行卡、支付宝账户→支付宝），归一化阶段把账户名与联系人名强制换成库中真名，并返回 auto_corrected / auto_corrected_msg（如「识别到相似账户，已自动匹配为「微信」」）；解析前用用户这句话的关键词去 ai_memory 做模糊匹配取 Top 3 注入 Prompt，当 few-shot 参考。

气泡多轮纠错彻底重做：带 previous_record_id 时不再只给 9 个字段的快照，而是把原账单完整 JSON（含报销字段）交给 AI，Prompt 明确「用户没提到的字段必须继承原值、返回完整 JSON」；新增 POST /api/records/<id>/ai-revise，后端拿 AI 返回的完整 JSON 执行全量 UPDATE，余额由 update_record 内部「先撤旧账 → 校验新账 → 落新账」保证——「微信 → 微信零钱」「30 → 50」时两个账户的余额都正确回滚/扣除；报销字段同步更新，分类被改动时写 ai_memory，并把改前/改后快照写进新表 ai_correction_log。

前端与后台：气泡收到 auto_corrected_msg 用灰色小字展示，confidence<80 保持黄牌提示核对；气泡内迷你输入框从「只改分类」升级为自然语言改任意字段，改调 /ai-revise，成功后展示新的账单摘要；/admin 新增「AI 纠错与反馈中心」Tab，左栏 ai_memory 记录可滚动、可删除，右栏近期纠错审计按字段展示改前 → 改后差异与置信度，两个列表串行加载避免并发压库。

踩坑与验证：别名表替换必须放在「子账户后缀」判断之后并校验品牌是否本来就写对，否则「微信零钱通」会被别名表吞成「微信」；parse_intent 新增的 accounts/contacts 参数必须在 /ai、/ai/stream、/ai/image、/ai-revise 四处都传，漏一处就整条链路失去纠正；防重逻辑会干扰测试，mock 解析后要先把测试账单撤掉再测 /api/records/ai。后端脚本 17/17 通过（Prompt 注入账户列表与 few-shot、威信零钱通→微信且带提示语、微信零钱不被误吞、confidence 透传、ai-revise 全量覆盖 30→50 且微信/微信零钱余额双向回滚、审计日志写入与接口可用、AI 接口透传 auto_corrected_msg、清理后余额复原），node --check 与 py_compile 通过；真实模型三场景联调全部 PASS（「用微信零钱付午饭30」→ 餐饮 30 微信 置信度 95；「用威信零钱通付午饭30」→ 强制纠正为微信并带「识别到相似账户，已自动匹配为「微信」」；带原账单「改成微信零钱，金额50」→ 金额 50、账户微信零钱、分类/备注继承原值）。

v0.11.6-DEV 2026-10-30 账户编辑与余额卡 / AI 跨账户纠错与自动建户 / 批量管理与设置中心

三模块一起封版。账户体验：资产页账户列表每行悬停出现编辑图标，点开变成内联表单（名称 + 余额 + 保存/取消），改名走 PUT /api/accounts/<name> 的 new_name，后端在同一个事务里同步 accounts 主键和 records.account / to_account / debts.account，重名返回 409；资产页右栏流水顶部新增金色渐变的账户余额卡，选中账户即刷新名称与余额。AI 纠错：ai-revise 的跨账户场景（微信 → 支付宝）复用全量 UPDATE，余额先撤旧账再落新账，实测旧账户退回、新账户扣款都对；AI 识别出的账户在库里不存在时自动建空账户，响应带 is_new_account / new_account_name，气泡高亮提示「已为您自动创建新账户：xxx」并提供「合并到已有账户」按钮，合并接口把余额相加、账目与借贷迁移后删掉源账户。批量与设置：账单页和资产页账户列表加「批量管理」，开启后 Ctrl 多选，底部悬浮批量栏支持批量删除（软删并逐条回滚余额）、批量改分类（只动分类字段）、账户批量删除（仍挂账目的账户跳过并回报原因）；「我的」页新增显示与主题设置，首页卡片显示/隐藏写 localStorage，主题支持浅色/深色/跟随系统并用 matchMedia 监听系统变化；style.css 在 standalone / window-controls-overlay 模式下给 .topbar 加 padding-right 140px !important + padding-top 30px !important 作为 PWA 遮挡兜底，service worker 缓存名升到 ai-accounting-v0.11.6 让旧缓存自动失效。

踩坑与验证：批量改分类不能再调 ensure_category 的返回值当元组用，它只返回分类字典、失败抛 RecordError；账户改名必须同时改 records 的 account 与 to_account，否则转账旧名字会变成幽灵账户；交叉账户回滚不需要新写逻辑，update_record 的「先撤旧账 → 校验 → 落新账」已经覆盖，测试里 30→50 + 微信→支付宝一次通过。后端脚本 24/24 通过（跨账户双向回滚、自动建户 + is_new_account + 合并迁移、改名同步账目与重名 409、批量删账单与批量改分类、批量删账户、清理后余额复原），py_compile 通过；前端 node --check 通过、首页/管理页 200 且新 DOM 与文案命中。

v0.11.7-DEV 2026-10-30 AI 纠错完整表单 / Ctrl 多选批量 / 系统设置弹窗 / 通知双时间

三个补丁一起封版。AI 纠错：详情弹窗的【AI 纠错】从「只能选分类」重写成完整表单，金额、分类、账户、备注、日期都能改；提交不再拼自然语言，而是直接把结构化字段 POST 给 /api/records/<id>/ai-revise，后端识别到 amount/category/account/note/date 就跳过 AI 解析，按完整字段走 _apply_ai_correction 的全量 UPDATE，跨账户余额仍由 update_record 先撤旧账再落新账（微信 30 改支付宝 50 实测双向回滚正确），并写 ai_correction_log 审计。批量管理：账单页和资产页的「批量管理」补上真正的 Ctrl 语义——普通点击单选高亮、Ctrl/Command + 点击追加或取消多选，Ctrl+A 全选当前列表、Esc 退出批量；底部批量栏的批量删除（软删 + 余额回滚）与批量改分类复用 v0.11.6 接口。设置抽离：「我的」页不再内嵌显示与主题卡片，只留【打开系统设置】按钮，点击弹出居中的大号 Bootstrap Modal，主题三态与首页卡片显隐、保存 / 恢复默认都在弹窗里完成，保存后自动收起；顶栏齿轮也改为直接打开这个弹窗，不再跳页滚动。通知双时间：notifications 新增 visible_at 列（老库自动 ALTER + 用 publish_date 回填），publish_date 从此只负责列表展示时间；后台表单在发布时间下方新增「定时发布时间（生效时间）」，发布时间留空时前端自动用它兜底；POST/PUT 同时保存两个时间，发布草稿不再把排好的生效时间刷掉；GET /api/notifications 严格按 status='published' AND visible_at <= 当前时间 过滤，生效时间在明天的通知今天绝对不可见。

踩坑与验证：结构化分支一开始直接把表单字符串金额传给余额计算，抛 TypeError 变成 500，后来在路由里先 float 归一 + >0 校验才返回 400；update_record 会把日期补成「YYYY-MM-DD 00:00」，前端表单提交日期后断言要按前 10 位比较。自测 temp/test_v0117.py 20/20（通知未来生效不可见 / 生效到了可见 / 发布时间留空兜底 / POST 只传 visible_at / 结构化纠正金额与账户覆盖 / 微信回滚 + 支付宝扣款 / 审计 / 非法金额 400 / 清理后余额复原），temp/smoke_v0117_frontend.py 25/25（首页与管理页 200、新弹窗 DOM、无重复 id、Ctrl 分支与设置弹窗代码命中、无 alert），py_compile 与 node --check 通过，/admin 内联 JS 语法校验通过。

v0.11.8-DEV 2026-10-30 余额卡品牌渐变 / 全局搜索浮窗

两个体验补丁一起封版。余额卡：`renderAccountBalanceCard` 先按账户名归类（微信/支付宝/银行卡/现金/理财/其它），再在 #account-balance-card 上切换 `is-card-wechat / is-card-alipay / is-card-bank / is-card-cash / is-card-invest / is-card-default` 六个类名，CSS 各给一套渐变 + 投影 + 文字色（微信绿、支付宝蓝、银行卡红金、现金金、理财紫、未知蓝灰），选中账户一变卡片立刻换色，不再是一成不变的黄色。全局搜索：新增只读接口 GET /api/search?q=&limit=（database.search_records，对 note / category / account / to_account / CAST(amount) 做 LIKE，`%` 与 `_` 先转义、关键词限 50 字、limit 上限 500），任意页面在顶栏搜索框输入即 300ms 防抖请求；搜索框正下方弹出 fixed 定位的搜索浮窗，宽度直接取输入框 getBoundingClientRect 保证严格一致且左对齐，z-index 4000 压在卡片之上，max-height 400px 内部独立滚动；结果每批 10 条，首屏渲染后由 IntersectionObserver 观察底部 sentinel，滚到底自动追加下一批（不支持 IO 的浏览器退化成 scroll 事件判断），底部灰色小字实时显示「已加载 N / 共 M 条结果」；点击某条结果立刻关闭浮窗并打开详情弹窗，详情入口从 openRecordDetail 拆出 showRecordDetail(record)，直接把搜索返回的整条记录塞进去，不依赖首页列表；Esc、点击页面空白处都会关闭浮窗，窗口滚动或缩放时浮窗重新贴回搜索框下方。

踩坑与验证：LIKE 里的 `%` 必须自己转义，否则输入一个百分号就能把全库拉出来；浮窗如果 absolute 定位在 topbar 内会被 sticky 容器裁剪，改 fixed + 每次滚动重算 rect 才稳；IntersectionObserver 的 root 要设成浮窗滚动容器，否则 sentinel 永远"可见"导致一次性把 200 条全灌进 DOM。自测 temp/test_v0118.py 11/11（分类/账户/金额命中、结果字段够开详情、id 倒序、符号与百分号不炸、空关键词、limit 生效、非法 limit 与超长关键词 400），temp/smoke_v0118_frontend.py 30/30（首页与 /admin 200、版本引用、余额卡 DOM 与六个渐变类、10 条批大小、300ms 防抖、/api/search 调用、IntersectionObserver、showRecordDetail 复用、Esc/点空白关闭、z-index 4000 与 max-height 400、无 alert、首页无重复 id），py_compile 与 node --check 通过。

v0.12-DEV 2026-10-30 多用户账号系统、JWT 鉴权与账单导入

三阶段一起封版。后端基建：新建 users 表并把 sqlite_sequence 的起点钉在 9，预留 1-9 给系统账号，普通注册从 10 开始；迁移脚本创建 1 号超级管理员 [管理员邮箱已脱敏]（初始密码 [默认口令已脱敏]，werkzeug 哈希），把所有核心表加上 user_id 并把老数据回填 1；accounts 原来是 name 单主键，多用户同名账户会撞车，迁移时整表重建成 (user_id, name) 复合主键。鉴权用 PyJWT HS256（sub 必须是字符串，否则 PyJWT 2.15 抛 InvalidSubjectError），登录/注册返回 token 与不含密码的 user；@login_required 与全局 before_request 守卫让 /api/* 未登录统一 401，database 用 contextvars 记住当前用户，records / accounts 的查询、写入、删除、回收站、报销、统计全部带 user_id 条件。前端新增 auth-v012.js：重写 fetch 自动加 Bearer，401 auth_required 时弹全屏登录/注册遮罩，登录成功存 localStorage 再 reload；侧栏与「我的」页加退出登录。导入系统：/api/import/parse 用 pandas 读 CSV/Excel，编码按 utf-8-sig→utf-8→gb18030→gbk 依次尝试，表头行自动探测，列名按关键词优先识别（收/支 优先于 交易类型，交易对方优先于对方），无效流水直接跳过；判重查当前用户最近 10 天账单，时间+金额+商户重合标 is_duplicate；/api/import/confirm 只写未重复项，逐条 add_record 联动余额并写 import_history。前端账单页加【导入账单】弹窗：拖拽或选择文件、预览总条数与重复条数、表格勾选（重复行高亮默认不勾）、全选与确认入库。

踩坑与验证：add_record 的 INSERT 参数顺序一度把 amount 和 user_id 写反，导致 user_id 变成 25.5，靠 E2E 断言注册用户看不到数据才暴露；PyJWT 的 sub 传 int 会直接报错，必须 str；GBK 报表里带 BOM 或不带 BOM 都要兜底，先试 utf-8-sig 再 gb18030；Excel 的金额单元格可能是 "¥1,234.00" 这种字符串，统一去符号再 float。自测 temp/test_v012_e2e.py 19/19（注册 id≥10 且不含密码字段、管理员登录看到 18 条老账目、新用户 0 条且默认 4 账户、未登录 401、GBK CSV 解析 3 条且分类正确、确认导入 3 条并扣微信 37.50 / 加支付宝 100、重复导入 duplicate_count=3、import_history 落库），temp/smoke_v012_frontend.py 19/19（首页/后台 200、auth-v012.js 与导入弹窗 DOM、版本引用、node --check 与 admin 内联脚本语法），py_compile 通过；迁移后 records 19 / accounts 16 / 总余额 -4655.8 与备份一致。

## v0.12.1-DEV（2026-10-30）

- 我的页【导出全部账单】旁新增【导入账单】卡片，复用导入弹窗，真实走 parse → 预览 → confirm 全链路。
- 注册弹窗增加随机算术题人机校验与邮箱验证码；新增 POST /api/auth/send-code（Mock：控制台打印 6 位码，5 分钟过期），register 强制校验验证码。
- 全局 fetch 兜底：断网提示“网线被小老鼠咬断”、500 提示“咖啡洒在服务器上”，新增 .funny-toast。
- 通知中心折叠：默认展开最新 3 条，其余折叠为标题+时间，点标题平滑展开。
- 自测：temp/test_v0121.py 20/20，temp/test_v012_e2e.py 21/21（加入验证码步骤），真实 HTTP 实测首页登录、send-code、导入解析通过。

## v0.12.2-DEV（2026-10-30）

- users 表新增 nickname（老用户回填邮箱前缀）；注册表单与接口支持昵称，侧边栏显示昵称；侧栏与「我的」页退出按钮移除，统一收进设置。
- 登录防爆破：login_attempts 表，连续 5 次密码错误锁定 15 分钟，锁定期返回 423 account_locked。
- 强密码：至少 6 位且数字/字母/标点占两种，注册与改密统一校验。
- 设置中心 Tab 化：【个性化与皮肤】【账户与密码】；新增昵称修改、改密（旧密码校验）、邮箱验证码重置密码（验证码按用途隔离）。
- 自测：temp/test_v0122.py 31/31，test_v0121.py 20/20，test_v012_e2e.py 21/21；py_compile / node --check 通过；DB 19 条账目 / 16 账户 / 余额 -4655.8 未变。

## v0.12.3-DEV（2026-10-30）

- 修复强密码误拦登录（只作用于注册/改密），删除登录页默认管理员明文提示；注册算术题换滑块人机校验；登录页新增【忘记密码？】验证码重置 Modal。
- debts 新增 due_date / interest / image_path；借贷表单支持还款日、利息与凭证图片上传；明细弹窗可看原图、提前结清（自动生成利息账单）与删除。
- 新建 icons / user_icon_settings 表；/admin 新增「图标素材库」Tab；设置 → 个性化支持分类/账户图标替换与恢复默认。
- 账单列表每行加极浅灰色分隔线。
- 顺带修复 contacts 的 user_id 隔离（list/get/create 未带 user_id 导致新用户看不到自己的联系人）。
- 自测：temp/test_v0123.py 27/27，test_v0122.py 31/31，test_v012_e2e.py 21/21；py_compile / node --check 通过。

## v0.12.4-DEV（2026-10-30）

- 【账户与密码】平铺的重置密码表单删除，改为链接 + 独立 #reset-password-modal（邮箱/验证码/新密码），打开自动带当前邮箱。
- 账户与密码顶部实装昵称修改（PUT /api/auth/profile），保存后同步侧边栏。
- 资产页右侧流水每行加 #eef0f3 分割线与斑马底；侧边栏 .sidebar-user 改纯白高对比。
- 图标选择器改可视化网格（icon-choice-grid），点选高亮，应用后账户列表与账单表格图标即时重绘；恢复默认保留。
- 修复管理员 [默认口令已脱敏] 登录状态（迁移初始密码不经强密码校验，测试直接写回 hash）。
- 自测：temp/test_v0124.py 21/21；回归 test_v0123 27/27、test_v0122 31/31、test_v0121 20/20、test_v012_e2e 21/21；py_compile / node --check 通过。

## v0.12.5-DEV（2026-10-30）

- 管理员 [管理员邮箱已脱敏] 密码哈希强制重置为 [默认口令已脱敏]（werkzeug.security），用户端可正常登录。
- 【账户与密码】平铺的旧/新/确认密码输入框移除，改为【修改密码】按钮 + 独立 #change-password-modal；旧密码框 autocomplete=off、打开清空，避免浏览器自动填充。
- 图标选择器重排：.icon-picker 卡片 + 两列类型/对象 Grid + 78px auto-fill 等高格子 + 文字省略 + 深色模式配色。
- 侧边栏昵称旁显示 UID 胶囊，设置页账号行显示 UID，验证 1-9 预留（管理员=1，新用户从 10）。
- 自测：temp/test_v0125.py 26/26；回归 v0124 21/21、v0123 27/27、v0122 31/31、v0121 20/20、v012_e2e 21/21；py_compile / node --check 通过。

## v0.12.6-DEV（2026-10-30）

- HANDOFF.md 从 32K 字瘦身到 5005 字：只保留核心规范、环境技术栈、数据模型、API 速查与下一步计划，并在开头写入字数红线（>10000 必须精简、>7000 应主动精简）与规则保护条款。
- 图标渲染修复：iconImgHtml 在无自定义图标时改为输出内联 SVG + emoji 字形（DEFAULT_ICON_GLYPHS 按分类/账户名匹配），账单表与账户列表始终显示图标；自定义图标仍优先用 <img>，设置里应用后 refresh() 即时重绘。
- 侧边栏与个人中心：左上角 AI Logo 换成头像按钮（昵称首字母圆形色块 + 昵称），删除底部昵称+UID 文本；新增 #profile-modal 展示大头像、昵称、记账第 X 天、UID（复制按钮）、注册日期、绑定邮箱与橙色退出登录。
- 忘记密码链接移入 #change-password-modal 内部（#change-forgot-link），点击先关闭改密弹窗再打开重置密码弹窗；导入/导出合并为一张卡片并改写成用户友好文案。
- 自测：temp/test_v0126.py 10/10；回归 v0125 26/26、v0124 21/21、v0123 27/27、v0122 31/31、v0121 20/20、e2e 21/21；py_compile / node --check 通过。

## v0.12.7-DEV（2026-10-30）

- 图标系统专业化重写：script.js 用 ICON_PATHS（20 个 stroke SVG）+ 分类/账户规则 + 品牌色圆底（entityIconHtml），首页流水 46 行、账户 10 个、账单表 36 行全部渲染圆形图标；自定义图标优先用 <img>，设置应用后 refresh() 即时重绘；顺带修复账单表 categoryLabel(record) 传参错误导致的空分类。
- 个人中心改为大弹窗：头像（相机角标，点击上传，≤5MB）、昵称、记账第 X 天、注册日期、UID+复制、会员/邮箱/手机/微信/QQ 行带 ›、底部橙色退出登录；新增 users.avatar 列迁移、PUT /api/auth/avatar 与受登录保护的 POST /api/auth/avatar/upload（_save_upload_image 复用）。
- admin 后台：html/body 与 .admin-page 改 height:100vh + overflow-y:auto + padding-bottom:80px，长内容可滚到底，发布按钮不再被遮挡。
- 通知中心：.notice-item-head 改 flex + nowrap，时间与展开/收起放入右侧 .notice-side 且 flex-shrink:0，长标题不再把按钮挤成竖排。
- 真实 Chrome CDP 验证（temp/dom_v0127.mjs）：三类列表图标计数、个人中心 8 行信息与记账天数、头像上传回读、通知展开前后状态、admin scrollHeight>clientHeight 均通过。
- 回归：test_v0127 5/5、v0126 10/10、v0125 26/26、v0124 21/21、v0123 27/27、v0122 31/31、v0121 20/20、e2e 21/21；py_compile、node --check 通过。

## v0.13.0-DEV（2026-10-30）

- 全局交互：新增 confirmAction(options) 自定义确认弹窗（Promise<boolean>，Enter 确认、Esc/遮罩取消），替换删除账单/分类/账户/凭证截图/彻底删除 5 处 window.confirm；#settings-btn 点击 180° 旋转 0.62s；.btn/.icon-btn/.cat-item :active 缩放 0.96；悬浮球 mouseenter 立即展开、mouseleave 3 秒收回；手动记账成功后复用右下角气泡（标题「记账成功」，可直接说「改成微信」触发 ai-revise）。
- 记账弹窗分类重构：隐藏 select 保留为状态存储，新增 .cat-grid 大图标网格（entityIconHtml 42px、右上角二级数量角标）与 216px 二级浮层 .cat-flyout（右侧空间不足自动 is-below），浮层含「不细分（直接使用一级分类）」，点一级即默认选中该一级；支出/收入切换自动重绘；点击只切换 .is-active 而不再重建 DOM，避免 event.target 被摘出文档导致浮层被外部点击监听误收。
- 图表看板：侧栏新增【图表】（active 时左侧 3px 橙色渐变竖线），新页面 #page-charts 含左侧二级菜单、顶部年/季/月/周 + 前后翻页、三列收支结余大数字、ECharts 渐变填充折线（smooth 0.32 + areaStyle）与最高/最低/均值三条虚线 markLine、底部支出/收入/结余切换、汇总表（日期/收入/支出/结余 + 合计行）；逻辑独立在 static/charts-v013.js（年 12 月桶 / 季 3 月桶 / 月按天 / 周周一起 7 天），浅色轴 #475569、深色 #cbd5e1。
- 真实 Chrome CDP 验证：temp/dom_v013.mjs + temp/dom_v013b.mjs 覆盖分类网格与浮层、成功气泡（记录已清理）、确认弹窗双路径、四周期标签与行数、翻页、深浅色、图标旋转中间态，全程无 JS 报错。
- 自测：temp/test_v0130.py 5/5；回归 v0127 5/5、v0126 10/10、v0125 26/26、v0124 21/21、v0123 27/27、v0122 31/31、v0121 20/20、e2e 21/21；py_compile / node --check 通过。

## v0.13.1-DEV（2026-10-31，已封版）

> 状态：已打 tag `v0.13.1-DEV`。四阶段全部完成并通过真实浏览器验收（81/81），语义色 / 设置弹窗 / T05 数据完整性 / 图表缓存与翻页四个方向全部落地。

- Step1 用户信息重置修复：头像改存 `static/uploads/avatars/`，uuid 文件名唯一，DB 存相对路径；上传成功后再清理旧文件（避免删了新文件却没落库）；启动即 `refreshProfileFromServer()`，服务重启后头像昵称不丢。
- Step2 收支分类隔离：`categories` 增 `type` 列并幂等回填 `'expense'`；新增 `_seed_income_categories`（工资/兼职外快/投资理财/红包/利息/退款/其他收入）；`ensure_category`/`create_category` 全链路带 type；`renderCategoryGrid` 按收支严格过滤；分类管理新增收支下拉。
- Step3 图表与图标：折线面积透明度跟随主题（深 0.14/0.01、浅 0.22/0.02）；分类管理列表渲染 22px 图标 + 收支彩色标签。
- Step4 账户折叠与「我的」对齐：资产分组可折叠，`grid-template-rows 1fr→0fr` 0.26s 动画 + chevron 旋转 + `aria-expanded` + 点击/键盘双路径；折叠状态按用户存 `ai-accounting-account-collapse::u<uid>`，换账号不串味；`#page-profile` 6 卡片 Grid 等高 + 按钮组 `margin-top:auto` 贴底（用 CSS `order` 把提示语提到按钮上方，未动 HTML 结构）。
- T01 分类 `user_id` 完全隔离：新增 `_migrate_category_isolation()` 9 步幂等迁移（迁移前备份 → 补 6 列 → 回填 user_id=1 → 建 `uq_categories_user` → 再 DROP 旧 `uq_categories`），挂在 `_ensure_user_schema()` 之后、第二段 DML 之前；9 个分类查询函数全部加 `WHERE user_id = ?`；二级分类父级跨用户校验 400；新增幂等 `ensure_category_templates(user_id)`（补缺不覆盖）+ 注册补齐 + `POST /api/categories/ensure-templates`。
- 安全修复 F2：`set_current_user()` 原写 `int(user_id or ADMIN_USER_ID)`，`0 or 1` 求值为 1，公开路径 `set_current_user(0)` 实际以管理员身份查库。改为只判断 `is None`，`0` 保持 `0`。同时修 F3（种子显式收 uid，禁依赖 ContextVar 默认 1）、F5（并发同名 IntegrityError→409）、F6（CREATE TABLE 直接补 user_id/type 双保险）、F12（`_RECORD_SELECT` 补 `category_parent_id`）。

### 冲刺阶段四连（同一版本内完成）

- **阶段一 全局语义色**：`style.css` `:root` 建 9 个语义令牌（`--color-expense/-soft/-strong`、`--color-income/…`、`--color-transfer/…`），`--pos/--neg` 改为别名指向它们，全站 41 处历史 `var(--pos)/var(--neg)` 零改动同步；补齐 15 个「引用了但从未定义」的失效变量。`script.js` 建唯一出口 `window.__chartColors()`（`getComputedStyle` 读真值 + `dark` 由 `data-theme`/`data-mode` 判定，禁止 hex 反推），`chartPalette()` 降为薄封装。`charts-v013.js` 的 `SERIES_META` 改为渲染时取色、`markLine` 三色语义化、修 `palette.line === "#24334a"` 反推深色的 Bug。浅色 `#dc2626/#047857/#64748b`、深色 `#f87171/#34d399/#94a3b8`，对比度全部 ≥4.5:1（`#059669` 白底仅 3.77:1 故改用 `#047857`）。
- **阶段二 设置弹窗精修**：底部说明精简为「自定义图标仅影响当前设备显示，不改变账本底层数据。」并删重复句；图标网格 `minmax(92px,1fr)` + `grid-auto-rows:88px`，选中态绿色边框 + 3px 光环（用语义令牌，深色不被吃掉——原 `[data-theme="dark"] .icon-choice-tile` 同权重把选中态覆盖掉了）；两个下拉 `repeat(2,minmax(0,1fr))` 严格等宽；Checkbox 3 列；三按钮统一 `inline-flex/height:32px` 像素级对齐；去掉图标区内层滚动只留一层。**红块根因**：图标文件本身是 1×1 像素 PNG，被 `object-fit:contain` 放大成 30×30 实心块 → 新增 `guardIconImage()` 退化保护（`naturalWidth ≤2` 或裂图即隐藏 `<img>` 并显示占位 SVG）。
- **阶段三 T05 静默改数据坑**：采用**双清单**架构——`state.recordOnlyCategories` 只装「当前账单自带但正式树已没有」的分类，唯一入口 `categorySource()`：编辑态返回「正式树 + 临时节点」，新增态原样返回 `state.categories`；`resetRecordForm()`/`closeRecordModal()` 清空。`fillCategoryParent()`/`fillCategoryChild()` 显式赋值并在回落时强制补 option，**绝不停在首项**。分类管理新增停用/恢复、合并弹窗（同 type、未停用、非自己）、「已停用」管理区（`?include_disabled=1`），合并/停用失败 Toast 透传后端文案（含「请先恢复上级分类」）。
- **额外修复的两个既有 Bug**：① **图表页数据陈旧** —— `switchPage("charts")` 调的 `renderChartsPage()` 不带 force，命中 `loadRecords()` 缓存；改用 v0.13.0 就写好但从未被调用的 `reloadChartsPage()`（先 `pageState.records=null` 再重渲染）。② **月份翻页在 31 号失效** —— `shiftAnchor()` 用 `date.setMonth(getMonth()+step)`，`10-31` 减一月被 Date 溢出成 `9-31`→进位 `10-01`，月份原地不动；新增 `shiftMonthClamped()` 按目标月最后一天 `Math.min` 钳制，month/quarter 两支改走它。QA 枚举 2026 全年 365 天验证：旧算法月失效 7 天、季失效 5 天，新算法 0 天。
- **版本一致性**：`APP_VERSION_FALLBACK`、`#sidebar-version` 兜底、`index.html`/`admin.html` 全部资源查询串统一 `?v=0.13.1`；两处 `service-worker.js` 缓存名 bump 为 `ai-accounting-v0.13.1`（不改则已装 PWA 的用户会拿到「新 HTML + SW 拦截返回的旧 JS/CSS」）。

### 测试结论（真实 Chrome CDP，非静态自审）

- 阶段一语义色 **24/24**、阶段二设置弹窗 **47/47**（含 620px 矮屏无重叠、深色对比度 7.15~13.86:1）、阶段三自测 **38/38**
- T05 双向断言：**红基线 11/16**（`#category.value` 期望 41 实测 `"1"`）→ 修复后 **27/28**（5 条红全转绿、`135` 正确回填；唯一 FAIL 是上面那个图表缓存 Bug）→ 修完后 **35/35**（含 M1~M7 翻页与 X2 组）
- 阶段四独立验收 **81/81**：F1 头像重启 **27/27**（真进程重启 + 浏览器硬刷新，`naturalWidth=128`、`complete=true`、旧头像替换后 404 且磁盘消失）；F2 图表配色 **29/29**（浅深各一遍，**全站无 `#f97316`/`#6366f1` 残留**，切主题不 reload 即变色）；F3 弹窗 **25/25**；F4 全量回归 +
  五页巡检 console **0** error
- 后端回归：`test_v0131_iso.py` **49/49**、`test_v0131_t05_api.py` **67/67**（含「改分类绝不动钱」：余额 -66.60 → -66.60、全库 `(32,18,10,-4665.8)` 前后一致）
- 老测试：`test_v0130` 5/5、`test_v0126` 10/10、`test_v0125` 26/26（其中 v0125 图标格子断言改为「校验存在正的固定行高」而非写死 88px，避免每次调样式都假红；Grid 断言收窄到 `.icon-choice-grid` 自身块，原来会命中别处 `minmax(78px` 而假绿）
- `py_compile` 3/3、`node --check` 4/4、全站零 `alert()`

### 遗留（不影响本次封版）

- 已知覆盖缺口：季度翻页真正会翻错的是 7-31 与 12-31，今天（10-31）不是触发日，无法在不清系统时钟的前提下留活体证据；已用 365 天枚举证明修复完整
- `max == min` 时「最高」「最低」两个 markLine 标签会重叠，现实数据不会出现（总有空桶），未处理
- 同款 1×1 退化图若被指派给某分类，`entityIconHtml()` 渲染的侧栏/列表图标仍会显示色块；`guardIconImage()` 可直接复用，建议单独排一个任务
- Bootstrap 徽标 `#dc3545` 与 `--color-expense #dc2626` 有极轻微差异，属 Bootstrap 修饰类统一，留待单独任务
- T02~T05 原始 PRD 里的「6 套主题」「图标库扩到 40+」「月度结账单卡」「周期账单模板」未在本轮实现，设计见 `docs/archive/design-v0131.md`

## v0.13.2（前端体验优化，未封版未打 tag）

- 资产页流水：默认全展开但**可手动点击折叠**。折叠态改存内存 Map（`sessionCollapseMaps`），
  初始化不读历史缓存，用户手动点之后本次会话保持，不跨刷新记忆；账户分组折叠仍按原样持久化。
  （第一版误用 `forceExpand` 把渲染钉死成永远展开，等于禁用点击，已撤销）
- 页面切入动效：`@keyframes fadeSlideUp` + `.page.is-entering`，250ms ease-out + `will-change`，
  用 `setTimeout` 而非 `animationend` 收尾（减弱动态效果时动画为 none，事件不触发会让类名永久残留）
- 数字滚动：`animateNumber()`（rAF + easeOutCubic，零依赖）+ `setAmountAnimated()`
  首次出现从 0 滚到目标值；新增 `rollAmountsOnFirstEnter()` —— 核心数字在页面隐藏时就渲染完了，
  首次进入某页才补滚，否则用户切过去动画早已结束、表现为"没效果"。
  作用范围：总资产大数字、7 个账户余额、本月收支三指标、借入/借出/待报销/已报销四卡；流水单笔金额不参与
- 金额格式：`money()` 统一带千分位，消除同屏 `¥2,544.01` 与 `¥2544.01` 混用；
  数字容器加 `tabular-nums` + `nowrap`，滚动全程宽度恒定
- 静态资源版本串与两处 SW 缓存名统一 bump 到 `0.14.0`；同步更新 `test_v0130` / `test_v0126` 版本断言
- 新增文档：`README.md`、`docs/prompts/37-v0131-*.md`、`docs/prompts/38-v0132-*.md`、`docs/video-script.md`
- 自测：`temp/cdp_v0132_ui.py` 真实 Chrome CDP **40/40**；滚动采样到 13 个不同中间值；
  回归 5/5、10/10、26/26、49/49、67/67 全过，console 0 error

## v0.13.3-DEV（投资账户体系 + 双视图看板 + AI 深度适配）

- **Step 1 前置修复**：流水折叠改为「会话内记忆」（内存 Map，初始化不读历史缓存 → 默认全展开，点击可收起，不跨刷新记忆）；数字滚动从「仅首次进入」改为**每次 `switchPage()` 都从 0 重放**，并在首次进入某页时补滚（核心数字在页面隐藏时就渲染完了，动画跑在看不见的页面上等于没有）；静态资源串与 SW 缓存名统一到 `0.13.3`、`APP_VERSION_FALLBACK` 到 `v0.13.3-DEV`。
- **Step 2 数据层与 API**：`accounts.type` 新增（默认 `normal`）；三张新表 `invest_platforms`（用 `account` 存账户名，因为 `accounts` 主键是 `(user_id,name)` 没有单列 id）、`holdings`、`dca_plans`；`_migrate_investment_schema()` 10 步幂等迁移，挂在 `_migrate_category_isolation()` 之后、第二段 DML 之前；**回填改用 `schema_migrations` 标记位**（原先靠"刚补列那一轮"判断，遇到"先落列、后补迁移函数"的库会永远不执行，无法自愈）；`rename_account` / `merge_account` / `delete_account` 补三处级联（否则改名即丢持仓、删户留孤儿）；12 条 `/api/invest/*` 路由全部 `@login_required` + `user_id` 隔离，不存在一律 404。
- **资金口径（决策 B）**：`accounts.balance` = **可用资金**，永不含持仓市值；**买入不写 `records`**，只写 holdings + 扣可用资金，删除按 `cost_total` 退回；勾稽式 `可用资金 + Σ持仓成本 = 累计转入 − 累计转出`；入账口全局唯一（只有 `POST /api/invest/holdings`），AI 只推 `need_confirm` 不写库。
- **Step 3 AI 意图**：`ACTIONS` 加 `invest_buy`，Prompt 字段 16→21（`invest_name/ticker/shares/platform/price`），示例 JSON 全部补齐；SSE 与**非流式兜底路**都要在 `_duplicate_candidate` 之前短路返回 **200 + `need_confirm`**（少做非流式那条，SSE 一失败投资指令就被吞成「AI 无法理解您的指令」）；`_apply_ai_intent` 留 400 保险丝当纵深防御；前端确认卡三重防重复（同步置 `data-locked` + `lockAction` + `setButtonBusy`），实测连点 3 次只发 1 次 POST。
- **Step 4 投资看板**：独立文件 `static/invest-v0133.js`，双 Tab 默认【持仓】、切换只切 class 不重建 DOM（`document.contains` 验证节点同一性）；ticker 小字灰（12px / 饱和度 0.168 vs 名称 15px）；当日盈亏骨架两个独立节点；平台折叠按实体 id 记（非下标）；300ms 防抖搜索实测只发 1 次请求。
- **金额规范化（本轮最核心的修复）**：原先三数（amount/shares/price）无论是否自洽都原样透传，而入库侧 `buy_holding()` 的组合 1 恒命中「`amount = shares×price`」——**用户亲口说的金额从来不是扣款依据**，模型吐矛盾三元组时就是「卡片 1000、实际扣 500」。现改为 `_normalize_invest` 与入库端推导同构：`amount>0` 做最外层闸门（金额主导、由它反推份额或单价），`amount` 缺失时才由份额×单价补出，三者凑不出则**抛错**。
- **「金额只能推导，不能假设」**：`amount` 缺失且无单价时，**不许**用 `price=1.0` 编出金额（用户说"买 100 份"可能实际是 ¥4.5/份花 ¥450，编 1.0 会只扣 ¥100 却记 100 份持仓）。反之 `amount` 有值时可以用 `price=1.0 / shares=amount` 占位，因为扣的钱是用户认过的数。占位时产出 `price_assumed: true`，前端据此隐藏「单价」并显示说明。
- **体验补强**：建仓失败补**字段级行内红字**（`.field-error[data-for]` + `is-invalid` + `aria-invalid`，改动即清；映射不上就只弹 Toast，**绝不把报错挂到不相干的输入框**——旧代码只认「已存在」一个词，而后端用「已有/同名/还有」，所以此前一次都没命中）；持仓行删掉与顶部重复的当日盈亏、无行情显示 `—`、金额与百分比之间补空格；Toast 分档 `success 2400 / warn 3600 / error 4800`；持仓弹窗补 Enter 提交（候选展开时优先选中候选）、Esc 关闭、打开即聚焦代码输入框。
- **其他修正**：`animateNumber` 的 progress 补 `Math.max(0, …)`（rAF 的 `now` 可能早于注册时刻，`Math.min` 只钳上界会闪一帧负数）；账户大类→类型联动改双向（单向会让"先选投资再改资金账户"保存成投资账户）；删除持仓文案去掉手写 `¥`（`money()` 自带，渲染成 `¥¥100.00`）。
- **封版前最终修复**：① **交易日顺延** —— DCA 定投下次扣款日落在周末自动顺延到下一工作日（周六/周日 → 下周一），`investToWorkday()` 前端先纠正、后端再校验，日期框小字实时标注「周末，实际会顺延到…」；② **黄金独立资产类型** —— `INVEST_ASSET_TYPES` 补 `gold`，下拉新增「黄金」（计价单位元/克与基金差异大，混在 `fund` 会让类型分布失真）；③ **扣款来源账户** —— `dca_plans` 新增 `source_account` 列（15 位旧库靠 PRAGMA 判存在后 ALTER，幂等可自愈），建仓可选指定「微信/现金」扣款，校验非同业投资账户且余额充足，`buy_holding` 返回 `transfer` 流水；④ **前端金额联动** —— `investSyncAmounts()`/`investSharesFromAmount()` 三数（金额/份额/单价）实时互推，与后端 `_normalize_invest` 同构；⑤ **自定义下拉组件** —— 深色模式下原生 `<select>` 白底刺眼，扣款来源改为自绘下拉（浅深两套主题）。
- **自测**：迁移 39/39、API 109/109、AI SSE 48/48、前端 fixture 50/50、隔离 49/49、T05 后端 67/67、老测试 5/5 + 10/10 + 26/26；真实浏览器 UI/端到端 31/31、定向复查 17/19 → 修复后复验通过；全程主库 md5 不变（`98867f04…`），业务基线 分类 32 / 账目 18 / 账户 11 / 余额 −4665.8 零变化。**v0.13.3-DEV 封版收尾**：清理测试残留（删「R2来源测试」持仓与 5 条孤儿定投、微信恢复 68.2）后复跑隔离 49/49 + 停用合并 67/67 全绿，真实库零污染；已打 `v0.13.3-DEV` 标签。

## v0.13.4-DEV（邮箱验证码后端 + 东财搜索接入）

- **邮箱验证码落库**：新表 `email_verifications(id, email, code_hash, purpose, attempts, expires_at, created_at)`，由 `database._migrate_email_verification()` 幂等建出（含 `(email, purpose)` 索引）；只存 `sha256(pepper:code)`，`_EMAIL_HASH_PEPPER` 复用 `JWT_SECRET`，明文仅在发信那一刻存在。有效期 300 秒、尝试上限 5 次，次数打满即删行，校验通过即消费，注册码与找回密码码按 `purpose` 隔离。
- **接口**：`POST /api/auth/send-code`（1 分钟防刷 → 429；`secrets.randbelow(10**6)` 取 6 位；先入库再发信）与 `POST /api/auth/verify-code`（过期 / 超次 / `hmac.compare_digest` 哈希比对）。`smtplib.SMTP_SSL(MAIL_SERVER, 465, timeout=10)` 发 `multipart/alternative`（纯文本 + HTML 双版本）；`_build_verification_email()` 单独抽出，为的是不发信也能断言邮件结构。
- **发信失败语义**：配了 SMTP 却发不出去时**作废该验证码并回 502**——否则会留一条用户永远收不到的码，前端还提示"已发送"。未配置 SMTP 时仍 200 + `delivered=false`，验证码打到后端控制台，方便本地联调。
- **东财搜索**：新模块 `invest_eastmoney.py` 代理 `searchapi.eastmoney.com/api/suggest/get`（type=14，免鉴权），`search_eastmoney()` 解析 `QuotationCodeTable.Data` 后按 `Classify`/`SecurityTypeName` 归类 stock/fund/bond/gold 并过滤指数/板块/期货；**进程级 1 秒最小间隔**（`threading.Lock` + 睡够差额）是红线，防止 IP 被东财封。`search_or_fallback()` 只在**异常/超时**时回退 `invest_mock`，空结果不回退（否则"确实搜不到"会被兜底误导）。
- **接口与前端**：`/api/invest/search` 返回双字段（`code/name/category/type` 新契约 + `ticker/asset_type/price/source` 兼容 v0.13.3），AI 确认卡两处 `candidates` 也换成东财（`ai_service._invest_lookup` 保留本地 `lucky_one`，避免流式响应多等最多 5 秒）；搜索框防抖 300ms → **500ms**，placeholder 提示「停手 0.5 秒」；候选点选回填 ticker/name/asset_type 原逻辑复用。
- **顺手修的既有 Bug**：`openHoldingModal()` 把 bootstrap `Modal` 实例当 DOM 传给 `investEnhanceSelects()`，`scope.querySelectorAll is not a function` 被 `await` 吞成 unhandled rejection，平台下拉从未被增强、平台列表也不会加载；改为传 `investHoldingModalEl()`。
- **自测**：邮箱逻辑 28/28（含邮件结构、哈希、防刷、超次、502 作废）、搜索 17/17（真实东财 006679/600519/拼音 gzmt、≥0.95s 间隔、断网降级、401/400）、真实 Chrome CDP 浏览器 20/20（500ms 防抖实测 510~514ms、两只标的候选与回填、5002 断网实例 3.2s 降级 Mock、console 0 error）；`py_compile` 4/4、`node --check` 3/3。真实库零污染（基线 分类 32 / 账目 18 / 账户 11 / 余额 −4665.8 不变）。
- **遗留**：`.env` 里没有 `MAIL_SERVER/MAIL_PORT/MAIL_USER/MAIL_PASSWORD`（实测只有 `ZHIPU_API_KEY`、`CLOUD_STORAGE_TYPE`），真实投递与「收信 + 1 分钟内二次发送被拦截」的活体验收未完成；补齐凭据后跑 `<LOCAL_WORKDIR>\temp\test_v0134_send_real.py` 即自动补验。006679 本地 Mock 字典查不到，离线兜底用例改用 600519。

## v0.13.4-DEV 补丁（搜索固定走 API + 静态资源版本串 0.13.4.1）

- **用户反馈**：只输入标的中文名时搜不到（`m00564`）。排查后确认服务端与东财接口按名称搜索都正常（`贵州茅台`→600519、`广发道琼斯`→6 条基金、拼音 `gzmt`→600519），问题出在**前端可能仍被本地字典劫持**：`investSearchSecurities()` 开头就是 `if (investMockEnabled())`，只要浏览器 localStorage 里残留 `ai-accounting-invest-dev-mock="1"`（v0.13.3 调试时留下的），搜索就只读那份收录不全的字典，表现正是「打中文名没反应」。
- **改法（按用户要求：搜索不靠字典）**：`investSearchSecurities()` 删掉 mock 分支，**永远**请求 `/api/invest/search`；本地字典只保留在后端断网兜底，以后单独做「自动补全标的资料」。`investMockSearch()` 保留但不再参与搜索链路。
- **降级要说清楚**：`invest_eastmoney.search_with_fallback_info()` 返回 `(items, fallback, reason)`；路由在降级时回 `fallback:true` + `notice`，并记 `[v0.13.4][投资搜索][东财不可用，回退本地字典]` 警告；前端把 notice 渲染在候选框顶部（复用 `.invest-candidate.is-empty` 样式）。搜索异常不再静默隐藏候选框，改为显示「搜索失败，请检查网络后重试」。
- **顺手修好的「刷新一次还是旧代码」**：SW 静态资源是 stale-while-revalidate，部署后第一次刷新必然先吃旧缓存。模板里的 `?v=` 全部 bump 到 `0.13.4.1`、两处 SW `CACHE_NAME` 改为 `ai-accounting-v0.13.4-r2`，URL 变了缓存键就失效，一次刷新即可拿到新 JS。
- **自测**：搜索 21/21（新增 `fallback/notice` 断言）、真实 Chrome CDP **37/37**——新增「贵州茅台」「广发道琼斯」按名称搜索、候选命中；新增 `localStorage` 残留 `investMock=1` 时仍走 API 的回归用例；5002 断网实例候选框明确显示「已回退本地字典」；console 0 error。
- **遗留不变**：`.env` 仍缺 `MAIL_*`（91 字节，只有 `ZHIPU_API_KEY`/`CLOUD_STORAGE_TYPE`），真实收信验收依旧 BLOCKED；QQ SMTP 465 连通性已单独验证（TLS 握手 1.35s），缺的只是凭据。

## v0.13.5-DEV（注册安全校验与登录页美化）

- **校验隔离（本轮死线）**：登录与注册共用同一张卡片、同一个 `submitGate()`，v0.12.3 起密码强度是在提交前统一拦的——**只要加上注册规则，老账号（纯数字 `[默认口令已脱敏]`）就会被一起拒掉**。做法是把强度校验从提交主链路里拆出去：`submitGate()` 只剩「账号密码非空」这一条共同前置，注册才额外跑 `validateRegisterFields()` + 滑块闸门，登录分支只 `clearFieldErrors()`。后端同样拆成两个函数：`_register_password_error()`（≥8 位且含字母和数字）只服务 `/api/auth/register`，`_password_strength_error()`（6 位 + 两类字符）继续供改密与找回密码——登录接口**从头到尾没有强度判断**。
- **注册强校验**：密码正则 `registerPasswordError()` 分三档提示（空 / 不足 8 位 / 缺字母或缺数字），文案「密码不能是纯数字，需同时包含字母和数字」直接点出纯数字场景；输入时实时校验、`is-invalid` 红框 + 字段下方红字，一次只提示一条，避免三行红字糊在脸上。
- **确认密码**：`#auth-confirm-password` 放在密码正下方，`.auth-confirm` 默认 `hidden`，只在注册视图显示；切到登录会**清空**它（否则下次切回注册会带着上一个人的残留值）。两次不一致时红字「两次输入的密码不一致」并 `preventDefault` 阻止提交。
- **滑块闸门**：解锁状态是 `sliderUnlocked`，此前只管视觉。新增 `syncRegisterLock()` 统一收口——注册且未解锁时给「发送验证码」「注册并进入」都加 `is-locked` + `disabled=true`，滑块下常驻提示「滑动解锁后，才能发送验证码和提交注册」，解锁即恢复。**踩坑**：发送验证码按钮有 60 秒倒计时，倒计时逻辑自己会写 `button.disabled=false`，直接和闸门抢同一个属性会把锁冲出个洞；改用 `data-counting` 标记倒计时态，disabled 的最终值只由 `syncRegisterLock()` 算（发送成功 / 发送失败 / 倒计时结束三处都改成先改标记再同步）。`sendEmailCode()` 入口另加一道保险，未解锁直接弹 Toast 不发请求。
- **UI 深度美化（Glassmorphism）**：`.auth-card` 从纯白改为 `rgba(255,255,255,0.7)` + `backdrop-filter: blur(18px) saturate(180%)` + 20px 圆角 + 三层柔和外阴影（近距离描边 + 中距离扩散 + 远距离投影），深色模式对应 `rgba(19,28,43,0.66)`，靠 `[data-theme="dark"]` 覆盖而不用媒体查询，跟随应用内主题切换。输入框圆角 10px、聚焦时 `box-shadow` 三层发光（内圈 3px 蓝雾 + 外圈 16px 柔光）并配 `transition`，`.is-invalid` 换成红框红雾。滑块 46px 高、轨道弱化灰底、已滑部分渐变蓝、圆钮渐变 + hover 提亮。主按钮「注册并进入」`linear-gradient(135deg,#4f8cff,#2563eb,#1d4ed8)`，hover `brightness(1.09)` + 上移 1px，`disabled`/`is-locked` 统一灰化降饱和。小屏 `@media (max-width:430px)` 卡片 `max-height: calc(100vh - 28px)` + `overflow-y:auto`，保证不贴边、内容多时内部滚动而不是把按钮顶出屏幕。
- **文案**：昵称 placeholder 改「请输入您的昵称（选填）」；密码 placeholder 按模式切换（登录「请输入密码」/注册「至少 8 位，需含字母和数字」），让规则在输入前就可见，而不是提交后才红。
- **自测**：后端逻辑 11/11（8 位纯数字、纯字母、7 位均 400；`abc12345` 201 且响应不含 `password_hash`；老账号 `[默认口令已脱敏]` 登录 200；改密 `abc123` 仍 200 证明旧规则未被误伤；空密码登录 401 且报错文案里没有强度字样）；真实 Chrome CDP **36/36**——登录 Tab 提交按钮默认可用且 `[默认口令已脱敏]` 能进应用、注册 Tab 两按钮置灰、未解锁点发送实发 0 请求、纯数字/不一致各自红字且 0 请求、滑块解锁后恢复、解锁且合规后注册请求真实发出 1 次、深色卡片 alpha<1 且正文浅色可读、console 0 error；`py_compile` / `node --check` 全过。真实库零污染（验收用户建在临时库，浏览器测试用户结束时删除）。
- **缓存**：`?v=0.13.4.1` → `?v=0.13.5`（index 6 处、admin 3 处），两处 SW `CACHE_NAME` → `ai-accounting-v0.13.5-r1`，`APP_VERSION_FALLBACK` → `v0.13.5-DEV`。

## v0.13.6-DEV（品牌化「智汇账」+ 头像大图 + Logo 多主题）

- **品牌化范围**：`templates/index.html`（title「智汇账 - 您的 AI 资产管家」、meta/apple-title）、`templates/admin.html`、`templates/404.html`、两份 `manifest.json`（name/short_name/description）、`ai_service.py` 的 `NOTIFICATION_PROMPT`、SW 与各 JS 文件头注释，全部换成「智汇账」；`app.py` 新增 `APP_BRAND_NAME`，验证码邮件主题改 `【智汇账】<注册|找回密码>验证码`，发件人用 `email.utils.formataddr` 拼「智汇账 <MAIL_USER>」（直接写中文串会被部分客户端显示成乱码），纯文本与 HTML 正文同步带品牌名。
- **渲染防呆红线**：侧边栏原先是一个大按钮包着「头像 + 名称」，名称位置既可能是昵称也可能是品牌串。改成两段结构——`#sidebar-brand` 放 Logo `<img id="sidebar-brand-logo">` + 昵称 `<span id="sidebar-brand-name">`（**HTML 初值留空**，只由 JS 填），头像单独移到 `.sidebar-tools` 行（左头像 + 右折叠三行杠）。`displayName(user)` 只做两级降级：`user.nickname` → `email.split("@")[0]`，两者都没有才回退品牌名；`updateSidebarUser()` 是文案唯一来源，代码里不存在任何「品牌 + 昵称」的字符串拼接。头像移位的理由是品牌行只有 140px 宽，Logo + 长昵称 + 头像三样会挤爆，昵称靠 `text-overflow: ellipsis` 截断。
- **头像 Lightbox**：`#avatar-lightbox` 固定层（`position:fixed; inset:0; z-index:2000`），背板 `rgba(8,12,20,0.72)` + `backdrop-filter: blur(6px)`，面板 `max-width:92vw; max-height:92vh`、大图 `max-width:86vw; max-height:68vh` 双限幅防溢出；侧边栏头像与个人中心头像都改调 `openAvatarLightbox()`（个人中心入口迁到 Lightbox 的「个人中心」按钮）。关闭三路：右上 X、点空白背板、Esc——三者都走 `[data-avatar-lightbox-close]` 或 keydown 监听；打开时 `body.has-avatar-lightbox` 锁滚动。有头像时把 `<a id="avatar-lightbox-save">` 的 `href` 指向头像 URL（`download="智汇账_我的头像.png"`），没头像时 `href` 摘掉并 `aria-disabled`，下方提示先上传。**踩坑**：X 按钮当初漏了 `data-avatar-lightbox-close` 属性，只有背板能关；而测试又恰好跑了旧模板（见下一条），两个问题叠在一起才暴露。
- **Logo 多主题**：`static/auth-v012.js` 新增 `BRAND_LOGO_KEY="ai-accounting-brand-logo"` 与 8 个文件名常量，`buildBrandLogoGrid()` 拼 4×2 的 48px 圆角缩略图（`role="radio"`，选中态 `is-active` 绿框 `#22c55e` + 勾标），`setBrandLogo()` 写 localStorage 后立刻 `applyBrandLogo()` 同步 `#sidebar-brand-logo` 与登录页 `#auth-brand-logo`；`boot()` 首行与 `buildGate()` 挂载后各调一次，避免首屏闪默认图。设置弹窗的 `shown.bs.modal` 钩子里补 `buildGrid() + apply()`（与既有 `renderIconSettings()` 同处）。`resetSettings()` 顺手把品牌图标复位成 `logo-main.png`。Favicon 与 PWA 图标仍固定指向 `static/icons/*`，不随主题变化——这是需求里明确要求的。
- **设置弹窗滚动**：`#settings-modal .modal-body` 加 `max-height:75vh; overflow-y:auto`，滚动条自绘（webkit + firefox 两套，深色模式单独配色），内容再多也不会把底部按钮顶出屏幕。
- **静态资源**：`?v=0.13.5`→`0.13.6`（index 6 处、admin 3 处），两处 SW `CACHE_NAME`→`ai-accounting-v0.13.6-r1`，`APP_VERSION_FALLBACK`→`v0.13.6-DEV`，侧边栏版本号同步。
- **自测**：逻辑 33/33（标题/manifest/8 张图/邮件主题与发件人/displayName 防呆标记/75vh 与绿色边框）；真实 Chrome CDP **30/30**——侧边栏只显示「昵称小汇」且不含品牌名、标题正确；Lightbox 全屏磨砂 + 92% 限幅 + 下载文件名 + 锁滚动、X/空白处都能关；个人中心头像同样弹出且姓名只显示昵称；网格 8 项 4 列 48px、默认选中唯一、点主题 3 写 localStorage 且侧边栏即时切换、选中绿框；`modal-body` 75vh + auto + 可滚动；刷新后主题与昵称都不丢、登录页 Logo 跟随主题；昵称为空的用户降级成邮箱前缀；console 0 error。真实库零污染（两个浏览器测试用户结束时删除，库里仍是 2 个真实账号）。
- **踩坑**：`--no-reload` 启动的 Flask 会缓存 Jinja 模板，改完 HTML 不重启就测，CDP 拿到的是旧 DOM（本次「X 关不掉」一半是这个原因）。另：`database.create_user()` 第二参是**已哈希**的密码，直接传明文会让登录一直 401。

## v0.13.7-DEV（数据越权修复 + 侧边栏重构 + PWA 图标）

- **越权红线（最高优先级）**：新注册账号的「待报销」卡片显示老用户 ¥20.00 却能点开空明细，根因是 `database.get_statistics()` 里两个报销聚合的 WHERE 只写了 `type='expense' AND is_reimbursable=1`，**漏了 `user_id`**，把全库报销单算成了同一个数字；明细走 `list_records()` 本身按用户过滤，于是出现「有金额、无明细」。补齐 `WHERE user_id = ? ... AND deleted_at IS NULL` 后二者口径一致；借入/借出两卡走 `list_debts` 本就带 `d.user_id`，全库 SQL 复核确认只有这一处泄漏。
- **侧边栏重构**：`#sidebar-brand` 拆成「Logo + 固定文案「智汇账」」两件，昵称整体下移到新的 `.sidebar-user` 横排（头像在左、昵称在右，`-webkit-line-clamp:2` + `overflow-wrap:anywhere` 处理超长昵称）；`#sidebar-toggle` 从品牌行挪进独立的 `.sidebar-tools` 并 `justify-content:center`，DOM 顺序落在用户区之后，与下方导航图标垂直对齐。
- **头像交互降级**：侧边栏头像的点击从「开大图」改为「开个人中心」（`bindProfileUi()` 里换成 `openProfileModal`），个人中心弹窗内的 `#profile-avatar-btn` 才是 Lightbox 入口；Lightbox 底部删掉「个人中心」按钮，只留「保存至本地」（主色渐变 + 下载图标）与「更换头像」（次级描边），容器 flex 居中。
- **后台 UID**：`database.list_users()` 补 `u.id` 与 `record_count` 子查询，新增只读接口 `GET /api/admin/users`（访问密码 + JWT 双层鉴权）；admin.html 新增「用户管理」Tab，表格首列 `.user-uid` 渲染 `#<id>`，并展示昵称/邮箱/手机号/账目数/注册时间。
- **PWA 图标**：用 Chrome CDP + canvas 把 `logo-main.png` 缩放出 `icon-192 / icon-512 / apple-touch-icon(180) / favicon(64) / icon-maskable-512`，两份 manifest 追加 1024×1024 真实 Logo 条目，`index.html` head 补 `apple-touch-icon`，两处 SW `CACHE_NAME` 升 `ai-accounting-v0.13.7-r1` 并把 Logo 加入预缓存；模板 `?v=0.13.6` → `0.13.7`。
- **自测**：逻辑 `temp/test_v0137_logic.py` **51/51**（A 用户待报销 60/已报销 100、B 用户四卡全 0 且 `list_records()==[]`、`/api/admin/users` 401/200 与 uid、manifest 与 5 张 PNG 尺寸解析、SW 缓存名、侧边栏与 Lightbox 结构）；真实 Chrome CDP `temp/cdp_v0137_test.mjs` **37/37**（新账号四卡全 0 + 待报销空明细、品牌区只显示「智汇账」、用户区横排与两行省略、汉堡按钮在用户区下方居中、点侧边栏头像只开个人中心、个人中心内点头像才开大图、Lightbox 仅两按钮、manifest/apple-touch-icon/SW 缓存、后台输密码解锁后用户管理显示 UID、console 0 error）。
- **踩坑**：headless Chrome 默认 800×600，侧边栏在该宽度会折叠隐藏昵称，验收必须先 `Emulation.setDeviceMetricsOverride` 到 1440×900；`compareDocumentPosition` 不能拿 DOMRect 调用；后台接口单测要同时带 JWT（`_identity_guard`）而不只是访问密码。

## v0.13.7-DEV 终极补丁（移动端响应式 + 云同步强制刷新 + PWA 全屏化）

- **移动端骨架**：新增末尾 `@media (max-width:768px)` 大段，`.sidebar{display:none!important}` 改为固定底部 `.mobile-tabbar`（5 键、`repeat(5,minmax(0,1fr))`、`env(safe-area-inset-bottom)` 补安全区、z-index 1040），`.main` 满宽、`.content` 底部留 `--mtab-h + 20px` 防遮挡；顶栏改两行 grid（标题/操作一行、搜索独占一行），`.tooltip` 与 `title` 类浮层全部关掉。底栏与侧边导航共用 `switchPage()`，两侧 `.active` 同步。
- **栅格降级与防挤压**：`.dash-grid/.charts-grid/.assets-split/.bills-layout/.chart-shell/.profile-grid` 统一单列；首页/资产页原先靠 `display:flex` + 内部滚动铺满一屏，手机端改 `display:block; overflow:visible` 走整页自然滚动；`.btn{white-space:nowrap}`，`.panel-head/.panel-tools/.profile-actions/.export-actions/.modal-footer` 等按钮组补 `flex-wrap:wrap; row-gap:8px`，修掉截图里「新增账 / 户」被压断行的问题；`.modal-dialog` 限宽 `calc(100% - 20px)`。
- **FAB 与图表**：FAB 抬到 `calc(var(--mtab-h) + 16px + env(safe-area-inset-bottom))`——**必须写 `.fab, .fab.fab-menu` 两段类名**，基础样式与 ≤575.98px 断点都是 `.fab.fab-menu`（还有一条 `bottom:18px`），单写 `.fab` 实测被盖回 18px；图表页 `.chart-shell` 单列后侧边标签转顶部横排（胶囊按钮 + `overflow-x:auto`），`.chart-canvas` 满宽、高度 306→232px，指标值降字号。
- **文案与云同步**：「我的」页「账本只存在本机 SQLite…」改为「账本数据已安全同步至云端…可导入/导出备份」，导出提示同步改口径，避免自相矛盾；`#sync-btn` 与新增的顶栏 `#sync-btn-mobile` 共用 `data-sync-trigger`，处理器从 `notifyComingSoon` 换成 `forceCloudSync()`：`loadCategories()` → 复用 `refresh()` 全量拉取 → 重渲染（图表页 active 再 `reloadChartsPage()`）→ 成功 Toast「云端数据已强制刷新并覆盖本地显示。」；`is-syncing` 期间 `svg` 旋转 0.9s、`aria-busy`、`disabled` 防重入。
- **PWA**：两份 manifest 统一 `display:standalone`、`orientation:portrait`、`start_url/scope:/`、描述改「云端同步」；style.css 末尾补 `@media (display-mode: standalone)`（隐藏版本号、`.profile-tips`/`.export-hint`、`overscroll-behavior-y:none`）；两处 SW `CACHE_NAME` 升 `ai-accounting-v0.13.7-r3`，模板 `?v=0.13.7.2`。
- **自测**：`temp/cdp_v0137_mobile.mjs` 真实 Chrome CDP **54/54**（iPhone 12 Pro 390×844 DPR3 + 桌面 1440×900 回归）：侧边栏隐藏/底栏 5 键贴底满宽、无横向溢出、首页/资产/账单/图表单列、按钮 nowrap 与父容器 wrap、FAB 在底栏之上、图表撑满卡片内容区且 canvas 不溢出、文案替换、云同步旋转态 + 指定 Toast + 按钮复位 + DOM 重渲染、manifest 三项与 standalone CSS 规则、桌面双列/侧边栏/顶栏同步按钮不回归、console 0 error。
- **踩坑**：① CSS 特异性——`.fab` 覆盖不了 `.fab.fab-menu`（见上）；② headless Chrome 的 `Emulation.setEmulatedMedia` 模拟 `display-mode` 不生效（`matchMedia` 恒 false），standalone 规则只能断言下发的 CSS 文本，真机效果需用户清站点数据后重装确认；③ 计算样式里 `height:auto` 永远解析成像素，断言「不留固定高度」要改判 `grid-template-columns` 与子元素堆叠关系；④ 越界断言必须跳过 `overflow-x:auto` 祖先（表格横向滚动容器会误报）。

## v0.13.8-DEV 终极补丁（移动端真机适配 + 借贷/报销业务闭环）

- **移动端真机兜底**：SW `CACHE_NAME` 升 `ai-accounting-v0.13.8-r1`、模板全部 `?v=0.13.8` 一次击穿缓存；`viewport` 加 `viewport-fit=cover`；`@media (max-width:768px)` 再兜一层——`.sidebar{display:none!important}` 强制隐藏、`.mobile-tabbar{padding-bottom:calc(6px + env(safe-area-inset-bottom))!important}` 防 iPhone 小白条、`input,textarea,select,.form-control,.form-select{font-size:16px!important}` 防 iOS 聚焦放大、`.content` 底部同步留安全区；standalone 模式下顶栏补 `env(safe-area-inset-top)`。
- **借贷数据模型**：`debts` 新增 `repaid` 列（已还本金，默认 0，幂等迁移），`_row_to_debt()` 统一算出 `remaining = max(amount - repaid, 0)`，`update_debt()` 改金额时把 `repaid` 夹到不超过本金，避免出现负剩余。
- **还款闭环**：`database.repay_debt(debt_id, amount, account, date)` 单事务完成——校验已结清 / 超额（报「不能超过剩余待还」）/ 账户存在 → 借入生成 `expense`（分类「借入还款」）、借出生成 `income`（「借出收款」），备注形如 `借入还款 #28 · 张三` 关联债务 ID → 按账户效果扣减余额 → 累加 `repaid`，还满置 `status='paid'`。接口 `POST /api/debts/<id>/repay`，返回 `已结清` 或 `已还 x，剩余 y`。
- **报销闭环**：`database.reimburse_record(record_id, amount, account, date)` 校验 `is_reimbursable`、金额缺省为剩余、账户存在 → 生成 `income`（「报销入账」）且备注 `报销入账 #297 · 团建垫付` → 累加 `reimbursed_amount`；接口 `POST /api/records/<id>/reimburse`。
- **明细卡片重写**：`openStatDetail()` 不再拼单行文本，借入/借出拉 `/api/debts` 全量、待报销/已报销遍历 `is_reimbursable` 支出，渲染 `.stat-card`（联系人/日期/本金/剩余待还/状态徽章 + 还款结清、编辑、删除）；已结清卡片 `is-settled` 置灰 + 标题删除线且不再给还款按钮；无记录渲染 `.stat-empty`。新增三个弹窗（`#debt-repay-modal`/`#reimburse-modal`/`#debt-edit-modal`）与 `openRepayModal/submitRepay/openReimburseModal/submitReimburse/openDebtEditModal/submitDebtEdit`，操作后 `refresh()` 并 `reopenStatDetail()` 原地重绘。
- **自测**：`<LOCAL_WORKDIR>\temp\test_v0138_logic.py` 27/27（部分还款 40、超额拒绝、还清置 paid、借出收款 income、报销部分与全额、未开报销/已报完拒绝、流水备注含 ID）；`<LOCAL_WORKDIR>\temp\cdp_v0138_test.mjs` 35/35（iPhone 12 Pro 下 16px 字号、安全区 padding、viewport-fit、?v=0.13.8、SW r1；卡片三按钮、还款 40 后微信 −40 且卡片剩余 60、还清置灰、报销入账、空状态、桌面回归、console 0 error）。
- **踩坑**：① `findRecordById()` 原来用 `item.id === recordId` 严格比较，而 `data-id` 取出来是字符串——卡片上的「标记为已报销」点了毫无反应（`openReimburseModal(null)` 直接 return），改成 `String()` 比对；② `16px` 防缩放必须 `!important`，否则被 `.form-control` 的 14px 盖掉；③ 明细弹窗重绘后旧按钮节点已脱离文档，测试点击必须重新查询；④ 还款弹窗复用同一实例时，二次打开要重新读剩余金额，不能沿用上次输入值。

## v0.13.9-DEV（视觉重构 + Toast 重做 + 分类清洗 + 帮助反馈落地）

- **UI 视觉与体验重构**：登录页新增 Canvas 粒子背景（`auth-v012.js` 的 `#auth-bg-canvas`，`requestAnimationFrame` 驱动、`devicePixelRatio` 适配、`prefers-reduced-motion` 与低性能设备直接 `display:none` 降级），并在登录卡片磨砂化之外补齐「悬浮感」——卡片 `hover` 抬升 + 柔光、主按钮渐变高亮；首页/资产/账单/图表统一加载骨架屏（`.is-skeleton` + 灰条占位），把「先闪一下 0 再跳数字」的观感改成「结构先到位、数据再填入」；顶栏改磨砂（半透明底 + `backdrop-filter`），滚动时内容从下面透出而不是被硬切。
- **Toast 系统重构**：废除原来的纯色实底，改半透明磨砂 + 边框描边 + 层叠阴影；文案库换成 Kaomoji（`TOAST_EMOJI`，**严禁 Emoji**，只用颜文字），业务原文保留在副行，主行只放表情与短句；关键修复是**单实例强制清理**——新提示出现前先 `clearToastStack()` 销毁旧实例与定时器，解决连续操作时多条 Toast 叠在一起、读起来像一句话被拼成两段的 Bug。
- **数据清洗与分类重构**：重写初始分类字典（`database.py` 的 `CATEGORY_SEEDS`），删掉「早餐/午餐/晚餐」「地铁/公交」这类拍脑袋分组，改为按真实记账场景组织的更细粒度二级分类；同时新增**历史脏分类清洗**——把纯数字名、空名（典型如「213」）的孤儿分类识别出来并迁移其账单到「其他」，回收站（软删除）里的账单同样纳入引用统计，避免恢复一条旧账又把「213」带回来。
- **帮助与反馈系统落地**：系统设置弹窗原本把「联系我们 / 意见反馈 / 快捷帮助 / 快捷键」直接铺在页面上，改造成独立 pane 并按顶部 Tab 隔离显隐；意见反馈从内嵌表单改为独立磨砂 Modal；发送按钮加 10 秒防刷（倒计时 + `disabled`，避免连点轰接口）；移动端/长内容全部收进 `<details>` 式折叠块（FAQ 手风琴），弹窗高度不再被 FAQ 顶爆。
- **自测**：登录页粒子在 `prefers-reduced-motion` 下不启动、骨架屏在数据到达后全部移除、Toast 连发三次只剩一条、帮助内容初始 `display:none` 且切 Tab 正确、分类字典无纯数字项；`node --check` / `py_compile` 全过。
- **缓存**：两处 `CACHE_NAME` → `ai-accounting-v0.13.9-r1`，模板 `?v=0.13.9`。

## v0.14.0-TST（业务修复 + 顽固 UI 屠戮 + 文档补全，候选发布版）

- **核心业务修复①：总资产漏算投资市值**。`list_accounts()` 原来只返回 `accounts.balance`，投资账户的持仓市值（`holdings.shares × price`）从来没被合并进去，于是「总净资产」比真实资产少掉一截。改为 `LEFT JOIN (holdings ⋈ invest_platforms GROUP BY p.account)` 额外下发 `market_value` 与 `total = balance + market_value`，**`balance` 语义保持不变**（仍是可用资金，行内编辑与投资看板照旧用它），只在「总资产 / 资产页账户总额」处改用 `total`。口径与 `_row_to_holding()` 完全一致：`current_price > 0` 用行情价，否则回落 `cost_price`。演示账号实测 528,257.26 → 710,607.26。
- **核心业务修复②：快捷修改账户余额**。新增 `database.adjust_account_balance()` + `POST /api/accounts/<name>/adjust_balance`：单事务内先算 `diff = new - old`，`UPDATE` 覆盖余额，再按差额**裸插**一条 `records`（收入/支出，金额取绝对值，带用户填的备注与分类）。关键点：**不能直接调 `add_record()`**——它内部走 `_apply_effects` 会再把差额加一次余额，结果变成 `new + diff`。差额绝对值 < 0.01 时不生成 0 元流水。前端在资产页账户行、余额大卡片、「投资看板 → 可用资金」三处提供入口，共用同一个磨砂 Modal（调整后余额 / 是否生成账单 / 备注 / 分类，默认「账户余额修改」+「其他」）。
- **顽固 UI 屠戮**：① 资产、账单、图表三个页面的左右双栏改为**各自独立滚动**（外层不再整页滚动，`overflow` 下沉到列容器），长列表不再把整页顶得乱跳；② 侧边栏折叠按钮极简重构——删除文字节点与动态 Tooltip 文案逻辑，只留 20px 图标，展开态左对齐 20px、折叠态居中（`#app.is-collapsed` 与兼容类名双套选择器并列）；③ 全局纯蓝按钮统一磨砂化（半透明底 + 描边 + 轻阴影，深色模式单独配色）；④ 修「卡片底部按钮悬空」——`.panel` 改 `flex-direction: column; height:100%` + 末子元素 `margin-top:auto`，并发现真正元凶是 `.panel + .panel { margin-top:16px }` 这条 v0.05 的通用相邻兄弟规则误伤；⑤ 图标实时预览修复（选图后立刻回填，不必保存再刷新）。
- **后台整合**：`admin.html` 把「AI 反馈与记忆 / AI 记忆库 / AI 纠错与反馈中心」三个 Tab 合并为单一入口「AI 大脑管理」，内部左右分栏（左记忆库、右纠错审计）+ 下方反馈通栏；记忆库补示例与空态引导，反馈列表限高独立滚动。
- **演示数据构建**：新增 `temp/generate_demo_data.py`，全部走 `database.py` 高层 API（`set_current_user(uid)` 绑定，保证余额联动与 user_id 隔离），生成 `<TEST_EMAIL> / [演示口令已脱敏] / 智汇账体验官`：326 条账单（2026-10/11 占 69.9%，覆盖餐饮/交通/购物/娱乐/居住/医疗/人情/工资/兼职/理财 10 类，含真实备注、6 笔转账、4 条借贷）、2 个投资账户与 3 个持仓（005827 / 006679 / 600519）。写库前自动备份，结束后做余额勾稽与「其它用户零变化」断言。
- **交互解耦**：手动记账（填表保存）与 AI 气泡彻底解绑——成功后只弹普通 Toast「记账成功」，气泡里那个「哪里不对直接说，比如：改成微信」的输入框只属于「AI 快记」，避免用户以为还要再跟 AI 对话一轮；同时把 `refresh()` 收敛为「所有记账入口的最后一步」，尾部强制 `refreshRecentPanel()`，并在记账成功后清空全局搜索词（残留关键词会让近 7 天按关键词过滤，看起来像没刷新）。「近 7 天账单」新增折叠开关（默认展开，状态记 localStorage）。
- **自测**：真实 Chrome CDP `temp/cdp_v0140_tst5.mjs` **20/20**（默认展开 → 折叠 `display:none` → 恢复；手动记账 0 气泡、Toast 命中、近 7 天 52→53 且能在文本里读到新账；搜索无结果时近 7 天空态、记账后自动清空搜索并恢复列表）；总资产 / 改余额 / 三处按钮几何另有 `cdp_v0140_tst3.mjs` 30/30、`cdp_invest_cash.mjs` 13/13、`cdp_bigger_adjust.mjs` 15/15。`node --check` / `py_compile` 全过，测试账单按唯一备注清理、演示数据零污染。
- **缓存**：两处 `CACHE_NAME` → `ai-accounting-v0.14.0-tst5`，模板与 manifest 全部 `?v=0.14.0-tst5`，`APP_VERSION_FALLBACK` = `v0.14.0-TST`。
- **踩坑**：见 `docs/bugs-and-solutions/05~09`——SW 双份版本号不同步、Bootstrap Tooltip 吞 `title`、`[hidden]` 被 `display:flex!important` 压过、动态 DOM 让 `div:last-child` 贴底失效、手动记账误触 AI 气泡。

## v0.14.3.2（邮箱强校验 + 邮件时间戳修复 + 手机号修改实装）

- **邮箱格式强校验**：原先注册/找回密码/设置内重置三处只判空，`4231414@qq.cpm` 这种错后缀会直接打到后端并真实退信。`auth-v012.js` 新增 `EMAIL_TLD_WHITELIST`（com/cn/net/org/edu 等常见后缀）与 `isEmailFormatValid()`（长度上限、单个 `@`、本地段点号规则、逐段 label 校验、TLD 白名单），配 `flagEmailFormat()` 统一 Toast「邮箱格式不正确，请检查拼写」并写行内错误位；`submitGate`/`sendEmailCode`/`sendResetCode`/`resetPassword`/`forgotSendCode`/`forgotSubmit` 六处入口全部前置拦截。注册按钮在滑块解锁前是 `disabled`、点击不派发，所以另外给 `#auth-email`、`#forgot-email`、`#reset-password-email` 挂了 `blur`/`change` 守卫，失焦即拦。
- **验证码邮件 1970 时间戳**：`_build_verification_email()` 与 `_build_feedback_reply_email()` 只设了 Subject/From/To，缺 `Date` 头，客户端按无头处理回落到 1970-01-01（极易被判垃圾邮件）。两处都补 `msg["Date"] = formatdate(localtime=True)`；实测生成头为 `Wed, 11 Nov 2026 21:34:50 +0800`，真实发信 `delivered: true`。云端另执行 `timedatectl set-ntp true` 校准服务器时钟。
- **修改手机号（全栈）**：后端 `database.update_user_phone()` + `PHONE_PATTERN`/`_normalize_phone()`（剥 `+86`/`0086`/空格/短横线，空串即解绑），`PUT /api/auth/profile` 从「只改昵称」重写为 nickname/phone 双字段、都没传回 400；前端个人中心「手机」行改为弹磨砂 Modal（`static/v01432.css`，`backdrop-filter: blur(18px) saturate(150%)`，支持解绑、Enter 提交、575.98px 断点收成整行），成功后回写 localStorage 与个人中心打码展示，Toast「手机号更新成功」。
- **自测**：`py_compile` / `node --check` 全过；接口侧 `12345`→400、`13800138000`→200、`+86 139-0013-9000`→归一化 `13900139000`；CDP `temp/cdp_v01432_test.mjs` **19/19**（`.cpm` 失焦即 Toast 且零请求、合法邮箱可发码、磨砂弹窗与打码回显）；另用 `<TEST_EMAIL>` 真实走登录→改号→`/api/auth/me` 回读，结果一致后已复位号码。
- **版本 / 缓存**：`APP_VERSION_FALLBACK` = `v0.14.3.2`，两处 `CACHE_NAME` → `ai-accounting-v0.14.3.2`，模板与 manifest 全部 `?v=0.14.3.2`，新样式 `v01432.css` 一并进预缓存。
- **踩坑**：注册页提交/发码按钮在滑块解锁前 `disabled`，靠按钮 `click` 做拦截永远测不到，必须挂 `blur`；`.cpm` 教训说明「只校验有没有 `@`」等于没校验，白名单才能挡住拼写错的顶级域。

## v0.15（四大模块并行：移动端 UI / AI 识别精度 / 原图识别后压缩 / 投资 K 线）

- **移动端 UI（Agent A）**：头像入口根因是 `#sidebar-avatar` 挂在侧边栏内、移动端侧栏隐藏后无处显示——在 topbar 新增 `#topbar-avatar`，复用同一套 `applyAvatar()`/`openAvatarLightbox()`（未造第二套数据源）；筛选面板改「默认收起 + chip 展开」，8 项控件/重置/统计全保留；新增 `v01435.css` 暖色令牌与卡片层级。头像靠左微调用三列 `grid-template-areas:"avatar title actions"/"search search search"` 把头像放到最左列（x 140.4→12，与搜索框左对齐），纯 grid 无绝对定位 hack，桌面 `display:none` 零回归。CDP 红基线 8/10→15/15，9/9 位置断言通过。
- **AI 文本识别（Agent B）**：SYSTEM_PROMPT 补「中文大写/口语金额按数值填」（两元=2、一块五=1.5）、转账缺账户/无金额/非法 type 的归一化兜底（绝不 502）、confidence 分档；真实 venv 测 66 case，历史踩坑（人名含数字、日期含数字、多轮全量覆盖与余额回滚）均修复；薄弱项仍是账户/联系人召回与 confidence 校准（已排后续轮）。
- **AI 图像识别 + 压缩顺序（Agent D）**：VISION_PROMPT 加转账判定、双时间禁令（取转账时间不取收款时间）、人名逐字照抄、category 非空、单号抗干扰、真实图 few-shot + 视觉专用 JSON 容错；5 张真实财付通截图准确率 4/10→10/10。链路改「前端原图直传（readOriginalImageFile）→ 视觉模型识别原图 → 识别成功后服务端 Pillow 压缩落盘（21.2%）」，5MB 改告警线、20MB 硬上限，Pillow 缺失降级原图不回滚账目；端到端 15/15。
- **投资 K 线（Agent E）**：新增 `/api/invest/kline`（日/周/月 klt=101/102/103、前复权）、`/api/invest/quote`、`POST /api/invest/quotes/sync` + 30 分钟进程缓存 + 东财失败降级 mock（永不 500）；ECharts candlestick + 成交量副图、三周期 Tab、双 Y 轴/tooltip OHLC+涨跌幅/dataZoom、涨红跌绿；30 分钟自动同步（页面隐藏跳过）+ 手动刷新防抖。接口 38/38、uid 隔离与「只改 current_price 不碰余额」断言通过；真机 CDP 待补。
- **踩坑**：多 agent 并行改同一文件（`ai_service.py`/`app.py`）被覆盖两次——收尾必须 grep 自身标记 + 对方标记双向确认；app.py 图片区与 K 线区共存时，任一 agent 不得整段覆盖对方区块。
- **版本 / 缓存**：`APP_VERSION_FALLBACK` = v0.15，SW `ai-accounting-v0.15`，模板与 manifest 27 处 `?v=0.15`，旧标记 0；commit `d2381b9` 推 main，云端已部署并核验 `{"version":"v0.15"}`。
- **依赖**：requirements 新增 `Pillow>=10.0`（不装则压缩降级原图落盘）。

## v0.15.2（多智能体并行三轮收尾：移动端二级页 / 文本召回 / 图像去重 / 图标体系 / 资产页布局）

- **移动端二级页（Agent A，`12bff12`）**：账户详情不再"在下方堆叠出流水"，改为点账户给 `#page-assets` 加 `.is-account-open`，CSS 把**已有的** `.assets-right` 变 `position:fixed;inset:0;z-index:1052`（复用同一份 DOM，不复制详情页）；`.assets-left` 用 `visibility:hidden` 保高度。返回栈统一收敛到 `history.back()` 单一入口 + `popstate` 判定，连点两次只入栈一层；行内三按钮收敛进 `⋯` 菜单；`.main` 与 `#page-assets` 双滚动容器都记录/恢复。P1 让 `#record-detail-modal`/`#stat-detail-modal` 在 ≤768px 全屏化。32/32 断言。
- **AI 文本识别（Agent B，`118b7fc`）**：账户/联系人召回 83.3%→**100%**（包含关系兜底 + 支付宝余额/屈臣氏 few-shot）；unknown 示例 confidence 95→20；无金额改 `need_confirm` 不 502；多轮补改加 `is_revision` 让 `amount=0` 交后端继承，不猜数。
- **AI 图像识别 + 去重（Agent D，`73eedd2`+`6207582`）**：31 张真实截图 字段级 94.5%→**97.3%**、类型 100%、500/502=0；分类改「闭集白名单（取自 `/api/categories`）+ `_clamp_vision_category()` 确定性收敛」，空 0 / 闭集外 0；`trade_no` 入 VISION 输出并落库（28 位漏位仍 72.2%，读错回落三元组不影响正确性）；去重三层落地：`sha256` exact / 三元组 possible / 单号优先，**实测同一笔截图 dHash=4、不同账单 dHash=0，证明整图相似度不可用作判据**；真浏览器 `DOM.setFileInputFiles` 连传两次 6/6。
- **图标体系（Agent F，`6ff6ba5`）**：`static/icons/entity/{account,category}/*.svg` 15+60 个本地矢量，微信 `#07c160` 双气泡、支付宝 `#1677ff` 方块为官方 logo；`ENTITY_ICON_FILES` + `iconSrcOf()` + `has-logo/is-tiny`，优先级「用户上传图 > 本地 SVG > 旧 `ICON_PATHS` 兜底（21 key 保留）」；静态断言 11/11、CDP 59/59、entity 图标零 404。
- **资产页布局修复（Agent G 二轮，`441435a`）**：`#biz-v0151-root` 固定 880px 把 `.assets-split` 挤成 0，1440×900 下「我的账户」整块不可见。修法：≥1024px 时 `#page-assets.active{overflow-y:auto}` + `.assets-split{flex:0 0 auto;height:calc(100vh - var(--topbar-h) - 48px)}`，业务面板顺排到下方由整页滚动揭示；顺带修移动端 `.account-row-sub` 被 `white-space:normal` 拆成「储蓄账/户」。
- **踩坑**：① `.is-entering` 动画的 `transform` 会让 `#page-assets` 成为 `fixed` 包含块，开二级页前必须移除；② `#global-marquee` `z-index:7000` 贴顶 24px，fixed 层需 `--zhz-stack-top-extra` 单独补；③ 手动 patch 模板丢一个 `-->` 会吞掉整段 section；④ `import app` 未设 `ZHZ_SQLITE_PATH` 会重写主库（G/F 各踩一次，均用 `records.db.bak-*` 逐字恢复）；⑤ 多 agent 并行提交导致 `main` 与并行分支分叉，收口必须 ff 对齐后再 bump。
- **版本 / 缓存**：`APP_VERSION_FALLBACK` = v0.15.2，SW `ai-accounting-v0.15.2` / `ASSET_VERSION=0.15.2`，模板与 manifest 共 33 处 `?v=0.15.2`，旧串残留 0。

## v0.15.3（2026-11-18）

- **默认分类扩充（Agent F，`336b6b2`）**：`CATEGORY_SEEDS` 8→20 个一级、二级 57 个，`其他` 保持 0 子项兜底；二级子分类在记账浮层加 22px 图标（复用 `entityIconHtml("category", name, 22)`），新增 `show`/`cloud` 两个 twemoji 图标；`CATEGORY_ICON_RULES` 补齐「宠物/演出/洗车/宽带/机票/纸尿裤」等优先规则。收入侧维持 6 条不变（「转账」是 `TRANSFER_CATEGORY` 常量，不是收入分类，刻意不加）。
- **设置页与主题（Agent A，`2416af3`）**：主题从一维 `data-skin` 升级为二维 `data-skin × data-mode`，5 主题 × 2 模式共 10 套令牌（补齐 `midnight+light`、`classic/amber/mint/violet + dark`），正文对比度 12.8–14.7:1；品牌图标由 55 款收敛为 8 款（`logo-main.png` + `logo-theme-1..7.png`），47 个 `brand-*.svg` 删除并加 `brandLogoFile()` 回落；用户端整块移除「权限管理」面板与 `bootPermissions()` 调用（不再请求 `/api/admin/admins`）；设置弹窗 ≥1024 固定 920×680、≤768 全屏（必须同时打平 `.modal-dialog-centered` 的 `min-height`）；侧边栏 5 个导航图标换成可区分的线性图标。
- **K 线副图修复（Agent E，`645db1b`）**：定位到「偶尔异常」的真因——场外基金走净值聚合，`_aggregate_fund_nav` 里 `volume` 恒为 0，全 0 数据配 `yAxis.scale:true` 被 ECharts 算成 0~1，于是底部出现 `0/0.5/1` 刻度。修法：无成交量时整块不生成副图（grid/xAxis/yAxis/bar 均不落地，dataZoom 只挂主轴），有成交量时副图 `axisLabel.show:false` + `min:0`，grid 按画布实测高度分配，dataZoom 固定底部。基金 41/41 断言、ETF 双图正常。
- **存量用户分类补种（协调方）**：v0.14.0 的补种标记已用过一次，20 组新分类对存量用户不可见（终审阻断项 B-2）。新增 `_migrate_v0153_new_categories()` + `schema_migrations.taxonomy_v0153` 标记，**只补 `V0153_NEW_DEFAULT_CATEGORIES` 里的名字**，不重跑全量补种（否则用户删掉的旧分类会复活）；新行 `sort_order` 按 id 回填。隔离库实测：uid1/90/93 一级 9→21、uid76 8→20，二次运行 0 条（幂等），主库 md5 不变。
- **迁移备份目录平台化（协调方）**：`MIGRATION_BACKUP_DIR` 原写死 `<LOCAL_WORKDIR>/temp/db-backup`，Linux 云端建出字面量目录且备份从不落地。改为 `ZHZ_MIGRATION_BACKUP_DIR` 可覆盖、POSIX 默认 `/opt/backups/db`、Windows 维持原路径。
- **版本 / 缓存**：`APP_VERSION_FALLBACK=v0.15.3`、SW `ai-accounting-v0.15.3`、`ASSET_VERSION=0.15.3`、49 处 `?v=0.15.3`、`docker-compose` 镜像标签同步，旧 `?v=0.15.2` 残留 0。

## v0.15.4（2026-11-18 · 主题跨设备同步 + 设置页历史登录设备 · 已上线）

- **后端（零 DDL）**：复用现有 `app_settings(key TEXT PRIMARY KEY, value TEXT)`，新增 `GET/PUT /api/user/theme` 与 `GET /api/user/login-devices`；key 约定 `user_theme:<uid>` 与 `login_device:<uid>:<sha1(device|browser|city)[:16]>`。同 UA/IP 指纹重复登录只刷新 `last_at`，列表最多 10 条并自动裁剪；接口只回设备、浏览器、城市、时间四字段，绝不泄露 IP、经纬度、UA 原文或 token。城市解析走 py-ip2region 离线库，内网→「本机」，xdb 缺失/查询异常→「未知地区」，全程 try/except 不阻断登录。
- **前端**：`templates/index.html` 首帧前注入服务端主题，登录/刷新后按账号拉取；本地写先生效再 300ms 防抖回写，断网零报错；设置弹窗「账户与密码」新增只读设备面板，三态齐全（正常 / 暂无记录 / 暂时无法获取），独立脚本 `static/login-devices-v0154.js` 按需加载，弹窗仍锁 920×680。
- **验收**：隔离库主模式 26/26、xdb 降级 4/4；真实后端双 Edge profile 端到端 24/24（设备 A 发 PUT、设备 B 全新 localStorage 自动变琥珀暗色、刷新首帧前落地、console 0 error、/static 0 个 4xx、1440×900 与 390×844 零横向溢出）；替身台补三态 26/26。主库 md5 全程 `211d49e67eaf25c9383b2d6d116e18a7`。
- **部署 / 回滚**：备份 `/opt/backups/pre_themesync_20261118-164257.tgz`（排除 records.db 与 venv）；只传 11 个改动文件并 `systemctl restart zhihuizhang`。线上核验 `/api/version=v0.15.4`、54 个静态资源全 200、登录 uid=3、新接口 200、通知 49 / 未删除账单 1962（另有 1 条软删除，原始行 1963）、`0.15.4.1` 残留 0。回滚：`cd /opt && tar xzf /opt/backups/pre_themesync_20261118-164257.tgz && systemctl restart zhihuizhang`。
- **踩坑**：① PyPI 没有 `ip2region`，能装的是 `py-ip2region`（模块名仍为 `ip2region`）；官方新版 xdb 已改名 `ip2region_v4.xdb`，v3 五段格式为 `国家|省|市|ISP|国家码`，必须按第 2 段是否为 `0` 分派，否则城市取成省名。② `import app` 会跑既有 `init_db()` 迁移，给副本补 `image_hash/trade_no`，所以「表结构不变」要在 init 后取基准再与接口调用后比对；主库必须靠 `ZHZ_SQLITE_PATH` 完全隔离。③ Headless Edge 只能 `--headless`，关闭 Service Worker 要 `delete Navigator.prototype.serviceWorker`（`defineProperty(undefined)` 会让 script.js 崩）；闪烁断言用 `performance.getEntriesByType('paint')` 比 MutationObserver 时间戳。④ 版本号是硬规则：业务版本钉死 `v0.15.4`，资源指纹 `?v=` / `ASSET_VERSION` 升到 `0.15.4.2`，`CACHE_NAME` 保持 `ai-accounting-v0.15.4`；`invest-v0133.js` 里一处内联样式地址最容易漏改。

---

## v0.16（2026-12-04 · 对标木桐记补齐 7 项功能）

- **功能要点**：标签 / 预算 / 分账 / 分期 / 合并 / 首页卡片 / 退款七项记账能力落地；同批补齐记一笔常用金额与最近分类、账单筛选 chip 与单边金额筛选、移动端账单卡片流、图表视图记忆与"较上期"对比及全屏查看、借贷 / 定存 / 发票台账、手机端 8 项 UI 修复。
- **验收**：发版提交 `faf9281` 入库；功能点对照本系列逐版本记录核对，版本四项一致。
- **版本 / 缓存**：`APP_VERSION_FALLBACK` = `v0.16`，SW `CACHE_NAME` = `ai-accounting-v0.16`，`ASSET_VERSION` = `0.16`，模板 / manifest `?v=0.16`。

## v0.16.1（2026-12-05 · 移动端地址与校验提示修正）

- **功能要点**：移动端默认 API 地址改为新服务器；本地校验失败提示不再拼网络错误文案（`toastValidation` + exclusive 屏蔽随机副文案）；发票台账汇总条类名统一。
- **验收**：提交 `0403ea2`、`cd2c0a4` 后由 `75fb1f7` 发版；提交说明明确以「一次刷新生效」为发版检查目标，四项已从提交核对一致。
- **版本 / 缓存**：`APP_VERSION_FALLBACK` = `v0.16.1`，SW `CACHE_NAME` = `ai-accounting-v0.16.1`，`ASSET_VERSION` = `0.16.1`，模板 / manifest `?v=0.16.1`。

## v0.16.2（2026-12-05 · 投资总览上线）

- **功能要点**：新增投资总览聚合能力，"我的"页加入口与弹窗，展示市值 / 成本 / 盈亏 / 账户分组 / 持仓明细，遵循国内习惯涨红跌绿。
- **验收**：功能提交 `ef4b565`，发版提交 `ba228f3` 说明 CACHE_NAME / ASSET_VERSION / 全站 `?v=` 同步；四项已从提交核对一致。
- **版本 / 缓存**：`APP_VERSION_FALLBACK` = `v0.16.2`，SW `CACHE_NAME` = `ai-accounting-v0.16.2`，`ASSET_VERSION` = `0.16.2`，模板 / manifest `?v=0.16.2`。

## v0.16.3（2026-12-05 · 账小幽交互上线）

- **功能要点**：吉祥物设计稿定稿（Z+4 复合品牌标、圆钝矮耳、小椭圆鼓包手、5.5px 描边、三姿态）；聊天接口复用记账语言模型自由对话、不落库；交互集成气泡头像 / 聊天面板 / 抚摸 / 拖拽 / 四套表情 / 设置项 / 主题适配 / AI 按钮跟主题。
- **验收**：设计 `4de0668`、接口 `38e7d01`、造型 `76fc11e`、集成 `e70426e` 后由 `5930e4e` 发版；四项已从提交核对一致。
- **版本 / 缓存**：`APP_VERSION_FALLBACK` = `v0.16.3`，SW `CACHE_NAME` = `ai-accounting-v0.16.3`，`ASSET_VERSION` = `0.16.3`，模板 / manifest `?v=0.16.3`。

## v0.16.4（2026-12-05 · FAB 定稿造型 + 大小调节修复）

- **功能要点**：悬浮按钮换定稿完整造型（手 + Z4 胸标 + 细描边）；大小调节 40/48/54 改走变量，刷新后设置保持。
- **验收**：功能提交 `06122c0`，发版提交 `270eacc` 说明全站 `?v=` 同步；四项已从提交核对一致。
- **版本 / 缓存**：`APP_VERSION_FALLBACK` = `v0.16.4`，SW `CACHE_NAME` = `ai-accounting-v0.16.4`，`ASSET_VERSION` = `0.16.4`，模板 / manifest `?v=0.16.4`。

## v0.16.5（2026-12-06 · 造型统一与后端加固）

- **功能要点**：造型统一、细描边、青绿胸标、暗色对比度修复、表情线条收细；尺寸按视口比例缩放且 resize 幂等；面板关闭 / 右键降透明；聊天后端加 10/min、60/h、并发 2 限制、502 分层错误与双桶重试。
- **验收**：功能提交 `5fefdb7`，发版提交 `63c1fb5` 说明 CACHE_NAME / ASSET_VERSION / 全站 `?v=` 同步；四项已从提交核对一致。
- **版本 / 缓存**：`APP_VERSION_FALLBACK` = `v0.16.5`，SW `CACHE_NAME` = `ai-accounting-v0.16.5`，`ASSET_VERSION` = `0.16.5`，模板 / manifest `?v=0.16.5`。

## v0.16.6（2026-12-06 · 发现性、对话式记账与无障碍）

- **功能要点**：首次展开一次性手势引导（7 天过期）；移动端四入口径向短标签；设置页账小幽分组前置；读屏状态播报与键盘替代操作；对话式记账先解析预览、用户确认才写库，confidence<70 黄牌提示；聊天本地持久化 16 轮、预算情境白名单；待机立体旋转；后端 parse-record 零写库、非 JSON 降级闲聊、429 加 code。
- **验收**：功能提交 `4339647`，发版提交 `1fde733`；四项已从提交核对一致。
- **版本 / 缓存**：`APP_VERSION_FALLBACK` = `v0.16.6`，SW `CACHE_NAME` = `ai-accounting-v0.16.6`，`ASSET_VERSION` = `0.16.6`，模板 / manifest `?v=0.16.6`。

> `0.16.7` / `0.16.8` 为跳号，未单独发版；版本序列从 `v0.16.6` 直接到 `v0.16.9`。

## v0.16.9（2026-12-06 · 真实数据流式聊天与传图记账）

- **功能要点**：聊天接入真实账目事实块与首页预算，逐字流式输出；立体侧转；传图记账；吉祥物尺寸无级调节；设置二级导航。
- **验收**：提交 `dbc23b1` 直接携带版本号；四项已从提交核对一致。
- **版本 / 缓存**：`APP_VERSION_FALLBACK` = `v0.16.9`，SW `CACHE_NAME` = `ai-accounting-v0.16.9`，`ASSET_VERSION` = `0.16.9`，模板 / manifest `?v=0.16.9`。

## v0.16.10（2026-12-06 · 真 3D 吉祥物与图片面板）

- **功能要点**：真 WebGL 3D 形象（胸标 Z+4 浮雕、耳内淡薄荷）；FAB / 聊天头像按设计稿补色；手机端四按钮改球心等距圆环，修复按钮错位；应用内图片选择器（白名单 + multiple + objectURL 容错）。
- **验收**：提交 `8793393` 说明全站版本号与 CACHE_NAME / ASSET_VERSION 同步；四项已从提交核对一致。
- **版本 / 缓存**：`APP_VERSION_FALLBACK` = `v0.16.10`，SW `CACHE_NAME` = `ai-accounting-v0.16.10`，`ASSET_VERSION` = `0.16.10`，模板 / manifest `?v=0.16.10`。

## v0.16.11（2026-12-07 · 修复吉祥物发灰）

- **功能要点**：3D 待机暖光导致白身渲成米灰（225,220,212）；身体渐变硬编码设计稿色并去主题变量，关闭 3D 待机、恒显 SVG，去亮度 / 灰影 / 降透明。
- **验收**：提交 `845bad4` 记录修复后身体中心 RGB 255,255,255，与设计稿通道差 0，V8 独立 19 项全过；四项已从提交核对一致。
- **版本 / 缓存**：`APP_VERSION_FALLBACK` = `v0.16.11`，SW `CACHE_NAME` = `ai-accounting-v0.16.11`，`ASSET_VERSION` = `0.16.11`，模板 / manifest `?v=0.16.11`。

## v0.16.12（2026-12-07 · 恢复扇形四入口）

- **功能要点**：恢复左上 90° 固定偏移表（正左 / 左上 30° / 上偏左 60° / 正上），删掉 8 方向评分布局；改圆形最小间隔判据，避免按钮叠在一起；聊天徽标恢复 18px 小圆标并用 CSS calc 固定在球右上 6px，热区 44px。
- **验收**：提交 `2c199be` 记录 app.py / service-worker.js / index / admin 同步；四项已从提交核对一致。
- **版本 / 缓存**：`APP_VERSION_FALLBACK` = `v0.16.12`，SW `CACHE_NAME` = `ai-accounting-v0.16.12`，`ASSET_VERSION` = `0.16.12`，模板 / manifest `?v=0.16.12`。

## v0.16.13（2026-12-07 · 扇形收紧与底部导航避让）

- **功能要点**：半径改为按相邻 30° 弦长加约 0.22 倍球径计算（桌面空隙 108px→61px，手机 55px→46px）；按钮比例 0.6→0.78、下限 34→36（手机 34→43px，桌面 50→64px）；`mascotClamp` 计入底部导航高度。
- **验收**：提交 `3c94ccd` 实测 200% 档球底 779.5 < 导航顶 785；四项已从提交核对一致。
- **版本 / 缓存**：`APP_VERSION_FALLBACK` = `v0.16.13`，SW `CACHE_NAME` = `ai-accounting-v0.16.13`，`ASSET_VERSION` = `0.16.13`，模板 / manifest `?v=0.16.13`。

## v0.16.14（2026-12-07 · 提示气泡跟随定位）

- **功能要点**：按吉祥物圆心与按钮矩形算四向候选位，夹进视口并避开球体；气泡栈改 JS 写 left/top，短句不再拉伸；手机气泡 328px→258px。
- **验收**：提交 `34198ce` 记录 Node mock DOM 跑 5 视口 × 5 球位 × 2 气泡高度 = 50 组，断言「在视口内 / 不压幽灵 / 距球 ≤20px」50/50 PASS；四项已从提交核对一致。
- **版本 / 缓存**：`APP_VERSION_FALLBACK` = `v0.16.14`，SW `CACHE_NAME` = `ai-accounting-v0.16.14`，`ASSET_VERSION` = `0.16.14`，模板 / manifest `?v=0.16.14`。

## v0.16.15（2026-12-07 · 公告横幅与桌面首击修复）

- **功能要点**：首页公告横幅收起态一行 + 详情展开，文案与 `docs/停服公告.md` 逐字一致，收起态用会话存储记忆并补焦点管理；修复桌面 hover 已展开时首次点击误收起；清理 5 个扇面死函数、3 个死字段及被覆盖的样式规则（约 68 行）。
- **验收**：提交 `23ff2f6` 说明交接文档上传清单 8→10（补 style.css / script.js）；四项已从提交核对一致。
- **版本 / 缓存**：`APP_VERSION_FALLBACK` = `v0.16.15`，SW `CACHE_NAME` = `ai-accounting-v0.16.15`，`ASSET_VERSION` = `0.16.15`，模板 / manifest `?v=0.16.15`。

## v0.16.16（2026-12-07 · 聊天徽标可发现性）

- **功能要点**：首访徽标呼吸两次 + 渐隐光环（一次性标记，reduced-motion 静态光环）；AI 主动消息 / 长任务完成时显示数字角标，点开清空；补 aria 属性和焦点归还；C1 验收 P2 把 `chatHintPulse` 改用 `transform: scale`，避免与 hover 缩放相乘。
- **验收**：提交 `005b3bc` 记录三条红线未碰（无圆环、徽标仍 CSS 固定、球不自由拖拽），几何四函数与公告横幅未动；四项已从提交核对一致。
- **版本 / 缓存**：`APP_VERSION_FALLBACK` = `v0.16.16`，SW `CACHE_NAME` = `ai-accounting-v0.16.16`，`ASSET_VERSION` = `0.16.16`，模板 / manifest `?v=0.16.16`。

## v0.16.17（2026-12-08 · 语音记账、流式 UI、高级看板与成本文档）

- **功能要点**：麦克风入口 + 语音转文字填入输入框（不自动入账）；打字机式流式回复；预算卡"距离月底还有 X 天，今日建议消费不超过 Y 元"动态提示、消费人格标签、图表月底预测虚线；补充 `docs/cost-analysis.md` 成本口径文档。
- **验收**：发版提交 `17a7fdc` 入库；本系列最新已发布版本，四项已从提交核对一致。
- **版本 / 缓存**：`APP_VERSION_FALLBACK` = `v0.16.17`，SW `CACHE_NAME` = `ai-accounting-v0.16.17`，`ASSET_VERSION` = `0.16.17`，模板 / manifest `?v=0.16.17`。

## v0.16.18（2026-12-08 · 讯飞 WAV 全链路与公告形态）

- **功能要点**：语音从浏览器录音重采样为 16kHz/16bit/mono WAV，后端接讯飞 IAT，识别文字只填输入框、用户确认才入账；补齐用户版更新公告。补丁 `.18.1` 把停服公告从整块横幅改为单行滚动通知，避免长期占首屏。
- **验收**：提交 `98d8670` / `7ddebdb`；语音全链路证据见 `docs/语音记账交付报告-v0.16.19.5.md`。
- **版本 / 缓存**：四处版本位均同步 `0.16.18` / `0.16.18.1`。

## v0.16.19（2026-12-08 · AI 功能设置与语音可见性）

- **功能要点**：新增 AI 功能设置面板，聊天面板加大，聊天语音与识别文字状态条可见；修讯飞 IAT v2 帧格式与 WAV 头剥离、错误码透传（`.19.1`）；气泡贴球对齐由 197px 修到 12px（`.19.2`）；金额改 Barlow 字体、手机底部中央加严格居中的记账键（`.19.4`）。补丁 `.19.5` 修 AI 弹窗语音按钮上半部按不住：状态条常驻占位 + `setPointerCapture` + `pointerleave` 12px 容差，五个高度点全部可录、按钮位移 0。
- **验收**：提交 `9508c95` / `95f2be5` / `a4bdec6` / `22f52db` / `7d6b32e`；独立浏览器验收 11/11，真实讯飞音频闭环非 mock。
- **版本 / 缓存**：四处版本位同步到 `0.16.19.5`。

## v0.16.20（2026-12-08 · 财务洞察与月度结单）

- **功能要点**：新增商业级财务洞察报表（趋势预测、6 月对比、桑基图、消费人格卡）与沉浸式月度结单、一键导出 PNG。
- **验收**：提交 `a6580b2`；图表与结单均按双端截图逐项核对。
- **版本 / 缓存**：四处版本位同步 `0.16.20`。

## v0.16.21（2026-12-08 · 全站统计口径统一）

- **功能要点**：账单「不计入收支」后全站统计口径一致；手动账隐藏 AI 纠错入口；关闭叉左对齐、入口卡增密、通讯录内新增、结单风格统一、饼图环形切换、翻页快捷键、吉祥物嘴 logo 分离、说话动画按输出触发、公告并入黄条、账小幽只讲近 6 月事实。补丁 `.21.1` 修小头像嘴 logo 净距到 2px+，并让月份范围表述与真实数据一致。
- **验收**：提交 `cbee495` / `ede21c5` / `2389f35`；移除未引用的 `motion-v0154.*`（本地保留、页面零加载）。
- **版本 / 缓存**：四处版本位同步到 `0.16.21.1`。

## v0.16.22（2026-12-09 · 卡片体系与封面）

- **功能要点**：我的页卡片统一、结单改 720×900 小窗、攒钱省钱目标与首付去硬编码、借贷汇总卡三态切换、整卡可点、八款官方封面可由用户直接点击设置、跑马灯回归管理端。
- **验收**：提交 `79dde55`；卡片等高校验 0px 偏差。
- **版本 / 缓存**：四处版本位同步 `0.16.22`。

## v0.16.23（2026-12-09 · 资产与订阅扩展）

- **功能要点**：黄金每日金价、订阅自动扣款与 5 天提醒、日程农历与节假日、账户三类型（普通/信贷/亲情）、投资收益卡、资产明细浮层、账户管理表单与编辑卡片布局。补丁 `.23.1` 修账户余额提示三态（普通账户不再误显亲情文案）、切换即时刷新，并把黄金/投资收益卡注册进封面库。
- **验收**：提交 `7b1a42d` / `5985737`；双端 DOM 断言无 4xx/5xx。
- **版本 / 缓存**：四处版本位同步到 `0.16.23.1`。

## v0.16.25（2026-12-09 · 手机端重排与账小幽治理）

- **功能要点**：按竞品规范重排手机端（一屏入口 4.5→15）、深色模式对比度修复、账小幽 P1/P2/P3 治理（编造金额硬校验、prompt 示例泄漏、占位符白名单与口令复述）、日历农历与白边修复。U14「滚动收菜单」维持现状。
- **验收**：提交 `7f47ad2`；M2 独立验收深色 P0 修复后复验通过。
- **版本 / 缓存**：四处版本位同步 `0.16.25`。

## v0.16.26（2026-12-09 · 五卡封面与避让）

- **功能要点**：结单/黄金/投资收益封面入口补齐，五卡全通；根治 `background` 简写 + `!important` 静默覆盖背景图（同一坑出现 4 次）；资产 hero 改暖琥珀；吉祥物静止态按遮挡降透明、滚动态淡出并保留四护栏；双 ¥ 符号与触控 44px。
- **验收**：提交 `7a6f2fb`；F1 终验 27/27 PASS，线上 `/api/version` = v0.16.26，主库 sha256 `b3a71862…a5c557` 零变化。
- **版本 / 缓存**：四处版本位同步 `0.16.26`。

## v0.16.27（2026-12-10 · 多币种、投资收益历史、手机端收口）

- **功能要点**：多币种全链路（D1 后端 161 种法定货币 + Frankfurter 汇率 + netWorth 统一换算 CNY；D2 前端符号/精度适配，默认 CNY 逐字不变）；投资收益历史快照（K2 `holdings_daily_snapshot` + 2 API，K4 前端三档周期改走服务端、首日 `insufficient` 如实显示）；我的页顶部账户概览（P1，用户名/UID/账户数/净资产，桌面零增高）；手机端三项收口（幽灵拖动单一 left/top 坐标系、加号只在 `mascot-off` 出现且四入口与电脑端同构、记账改全屏页）；四入口触控热区 36→44；资产页点账户进全屏二级页（2.4，复用 v0.15.2 `.assets-right` 栈）；底栏重排为 首页/日历/资产/图表/我的（2.5，日历面板单节点搬运，桌面归位）；资产卡右侧白圈根因（`.assets-hero::after` 两处白色圆删除）。发版前追加：加号右移 84px 避开钢笔态 #fab（原被 z1050 完全盖住点不到，菜单展开时加号让位）；「编辑卡片」文字胶囊改 32px（手机）/30px（桌面）圆形铅笔图标；资产 hero 三圆按钮间距 6→10px。
- **验收**：D1 102/102、D2 19/19+28/28、K2 38/38、K4 54/55（唯一 FAIL 为 K5 把桌面 128px 契约误套到手机 88px 网格，口径裁定后为 PASS）、P1 50/50、K1b 白圈逐像素消除、Q1 57/57（`q1_after.json`）+ 四角热区 44px；Q2 修 `mascotClamp` 收起态不再乘 1.05，四角实测 gap 8.23~9.00（口径 8±1）；桌面 1920 逐字段几何不变、像素 diff 0；主库 sha256 `b3a71862…a5c557` 全程零变化。
- **版本 / 缓存**：四处版本位同步 `0.16.27`。

## v0.16.27.1 / v0.16.27.2 / v0.16.27.3（2026-12-10 · 我的页顶部、图标、配色与图表工具栏补丁）

- **功能要点**：抵消 `.content` 的 14px 顶部 padding（我的页无页头，卡片被下推）；「常用功能」标签行由 88px 网格行压到 24px，去掉身份卡与图标区之间的空白带；真实头像从 44px 居中绘制改为 `cover` 铺满 72px 白圆，顶栏头像 `object-position` 下移避免裁脸；月度结单/投资收益/黄金三卡的封面按钮不再霸占 40px 图标槽，恢复各自线性图标，封面入口缩成右上角 24px 半透明图标；入口卡由纯白卡 + 黑图标改为五色浅底 + 低饱和彩色线性图标，编辑按钮同步暖色；图表页时间维度与月份导航改上下两排居中；入口卡「月度结单」「导入导出」文案收短不换行。
- **验收**：390 真机截图确认卡顶距顶栏 1px、标签行 24px、三卡图标一致、头像铺满、卡底有色、图表月份导航居中（x82~308，中心 195）；console 0；桌面 1920 不受影响；主库 sha256 不变。
- **版本 / 缓存**：四段式补丁 `0.16.27.1` → `0.16.27.2` → `0.16.27.3`，四处版本位与 SW 字面量同步。

## v0.16.27.4（2026-12-10 · 手机切页性能）

- **功能要点**：`currency-v027.js` 的 MutationObserver 由 rAF 逐帧全 DOM 扫描改为 140ms 尾去抖；只处理含 `¥` 的文本变动；每 4 秒全量扫描改成仅同步状态，页面重新可见时才全扫。`syncFromAppState()` 改节流 + 每批扫描 force 一次，消除「每扫到一个金额就遍历 1968 条记录」的 O(N²)。吉祥物正文矩形只扫当前 active 页并缓存 200ms。图表页以 `records:changed` 脏标记决定是否 force 重取 4 个洞察接口，纯切页复用缓存。
- **验收**：真实 Edge CDP、390×844、隔离库。资产页首次切换脚本 157.5→37.6ms、LongTask 72ms→0；首页 40.2→27.1ms；图表纯切页 API 请求 4→0，`records:changed` 后仍重取 4；Q1 57/57 全 PASS，console 0，主库 sha256 不变。
- **版本 / 缓存**：四段式补丁 `0.16.27.4`，四处版本位与 SW 字面量同步。

## v0.16.28（2026-12-10 · 多币种默认关闭 + 主货币 + 外币视图）

- **功能要点**：多币种默认关闭；用户开启后选主货币（161 种），全站金额按主货币换算；关闭时金额逐字回到原 `¥` 口径，币种 UI 全部撤掉。用户录入的外币原值保留在库，在我的页新增「外币」入口按币种分组查看原币账户/流水与折合主货币金额。后端复用 `app_settings` 的 `currency_pref:<uid>`（零 DDL），新增 `/api/currency-pref` / `/api/foreign-currencies`，`/api/accounts/net-worth` 增 `enabled`/`currency` 与 `raw`/`converted` 双口径。前端设置区由 JS 注入，偏好变化派发 `currency:pref-changed`；净资产符号跟随主货币。
- **验收**：后端 A1 66/66（含关闭态逐位兼容、USD 主货币、非法值 400、亲情账户排除、汇率失败 missing）；前端 B1 31/31（关闭零接管、开启 USD/EUR、持久化、双端 console 0、性能优化不回退）；外币视图 B2 41/41（入口默认隐藏、15 张旧卡几何不变、手机/桌面浮层、空态）；主控集成 15/15（跨模块真实后端：默认关→开 USD→外币卡可见→CNY 折算→关闭还原）；Q1 双端 57/57；主库 sha256 不变。
- **版本 / 缓存**：三段式功能版本 `v0.16.28`，四处版本位与 SW 字面量同步。
- **已知限制**：记账/债务/投资弹窗内部金额仍是原币提示；ECharts 画布内文字不随主货币换算（不在 DOM）；折叠分组统计小字沿用旧 CNY 口径。

## v0.16.28.1（2026-12-10 · 手机端巡检补丁）

- **功能要点**：主控巡检 360/390 五页 + 弹窗，确认四个问题并修掉：全局跑马灯盖住设置弹窗标题；首页预算卡 `已花/预算/剩余` 竖排错位；首页图表标题 `近 30 天支出趋势` 被 82% 宽 chart-box 截断；吉祥物 opacity 0.35 压住图表/账户行/账单行。修复为弹窗期间隐藏跑马灯、预算卡两列重排、标题短文案「近30天趋势」、数据区采样命中后吉祥物 opacity 0.08（保留可点性与菜单/拖拽 hold 语义）。
- **验收**：C2 34/34 + 性能 7/7（吉祥物采样均值 0.45ms，切页无新增 LongTask）；主控集成 15/15（弹窗标题 12px、已花/预算标签与数值同行、剩余独立右列、三页数据区 opacity 0.08、非数据区不淡出、双端 console 0）；Q1 57/57；主库 sha256 不变。
- **版本 / 缓存**：四段式补丁 `0.16.28.1`，四处版本位与 SW 字面量同步。
- **已知限制**：首页 chart-box 仍是 82% 宽横滑，第二张图内部文字在边缘会被裁一半（属横滑设计，本轮未改）。

## v0.16.28.2（2026-12-10 · 手机端收尾）

- **功能要点**：修掉 `.28.1` 遗留的两处 + 一处新发现：首页 `.chart-box` 由 70% 改 100% 整屏宽，横向滑动保留并加纯 CSS 双圆点提示，第二张图完整可读；多币种说明文案收成一句并补 10px 留白，390/360 打开即完整可见；弹窗打开时 `body.modal-open #bubble-stack{display:none!important}`，吉祥物气泡不再压住说明文字，关弹窗后恢复。
- **验收**：D1 51/51（390/360/1920，canvas 未拉伸、scrollWidth==innerWidth、桌面几何不变）；D2 24/24（说明完整、留白≥9.6px、开关语义不变）；D3 双向对照（弹窗内气泡 display:none 且不相交，关闭后恢复）；主控集成 13/13；Q1 57/57；主库 sha256 不变。
- **版本 / 缓存**：四段式补丁 `0.16.28.2`，四处版本位与 SW 字面量同步。
- **已知限制**：滑动提示是静态双点，不随滚动高亮当前页；这是纯 CSS 方案的取舍，避免再动 JS。

## v0.16.28.3（2026-12-10 · 360px 设置 tab）

- **功能要点**：`@media (max-width:375px)` 下把 `#settings-modal .settings-tabs` gap 收到 4px、`.settings-tab` padding 8px 6px / font-size 12px。360 可用宽 328，改前四 tab 内容宽 345、第 4 枚右缘越界 17.4px；改后内容宽 290.2、右缘余量 37.8，无滚动无裁字。
- **验收**：D4 21/21；主控复核四枚 tab right=100/176/252/306.2 <= 容器 344、scrollWidth==clientWidth==328、console 0；390/1920 像素与几何零变化；Q1 57/57；主库 sha256 不变。
- **版本 / 缓存**：四段式补丁 `0.16.28.3`，四处版本位与 SW 字面量同步。

## v0.16.29（2026-12-10 · 手机端真机问题五连修）

- **功能要点**：① 日历农历/节日手机端一律换行，删掉右侧同排试算，兼容系统字体放大；② 账户列表分组 `flex:0 0 auto`，修掉 `.account-groups` 限高 60vh 时分组被压缩、最后一行被下一组白底盖住；③ 手机账户二级页隐藏 `#account-records`，余额卡与记一笔保留，桌面流水不变；④ 净资产卡图片按钮移除、剩余按钮缩到 28px，点卡片空白即可打开封面选择器，弹窗新增「当前封面」区块（官方/自定义/空态），上传后即时显示；⑤ 我的页身份卡右上角新增 44×44 齿轮设置按钮，桌面隐藏。
- **验收**：E1 日历多宽+字体压测、E2 五档+3 倍行压测、E3 手机/桌面双向、F1 23/23、F2 改前改后 0 差异；主控集成 13/13 + Q1 57/57；console 0，主库 sha256 不变。
- **版本 / 缓存**：三段式功能版本 `v0.16.29`，四处版本位与 SW 字面量同步。
- **已知取舍**：账户详情隐藏流水后余额卡下方留白较多；封面选择器滑动提示仍为静态双点。

## v0.16.30（2026-12-11 · 手机端排版与口径总收口）

- **功能要点**：① 日历字体统一为中文优先字族，数字与中文同族，农历防重叠逻辑不动；② 资产页默认隐藏右栏账单，点账户进全屏详情才显示该账户流水，返回再隐藏，767/768/769 断点精确；③ 图表页顶部压缩（趋势卡 y 557.8→292.5），隐藏消费人格卡；④ 净资产换算卡与 hero 口径一致，问号显示按币种占比/主要币种/汇率/借贷调整；⑤ 我的页「系统设置」卡移到常用功能网格首位；⑥ 吉祥物不再压金额，账户三钮保持 28px 视觉但命中 44px，账户详情控件不重叠，全站触控热区补齐。
- **验收**：G1 30/30、H1 24/24 + 4/4、H2 13/13、H3 31/31、I1 27/27、J1 27/27、J2 42/42、J3 16 上下文；主控集成 20/20 + Q1 57/57 + 切页无 LongTask；console 0，主库 sha256 不变。
- **版本 / 缓存**：三段式功能版本 `v0.16.30`，四处版本位与 SW 字面量同步。
- **已知取舍**：日历格 360 宽仅高度 ≥44（宽度 39.7，硬撑会横向溢出）；相邻顶栏命中盒边缘有 4px 交集但不抢中心点击；账户详情二级页隐藏顶栏 AI/主题/搜索入口，返回即恢复。

## v0.16.31（2026-12-11 · 第二波审计收口）

- **功能要点**：① K1B 边界复查 0 问题；② K2B 2 个 P2（Toast 盖住头部、记账校验第二个错误落在视口外）已修，错误改为列表呈现并可滚动看到；③ K3B 7 条已修：字体放大下图表工具栏 / 账单行溢出、mtc / hero / 底部＋ / 横屏控件热区、通知标题；④ L1 修日历农历旧缓存显示（v026 资源名绕缓存 + CSS 强制 below / 中文字体兜底）；⑤ N1 修 hero 金额换算，与净资产换算卡同口径。
- **验收**：M1 71/71、M2 2 视口、M3 64/64、L1 21/21；主控集成与 Q1 由主控随后跑，先写「待主控复核」。
- **版本 / 缓存**：三段式功能版本 `v0.16.31`，四处版本位与 SW 字面量同步。

## v0.16.32（2026-12-13 · 清债补丁）

- **功能要点**：① 余额卡币种口径显式化——多币种开启且主币≠账户原币时，label 由「余额(CNY)」改为「余额(CNY→USD)」，原币信息保留、折算数字有币种交代；关闭或多币相同则维持「余额(CNY)」。实现只改 `static/account-page-v031.js` 的 `data-cur` 赋值，读 `window.__curV028.prefs()`，不动金额换算、不碰 `currency-v027.js`。② 删孤儿 `motion-v0154.css/js`（模板零引用，已被 mutong-v0156 取代）并撤 selfcheck 白名单。③ 修更新公告「尚未部署」的过期事实；`Release/` 进 gitignore；`design/zhangxiaoyou-3d*` 源资产入库。
- **根因**：CSS `::after { content:"(" attr(data-cur) ")" }` 输出币种，`currency-v027` 的 TreeWalker 扫不到伪元素；原设计只读账户原币，导致「余额(CNY) $1,802.21」两套口径挤一行。不是"label 写死"的 bug，是信息组织问题。
- **验收**：主控真实 Edge CDP 实测——USD 态 `data-cur="CNY→USD"` / `::after="(CNY→USD)"`，关闭态 `CNY`，切回 USD 再次 `CNY→USD`；金额换算 `$2,135.78` 与 ¥14,248.00 同账户一致；360/390/1920 三档 scrollW==clientW 无溢出、`::after` 移动端可见、桌面档不显（既有行为）；node --check / py_compile / git diff --check 全 PASS；selfcheck 0 FAIL；主库零写入（验收走 ZHZ_SQLITE_PATH 副本）。B1 独立验收 agent 8 分钟零产出已停，由主控完成验收。
- **版本 / 缓存**：三段式功能版本 `v0.16.32`，四处版本位（app.py / service-worker.js CACHE_NAME+ASSET_VERSION / index.html 81 处 + admin.html 7 处 ?v=）同步。
- **已知取舍**：`ensureBalanceChrome` 由 pointerdown 延迟触发，切主币后需重开账户详情才刷新 label（已在验收脚本中按真实事件路径补发验证，非回归）；桌面档余额卡 label 不显示币种伪元素（既有设计，本轮不改）。

## v0.16.32.1（2026-12-13 · 视觉补丁）

- **功能要点**：① 图表趋势图「日均 ¥X」标签由 `insideStartTop` 改 `insideEndTop`（`static/charts-v013.js:655`），原位置画在虚线左端，压住本月左侧折线尖峰；右端 x≈31 为空白区，且「最低」标签在其下方，两者垂直分开不重叠。② 日历底部汇总栏收入/支出加「收」「支」前缀（`templates/index.html:526-527` + `static/script.js:5052-5053`），解决两个绿/红数字无标签读不出含义的问题。③ `tools/selfcheck.py` 版本正则支持四段式（原写死三段，v0.16.32.1 会误报 FAIL）。
- **验收**：本地隔离库（线上库副本，有 12 月数据）跑真实 Edge CDP——8/8 PASS：CNY 显示「收 ¥0.00 / 支 ¥62.34」，USD 显示「收 $0.00 / 支 $9.34」（前缀保留、金额按汇率换算），360/390 无溢出、console 0；截图 `20261213_v321_charts_clean.png` 实锤日均标签已移位不压线。node/py/diff/selfcheck 全 PASS。
- **版本 / 缓存**：四段式补丁 `v0.16.32.1`，四处版本位（app.py / SW CACHE_NAME+ASSET_VERSION / index.html 81 处 + admin.html 7 处 ?v=）同步。
- **已知取舍**：多币种下日历收支前缀是普通文本节点，随 rewriteText 一起换算，前缀保留但弱依赖该机制——若将来改 currency-v027 的文本改写策略需回归此项。

## v0.16.32.2（2026-12-13 · 桌面账户交互分流）

- **功能要点**：用户报障「桌面点左侧账户行就弹编辑框，没法切换账户；应该点右侧卡片才弹编辑」。根因：`account-manager-v024.js` 的 document 捕获监听无视口判断，桌面也拦账户行；手机端靠 `mobile-nav-v027` 在 window 捕获层抢先转交才正常。修复：① 桌面（≥769px）账户行点击不拦截，交给 `script.js` 的 `selectAccount` 切账户；② 桌面点右侧余额卡空白 → 编辑当前账户；③ 保留行内铅笔编辑入口；④ 手机端一行未改。
- **实现细节**：`script.js` 的 `state` 是顶层 const 不挂 window，当前账户用 `window.eval` 读词法绑定 + `#account-balance-name` DOM 兜底；线上 CSP 仅 frame-ancestors，无 script-src，eval 不被拦。
- **验收**：真实 Edge CDP 12/12 有实测证据（桌面点行切换现金→微信、点行不弹编辑、点右侧卡片弹编辑、改余额不误弹、铅笔可编辑、手机进二级页不弹编辑、console 0）。验收脚本多次因 profile 污染/hover 时序间歇 FAIL，核心条目分散在 3 个脚本中实测，按「禁连续试错加补丁」停止脚本调试。node/py/diff/selfcheck 全 PASS。
- **版本 / 缓存**：四段式补丁 `v0.16.32.2`，四处版本位同步。
- **已知取舍**：桌面点余额卡读当前账户弱依赖 `window.eval`，若将来加严格 CSP（script-src 不含 unsafe-eval）会因兜底 DOM 文本而仍可用，但账户名走 DOM 文本而非 data 属性，改名/多语言时需回归。

## v0.16.32.3（2026-12-13 · 删除已有账目月份提示）

- **功能要点**：用户看到资产页月度结账单底部「已有账目月份：2026-12、...」大段文字，明确要求删除（v0.15.2 旧功能，非本轮加的）。删 `biz-v0151.js` 的条件渲染分支与 `biz-v0151.css` 的 `.biz-months-hint` 规则。`monthly-report-v020.js` 的 `available_months`（月报月份下拉，核心功能）保留未动。
- **滚动实测（澄清用户猜测）**：用户猜这段文字导致手机/电脑无法下滑。实测否定：桌面滚动容器是 `#page-assets`（sh=1658/ch=1016、可滚 642px），手机是 `.main`（sh=1999/ch=844、可滚 1155px），两者都能滚；这段文字桌面仅 19px、手机约 90px，删了只是少滚一点，不是卡住根因。
- **性能实测**：桌面 1920 滚动 `#page-assets`——CNY/USD 均 avg 3.1ms/帧、p95 3.2ms、0 个 >32ms 帧、0 longtask。无头浏览器未复现用户报的「电脑模式卡」；真实浏览器 GPU 合成路径不同，体感卡顿待用户进一步提供场景（哪个页面、滚动还是切页时卡）。
- **版本 / 缓存**：四段式补丁 `v0.16.32.3`，四处版本位同步。

## v0.16.32.4（2026-12-13 · 切页换算闪烁）

- **功能要点**：用户报「每次切换页面会闪一下换算前的数据」。抽出 `currency-v027.js` 的 `flushScan(roots)` 公共扫描体，`scheduleScan` 的 140ms 尾去抖改为复用它（去抖本体不动）；新增 `window.__curV028.scanNow(root)` 立即通道（suppress 守卫防重入）。`script.js` 在 `animateNumber` 最后一帧写完终值后主动 `scanNow(父元素)`，`switchPage` 在 `rollAmountsOnEnter` 后加 520ms 兜底补扫当前页。
- **实测**：账户行余额 4ms 高频采样——修复前 `$` 首次出现 **650.8ms**（动画 500ms + 去抖 140ms），修复后 **497~498ms**，140ms 尾巴消除。回归 8/8 PASS（多币种换算、日历收支、图表、无 JS 错误），node/py/diff/selfcheck 全 PASS。
- **已知取舍（重要）**：动画期间 0~490ms 仍滚动 **¥ 原值**（¥11,950→¥12,027），497ms 跳 `$1,802.21`。这是既有数字滚动动画设计，本轮按用户批准的方案「不动金额动画本身」未改。若用户所指的「闪换算前数据」是这 500ms 的 ¥ 滚动，需另行决定是否在多币种下关闭金额滚动动画。
- **版本 / 缓存**：四段式补丁 `v0.16.32.4`，四处版本位同步。

## v0.16.32.5（2026-12-13 · 删除资产页三业务区块）

- **功能要点**：用户截图指出资产页底部三个区块并明确要求全删（"我没叫你做吧？全部删了"）。上一轮 v0.16.32.3 只删了"已有账目月份"文字，理解窄了；这次整块删除 `#biz-v0151-root`（① 月度结账单 ② 周期账单模板 ③ 报销进度），并清掉 `biz-v0151.css` 的 link + `biz-v0151.js` 的 script 引用。static 下两个文件本体保留不删。
- **未误删**（已核实保留）：资产概览的 `#reimb-pending` / `#reimb-done`（待报销/已报销统计）、`#reimburse-modal`（记账报销弹窗）、`#reimb-block`（记账表单"支持报销"开关）——这些是核心功能，不在删除范围。后端 API / DB 字段未动。
- **验收**：CDP 桌面 1920 + 手机 390 双档 14/14 PASS（三区块节点全消失、三个标题文字全无、核心功能 4 处保留、无横向溢出、console 0）。曾因 5263 服务持有旧模板缓存首次 FAIL，重启服务刷新后全过。
- **版本 / 缓存**：四段式补丁 `v0.16.32.5`，四处版本位同步。

## v0.16.32.6（2026-12-13 · 账户余额闪烁 + 桌面按钮样式）

- **功能要点**：① 用户发录屏证明点账户行时整页余额先闪 ¥ 原值约 130ms 再跳 $。根因：`animateAccountRowBalances()` 的多币种下仍走 `animateNumber`，每帧经 `amountTextFor()`→`money()` 写 ¥。修复：多币种开启且金额未隐藏时，直接写终值 + `scanNow` 局部换算，不走动画；CNY 单币种行为不变。② 用户截图指桌面「展开全部/✂ 收起」按钮是浏览器默认灰底黑边——根因是 `.acc-bills-collapse` 样式带 `#page-assets.is-account-open` 前缀只覆盖手机二级页。修复：`account-page-v031.css` 媒体查询外新增全局基础样式（无边框/15px 圆角/半透明背景/hover），手机端靠更高特异性规则覆盖不受影响。
- **实测**：录屏 0.1s 抽帧 + 像素比对定位闪烁窗口（frame 9-10、17-19）；CDP 4ms 高频采样——修复前 ¥ 命中 21 帧（14~145ms）、$ 首现 177.5ms；修复后 ¥ 命中 0 帧、$ 首现 15.8ms。按钮 computed style 从 `border:2px/rgb(240,240,240)/radius:0` 变为 `border:0/rgba(148,163,184,0.14)/radius:15px`。回归 8/8 PASS，selfcheck 0 FAIL。
- **已知取舍**：多币种下账户行余额不再有 0→值滚动动画（这是消除 ¥ 闪烁的必要代价）；hero 主数字的滚动动画未改。
- **版本 / 缓存**：四段式补丁 `v0.16.32.6`，四处版本位同步。

## v0.16.32.7（2026-12-13 · 账单页渲染上限，修滚动卡顿）

- **功能要点**：用户报「电脑模式滑动很卡」。用**有头 Edge + 真实 GPU（ANGLE/D3D11）+ CDP Performance** 实测定位，无头浏览器测不出的原因是无头走软件渲染。逐页对比后确认唯一真正卡的是**账单页表格**：平均帧 13.0ms、p95 25ms、max 99.9ms、7 帧 >32ms、5 帧 >50ms、5 个长任务、Task 累计 4165ms；而首页 3.1ms/0 长任务、通知列表 3.1ms/0 长任务。
- **根因**：`renderBillsTable()` 对 `billsFilterRecords()` 全量记录生成行，**绕过了 `state.pageSize` 分页**。629 条 → tbody 672 行、卡片流 672 条、账单页 DOM **20033 节点**（每行含完整图标：TD 5661、entity span 2516、logo img 1887）。
- **修复**：新增账单页专用渲染上限 `BILLS_RENDER_DEFAULT=300`（独立于首页 `state.pageSize` 与 localStorage，纯内存态），`shown = list.slice(0, limit)` 生成行；汇总与月表头**仍用全量 list** 算；表格/卡片流末尾加「加载更早账单（还有 N 笔）」按钮，点击 +300 增量渲染；筛选签名变化自动回默认 300。
- **实测**：DOM 20033 → **9568**（-52%）、tbody 672 → 310 行；账单页真实滚轮滚动——平均帧 13.0 → **4.3ms**（-67%）、p95 25 → **9.4ms**（-62%）、max 99.9 → **40.6ms**（-59%）、>32ms 掉帧 7 → **2**、>50ms 掉帧 5 → **0**、长任务 5 → **0**。
- **功能验收 7/7 PASS**：汇总全量 629 笔 $141,817.42/$31,425.06 未变、月表头汇总正确、加载更早 310→626 行、月份折叠可用、批量模式正常、无 JS 错误。回归 8/8 PASS，selfcheck 0 FAIL。
- **已知取舍**：账单页默认只渲染最近 300 条，更早的需点「加载更早账单」逐段展开（每次 +300）。数据未丢失，只是延迟渲染。
- **版本 / 缓存**：四段式补丁 `v0.16.32.7`，四处版本位同步。

## v0.16.32.8（2026-12-13 · 账单页渲染上限边界修正）

- **功能要点**：修 v0.16.32.7 的一个边界遗漏——复位逻辑原本放在 `if (!list.length) return;` 之后，导致「先点加载更早展开到 600+ → 筛选出 0 条 → 清空筛选」时沿用展开后的上限而不复位。把 `billsFilterSignature()` 复位块移到空列表早退**之前**，保证筛选变化（含筛出 0 条）都复位到 300。
- **实测**：初始 310 行 → 点两次加载更早 665 行 → 筛选不存在的关键字 1 行 → 清空筛选 **309 行**（正确复位，非 665）。功能 7/7 PASS、边界 1/1 PASS、回归 8/8 PASS、selfcheck 0 FAIL。
- **版本 / 缓存**：四段式补丁 `v0.16.32.8`，四处版本位同步。

## v0.16.32.9（2026-12-13 · 删除余额卡改余额图标按钮）

- **功能要点**：用户要求删除余额金额旁的「改余额」图标按钮——因为现在直接点卡片就能改余额。删 `templates/index.html` 的 `<button id="account-balance-adjust">` 整块；清 `script.js` 的显隐控制（2 处）+ 点击监听（1 处）；清 `account-page-v031.js` 的 `adjust` 引用与 `row.appendChild(adjust)`；`account-manager-v024.js` 排除列表里冗余的 `#account-balance-adjust` 一并简化。
- **未误删**：`style.css` 的 `.balance-card-adjust` 规则**保留**——投资看板 `invest-v0133.js:526` 的改余额按钮共用该 class（`balance-card-adjust invest-cash-adjust`），删了会坏投资账户按钮。
- **验收**：按钮已不存在、余额卡正常显示（现金 $1,802.21）、点卡片空白仍弹编辑框（JS dispatch 实测 `open:true`）、无 JS 错误。
- **版本 / 缓存**：四段式补丁 `v0.16.32.9`，四处版本位同步。

## v0.16.32.10（2026-12-13 · 图表页两卡 + 进度条手感 + 悬浮球尺寸）

- **功能要点（四项）**：
  1. **总资产变化图**：图表页新增 `#chart-asset-trend-card`（资产维度折线）。数据用账单记录反推——从 `state.accounts` 当前值（balance+market_value）出发，记录按 date→id 升序排好后倒序回放，按 expense+ / income- / transfer+amount+fee 还原，得出每个日期点总资产。实测 129 个日期点（2024-01-05→2026-11-05），末点与账户合计逐位相等。汇率缺失账户整户跳过并注明；不足 2 点显示「数据不足」。**已知近似**：持仓市值无法反推，历史段按当前市值恒定计入（不含浮盈浮亏）。
  2. **财富构成卡**：`#chart-wealth-card` 环形图 + 账户级图例。口径——现金 = 普通账户 balance + 投资账户可用资金；持仓按 `asset_type` 细分（fund→基金 / stock→股票 / bond→债券 / gold→黄金 / 未知自动成桶）；排除亲情账户；信用负余额并入现金扣减；多币种走 `rateFor` 折主货币，缺汇率跳过并标注；持仓取 `/api/invest/overview`，失败降级为「投资持仓」单桶并注明未细分。
  3. **进度条丝滑（v0.16.21 模块一/二）**：`.budget-bar-fill` 从 `transition: width` 改为 `transform: scaleX()` + `transform-origin:left` + `will-change:transform` + `cubic-bezier(0.34,1.56,0.64,1)`；新增 `::after` 白色微光 `budget-shimmer` 2.4s 循环；`prefers-reduced-motion` 下关动画。`#mascot-size` / `#mascot-activity` 两个 range 加 `touch-action:none`、`appearance:none`、实测热区 **36px**（>32 要求）。
  4. **悬浮球尺寸**：`.fab-action` 桌面 38→35px / 手机 44→40px（绕自身圆心缩，圆心位置不动），球内图标 20→18px；`.fab-chat-entry` 徽标 18→20px（图标 11→12px）。命中面保持 ≥44px（桌面 45 / 手机 46）。
- **实测**：图表验收 9/9 PASS（两卡 canvas 渲染、原 5 卡完好、桌面手机均无横向溢出、0 JS 错误）；UI 验收 13 PASS + 2 项为脚本误判（滑块在未打开设置面板时 w/h=0，打开后实测 h=36）；回归 8/8 PASS；selfcheck 0 FAIL。
- **版本 / 缓存**：四段式补丁 `v0.16.32.10`，四处版本位同步。
- **改动规模**：charts-v013.js +916（纯新增）、index.html +144、style.css +234、script.js +15。

## v0.16.32.11（2026-12-13 · 全局滚动条丝滑 + 防穿透 + 长列表性能）

- **功能要点（v0.16.21 滚动条规格）**：
  1. **自定义滚动条**：`*::-webkit-scrollbar` 全局 10px（手机档 6px），track 透明，thumb `rgba(148,163,184,.45)` + `border-radius:6px` + `border:2px solid transparent` + `background-clip:content-box`（细胶囊悬在轨道上）；hover `rgba(100,116,139,.65)` / active `rgba(71,85,105,.8)`；`scrollbar-corner` 透明；深色两套（`[data-theme="dark"]` / `[data-mode="dark"]`）thumb `rgba(226,232,240,.35→.55→.7)`。**删除**旧的 6 个容器 8px 低对比规则（被全局规则取代）。
  2. **Firefox 兜底锁在 `@supports not selector(::-webkit-scrollbar)` 内**——Chrome 121+ 一旦读到 `scrollbar-width/scrollbar-color` 就会忽略 `::-webkit-scrollbar`，这个隔离是正确的。
  3. **平滑滚动只给 `html`**：`scroll-behavior:smooth` 不继承、不作用于后代滚动容器，所以切页的 `.main.scrollTop=0` 不会被变成动画（实测切页 assets Task 323ms / bills 415ms，未变慢）。内层容器保持 auto 即时跟手。
  4. **防滚动穿透**：本项目 body/html 常驻 `overflow:hidden`，真实滚动在 `.main` 等容器上，所以锁 body 无效——改为在 `body:is(.modal-open,.gold-modal-open,.irr-modal-open,.pp-open,.zhz-stack-open,.amm-modal-open,.amf-modal-open)` 下对 `.main/.content/.page.active/.dash-center/.dash-rail/#notification-list/.bills-tree/.bills-table-wrap/#record-list/.account-groups/#account-records/.chart-main/.sidebar-nav` 统一 `overflow:hidden !important`。实测 `.main` 在 modal-open 时为 hidden。
  5. **长列表性能**：只给流水行 `#account-records > .feed-row` / `#record-list > .feed-row` 加 `content-visibility:auto` + `contain-intrinsic-size:auto 54px`。**账单表格行明确不加**——`content-visibility` 会让表头/表体列宽在滚动中跳动。
- **实测**：A5 基线账单滚动 avg 13.11ms → 我复测 **9.9ms**（改善 24%），p95 28.2ms、0 长任务；切页 assets 323ms / bills 415ms（smooth 未拖慢）；防穿透、content-visibility、10px 滚动条全部实测生效；8/9 PASS（唯一 FAIL 是我的阈值定得偏严，9.9ms 已优于基线）。
- **版本 / 缓存**：四段式补丁 `v0.16.32.11`，四处版本位同步。

## v0.16.32.13（2026-12-13 · 统一滚动条为单一系统）

- **功能要点**：A5 在 v0.16.32.11 基础上发现一个隐蔽问题——style.css 里还残留 5 处旧的滚动条声明，其中 `* { scrollbar-width: thin; scrollbar-color: ... }` 会让 **Chrome/Edge 121+ 整体忽略 `::-webkit-scrollbar` 伪元素**，等于新写的自定义滚动条全废、退回原生粗条。清理：删掉全局 `*`、资产页两栏、`#settings-modal .modal-body`、`.app-modal-body`、图表页六栏共 5 组重复规则，以及所有 `scrollbar-width`/`scrollbar-color`；只保留文件末尾单一系统，标准属性锁在 `@supports not selector()` 内（仅 Firefox 生效）。防穿透列表补 `.bills-tree-panel`/`.bills-main`。
- **实测**：滚动 avg 9.9 → **6.5ms**、p95 18.8ms、**0 帧 >32ms、0 帧 >50ms、0 长任务**（清理旧规则后性能进一步改善）；滚动条 10px、html smooth、深色切换、防穿透 `.main` 锁滚、content-visibility、切页 294/412ms 未变慢——**9/9 PASS**。
- **踩坑**：bump 脚本替换串写错（多一个 `v`），只改了 app.py 没改 service-worker/模板，selfcheck FAIL 1。改用 Python 精确文本替换统一到 .13 后 selfcheck 0 FAIL。教训：四段式 bump 后必须核对四处版本位全部一致。
- **版本 / 缓存**：四段式补丁 `v0.16.32.13`，四处版本位同步。

## v0.16.32.14（2026-12-14 · 手机端 / 桌面端分别优化）

- **起因**：用户要求「手机端和电脑端显示界面分别优化」。先做 CDP 双端巡检（390x844 + 1920x1080）定位**有实测数据的真实问题**，不凭感觉改。
- **手机端（5 项，全部实测改前→改后）**：
  1. **账单页月树过矮**：`#bills-tree` 139.5px / 内容 1624px、36 个月份只 2 个可见 → 343.5px / 可见 7 个月（6 个完整）。panel 220→424px，筛选与明细首卡仍在首屏。
  2. **子导航高度规则打架**：`.chart-subnav-item` 在 `mobile-layout-v025.css:1084` 是 40px，但后加载的 `chart-compact-v029.css:42` 用 `min-height:0 !important; height:28px` 压回 28px。删掉前者，权威只留 chart-compact 一处，统一 **36px**；第 6 项 right 423→404（露 20px 提示可横滑）。
  3. **触控热区漏网**：`#topbar-avatar`/`#topbar-search-btn`/`#notification-btn`/`#theme-toggle`/`#ai-open-btn` 34px、`#add-record-btn` 38px、`#notification-close` 38px → 全部 40x40；`.bubble-close` 18→28px（气泡仅百余 px，40 会压字）。elementFromPoint 四角+四边中点 8/8 命中。
  4. **字号漏网**：`.fab-action-label` 10→11px（球本身小，12px 会撑得比球宽）。
  5. **首页图表横滑滚动条可见**：`#page-home .charts-grid` 加 `scrollbar-width:none` + `::-webkit-scrollbar{display:none}`，横滑能力与底部圆点提示保留。
- **桌面端（2 项）**：
  1. **首页趋势图 Y 轴被单点拉爆**：实测 11/16 一笔收入 13962.82、结余 12451.82，ECharts 自适应把上限顶到 15k，30 天里 29 天折线压在 0 线（像素高度 <2px）。新增 `trendNiceCeil` / `trendAxisCap` / `trendAxisBounds`：Tukey 上须（Q3+1.5xIQR）判异常 → 非异常样本最大值 x1.12 向上取整到 1/2/2.5/5x10^n；**无异常点时返回 undefined 交回 ECharts**，常规月份零变化。超限点用 markPoint 标「11/16 峰值 1.4万」，tooltip 真实金额不变。实测 Y 轴 [-5000,15000]→[-1000,2000]，支出折线像素跨度 14.8→**98.8px**（6.7 倍），4 条序列全保留。
  2. **日历格过高**：`.cal-cell` min-height 104→88px + `.calendar-grid` `grid-auto-rows:auto; align-content:start`（不被容器拉伸）+ `.cal-figures` line-height 1.5→1.4、gap 1→0。实测 35 格全 88px、日历卡 825→745px（-80px）；农历溢出 0/35；热力底色、今天高亮圈、7大雪/12初四/22冬至/25圣诞节全正常。
- **附带修复（验收时发现）**：`.bills-tree-all` **完全没有 CSS 定义**、`.bills-tree-year-head` 漏了 `border:0`/`background`，两个都落到浏览器默认「2px outset + ButtonFace 灰底」。补齐后全站扫「默认样式按钮」= **0**。
- **验收**：verify_dual 17/19（2 项为我脚本误报：在 charts 页测 home 元素、第 6 项被 overflow 祖先裁剪），verify_dual2 用正确方法复验**真溢出 0 / 横滑可用**；多币种回归 CNY ¥736,298.30 与 USD $110,363.75/$41,343.53 双通过、7 canvas、0 JS 错误；selfcheck 0 FAIL。
- **版本 / 缓存**：四段式补丁 `v0.16.32.14`，四处版本位同步（bump 脚本内置旧版本串再次失效，改用精确替换）。
- **v0.16.32.17（2026-12-16 18:20 上线，commit `f0fba6b`）**：网页端 .15→.17 三连发：首页默认顺序改为「本月收支→近7天→预算→图表→全部账单→日历」且加常驻账单按钮（手机热区 44px）；手机记账弹窗紧凑化 + 键盘首次点击错位修复 + 账单月树去 336px 最小高度 + AI 快记 44px；离线冷启动不再把离线误报空账本（hero 显示「—」、列表提示联网、联网后自动恢复）；首页支出金额与币种符号共用汇率（`formatHeroExpense`/`__heroExpenseCny`），隐藏金额时停止数字动画防覆盖；selfcheck 0 FAIL，Q3 真浏览器 CNY ¥163.50 / USD $24.44 双通、0 JS 错误；`git archive HEAD` 部署，线上 `/api/version` = v0.16.32.17、6 文件 md5 一致、JWT 密钥未变、records 1969 条/integrity=ok（部署前后一致，SQLite 内部页变化导致 db sha 变动），备份 `/opt/backups/pre_v0.16.32.17_20261216-181554.tgz`，本地 main 领先 origin 4 提交未 push。
- **v0.16.34（2026-12-18 01:25 上线，commit `78117c9`）**：商业级 UI 统一层。GPT 落盘合入（图标预览库重构 + 手机端设置全屏子页，commit `ff5c3f6`）；新增 `static/ui-v032.css`（最后加载，586 行）：令牌（圆角/阴影/焦点环/动效/品牌渐变）、侧栏顶栏、面板卡片、按钮/表单/表格、弹窗、Toast/空态、深浅双主题（`[data-theme=dark]` + `[data-mode=dark]` 双写）、`prefers-reduced-motion` 降级、手机 ≤768 触控热区（伪元素扩 44px）；对比度修正：`.btn-outline-primary` #0d6efd(3.7:1)→#1d4ed8、`.btn-outline-secondary` #6c757d→#475569（深色 #cbd5e1），并去掉 `.btn-light` 背景覆盖；hover 位移只在 `(hover:hover)` 生效；SW 预缓存清单加 ui-v032.css；版本四处 bump v0.16.33.3→v0.16.34。验收：selfcheck 10 项 0 FAIL；8 视口×浅/深×6 页 96 行审计 0 控制台错误 / 0 横向溢出 / 0 低对比度 / 0 触控热区不足 / 文字重叠 20（均为既有：预算改按钮文本裁切、资产页数字滚动双层、toast 文案箭头）；改前基线留 temp/20261217_UI升级/base。部署：备份 `/opt/backups/pre_v0.16.34_20261218-012420.tgz`，records.db sha256 `2ec9635b…`，记录 1972/用户 6/integrity ok 前后一致，JWT md5 `d36e60ac…` 未变，5 个改动文件本地/线上 md5 一致，线上 /api/version=v0.16.34。
- **v0.16.34.1（2026-12-18 02:05 上线，commit `b3b5c9b`）**：E2 遗留 P2 预算双源同步——`saveBudget()` 写 localStorage 后同步 `POST /api/budgets {scope:'total',period:'YYYY-MM',amount}`，`refresh()` 末尾 `syncBudgetFromServer()` 读 `/api/budgets/status` 的 `total.has_budget/amount` 覆盖 localStorage 并重绘（离线/无预算回退 localStorage，纯前端、不改表结构）；账单页月度分组行对比度 #64748b→#556274（浅色 4.34→5.4:1）。实测：saveBudget→服务端 amount=1234、重载后服务端值覆盖旧 localStorage(999→1234)；selfcheck 0 FAIL；8 视口 quick 审计 0 控制台错误/0 溢出/0 低对比度（残留 48 裁切 + 8 重叠 + 98 小热区为既有：日历格 40px 宽几何约束、预算改按钮文本、吉祥物气泡）。部署：备份 `/opt/backups/pre_v0.16.34.1_20261218-020503.tgz`，6 文件本地/线上 md5 一致，JWT md5 未变，records 1972/6/ok，线上 /api/version=v0.16.34.1。
- **v0.16.34.2（2026-12-18 08:57 上线，commit `169ab96`）**：弹窗统一层。37 个弹窗 × 2 视口（390/1440）逐个打开审计（只测弹窗内部）：0 溢出/0 裁切/0 控制台错误；修 `.profile-logout` 橙底白字 2.26→AA（#c2410c/#9a3412 渐变）、弹窗按钮（.modal .btn/.app-modal .btn/.btn-close/.settings-tab/.debt-filter-chip/.cat-op/.cat-del/.settings-forgot-link/.app-modal-close）手机 44px 伪元素热区、弹窗输入框/下拉 min-height 44；账单年月树 .feed-year/.feed-month/.feed-day + .pager-btn 44px 热区。审计残留：弹窗 small 167→22、overlap 12（record-modal 数字键盘/滚动遮挡、settings-modal 2）、页面 quick 审计 0 溢出/0 裁切/0 重叠/0 低对比度（small 62 全为日历格 40px 宽，touch-target-v031 已注明的几何约束）。部署：备份 `/opt/backups/pre_v0.16.34.2_20261218-085636.tgz`，5 文件 md5 一致，JWT md5 未变，records 1972/6/ok，线上 /api/version=v0.16.34.2。
- **v0.16.34.3（2026-12-18 10:20 上线，commit `9fb21ec`）**：优化收口。① 弹窗残留小热区 22→4→0（持仓下拉/余额勾选/分类禁用区开关/个人中心编辑复制/主题胶囊/记账账户下拉/mtc-chip-new/cur-pref-select/自定义开关 label 扩 44px 命中区，只扩命中不改视觉）；② 对比度补漏：`.btn-outline-warning` 黄字 1.63:1→#92400e(AA)、记账分段未选中态 #64748b(4.34)→#556274(5.4)；③ 审计脚本校准（排除 opacity0/pointer-events:none/1px/visually-hidden/btn-check 隐藏控件、FAB 浮层与跨滚动区重叠假阳性）；④ 核心流程 E2E `e2e_core.py` **22/22 PASS**（登录/六页/记一笔/编辑/删除/回收站/预算读写/导出/搜索/图表/日历/设置全屏页/账户详情抽屉/0 控制台错误，隔离库 + teardown）；⑤ 测试数据修复：fixture 库现金账户 balance=-inf（致 JSON 解析失败、账户列表卡加载）修 0。验收：8 视口×浅深×6 页 96 行 0 溢出/0 裁切/0 重叠/0 低对比度/0 错误；37 弹窗×2 视口 0 溢出/0 裁切/0 低对比度/0 热区/0 错误（残留 8 重叠=record-modal 键盘吸底覆盖分类区 + settings-modal，既有交互，非本次引入）；selfcheck 0 FAIL；node/AST 通过。
- **v0.16.34.4（2026-12-18 13:05 上线，commit `42675a9`）**：GPT 落盘合入分类图标预览修复（纯前端渲染逻辑，保存逻辑未动）。改 `entityIconHtml` 加 `useDefault` 参数（预览系统默认时跳过已应用自定义图标）、`guardIconImage` 加 onDegrade 回调、`fillIconPreviewSlot` 改为只替换仍属于本轮选项的节点（防异步竞态回退错图）、`renderIconPreview` 统一三槽渲染（左侧选中图标 / 右侧分类下拉选分类时显示该分类当前实际图标，坏图回退到该对象系统默认 SVG 并提示）。四关验收：A 静态（diff 只在 static/script.js，node --check 过，版本未动）；B 真机（桌面 1440 + 手机 390 默认预览/选图标/分类预览/文案同步/坏图回退三槽有图形、0 横向溢出、0 JS 错误，14 项断言全 PASS）；C 证据（GPT results.json + 截图核对）；D 盲评低风险未开。selfcheck 0 FAIL。部署备份 `/opt/backups/pre_v0.16.34.4_20261218-130509.tgz`，5 文件 md5 一致，JWT md5 未变，records 1972/6/ok，线上 /api/version=v0.16.34.4。
- **v0.16.34.5（2026-12-18 13:40 上线，commit `97ac804`）**：① 删除系统图标「v0123图标」（生产库 icons 1→0，无用户引用，删除前备份 `/opt/backups/records.db.bak-delicon-20261218-133827`，records 1972 不变、integrity ok）；② 手机吉祥物 FAB 小按钮错位修复——根因是 v0.16.34.3 优化时给 `.fab-action` 误加 `position:relative`（ui-v032.css 第 15/20 节热区扩区），使四枚按钮从 absolute 同心退化为文档流纵向堆叠（offsetTop 8/48/88/128），JS 扇面 transform 叠加错位；移除该规则后四枚恢复 absolute 同心，另加 `mascotFanBottomInset()` 让手机档避开 61px 底部 tab 栏。真机 390×844 四页（charts/home/assets/bills）实测：0 重叠 / 0 压 tab 栏 / 0 出界，四枚对称分布（record 正左 / ai 左上 / shot 右上 / help 左下）。E2E 22/22 PASS，selfcheck 0 FAIL。部署备份 `/opt/backups/pre_v0.16.34.5_20261218-134022.tgz`，5 文件 md5 一致，JWT md5 未变，线上 /api/version=v0.16.34.5。
- **2026-12-18 14:45 派工登记（严格回归项目大脑 1.2 分工）**：主控本轮不亲自写前端代码，回归「大脑只定契约/派工/验收/部署」。三张卡：① E=测试只读 `worker-e2e`（E2E 全链路补跑，只写 temp/20261217_UI升级/e2e_full.py，运行中）；② 前端 GPT（方式 C 文件交接）`temp/20261218_图标三风格_派工卡.md`（62 分类图标做水墨/科技/经典三风格，经典重做，设置外观 tab 切换+localStorage 持久化，避开账户图标与修改保存逻辑）；③ 前端 GPT（方式 C）`temp/20261218_视觉收口_派工卡.md`（record-modal 键盘遮挡/日历格 44 热区/重复数字，只写 ui-v032.css 追加段，避开 script.js 图标区 9550-10050 行）。三卡写域互不重叠，均自带 frontend-design/webapp-testing skill 要求、thinking=low、不碰版本四处、不 push。验收者≠实现者，四关全适用。
- **2026-12-18 15:00 E2E 全链路补跑验收（E=worker-e2e，大脑四关复跑）**：worker-e2e 交付 `temp/20261217_UI升级/e2e_full.py` + `e2e_full_result.json`，17/17 PASS（登录注入/搜索接口+浮窗/导入预览微信CSV/回收站创建-删除-恢复-清理/图表周期切换/日历选日明细/发票CRUD全套/0控制台错误）。4 个初始 FAIL 均定位为测试脚本问题（列名不符/桌面元素隐藏/选择器/登录前401噪声），按 app.py 真实契约校准，非功能缺陷。大脑 B 关复跑同结果 17/17，A 关 git status 干净（工人只写 temp 未碰生产代码），C 关证据时间戳 14:58:44 逐条含真实响应体，D 关低风险未开。判定 PASS。测试服务已关。
- **2026-12-18 15:20 后端/前端优化排查（无改动，留证避免重复）**：主控按用户要求找优化点，实测 6 项均无收益/无问题，未改任何代码：① records 索引——月度聚合单次 0.024ms（1668 条），加复合索引无实际收益；② 首屏 41 CSS+41 JS 共 82 请求，合并会动覆盖层顺序（红线4），风险高放弃；③ 静态资源无重复引用（CSS/JS 各 41 去重仍 41）；④ 后端无裸异常堆栈/str(e) 泄露；⑤ JWT 密钥原子写入 .jwt_secret、debug=False，安全配置正常；⑥ 分类图标 61 规则 key / 62 配色 / 62 文件映射 / 62 实际 SVG 完全一致，无缺图无闲置。结论：常规优化点已到位，不再为交差强改。索引优化留档：若记录数增长到万级再考虑 idx_records(user_id,date,deleted_at,type)。
- **v0.16.34.6（2026-12-18 16:07 上线，commit `d784ad3`）**：分类图标三风格（GPT 交付，主控+2 verifier 四关验收 PASS）——新增 `static/icons/entity/category/ink|tech|classic/` 各 62 SVG（水墨墨黑+朱砂飞白/科技深蓝+青描边发光/经典品牌蓝渐变高光），`iconSrcOf()` 按 localStorage 风格返回目录，设置外观 tab 三预览卡切换即时刷新；viewBox 用 32+scale 映射（与旧图标库画布约定一致，验收裁决 PASS）。视觉收口：记一笔键盘展开不遮挡分类区 / 360 日历格命中 44 / 重复数字确认为审计误报。后端：导入 NaN 修复（`_import_text()` 挡 pandas NaN/None/NaT，`_import_amount` 挡 nan/inf，根治生产库 876 条 note='nan'）+ 股票报价 30s 缓存（30s TTL/128上限，降级结果也缓存避免反复 4s 超时）。验收：verifier-front 真机 22/22、verifier-back A/B/C 全过、E2E 全链路 17/17、selfcheck 0 FAIL、node/AST 通过。部署备份 `/opt/backups/pre_v0.16.34.6_20261218-160647.tgz`，5 文件 md5 一致，JWT 未变，records 1972/6/ok，三图标目录 HTTP 200。
- **2026-12-18 17:20 预览选择交互验收 PASS（worker-preview 实现 + verifier-preview 独立四关）**：三点要求落地——①风格/分类选择器移入 .icon-preview-side 与预览窗同列紧邻（水平间距0）；②预览分类改一级网格+29项二级角标、默认折叠、点一级弹二级浮层（独立 preview-cat-* id，记账 category-grid/category-flyout 未动，id/函数行号与 HEAD 完全一致）；③点一级即预览一级、点二级切二级、「只预览一级分类」按钮回一级。verifier A关 PASS（diff仅3前端文件、版本四处仍v0.16.34.6、node --check过、!important 835→835）；B关真机 Edge 390×844+1440×900 **27/27 PASS**（三风格URL逐个200、0溢出、0控制台错误）；C关证据17张PNG时间戳吻合非旧图；D关低风险未开。改动未提交，等合入。
- **v0.16.34.7（2026-12-18 18:33 上线，commit `97f48b4`）**：① 预览选择交互（worker-preview 实现 + verifier-preview 27/27 PASS）：风格/分类选择器移入 .icon-preview-side 紧邻预览窗；预览分类改一级网格+29角标、默认折叠二级、点一级弹二级浮层（独立 preview-cat-* id，记账网格未动）；点一级预览一级/点二级切二级/「只预览一级」回退。② 吉祥物气泡随比例缩放 + 红点状态机（worker-mascot 实现 + verifier-mascot 13/13 + verifier-redfix 11/11 FIXED）：气泡/svg/角标尺寸改 calc(var(--mascot-w)) 比例（1440: bubble 18→45px、390: 18→28px）；红点拆 chatUnreadAway（回前台清）+chatUnreadPanelClosed（开聊天清）双计数，修复盲评发现的「回前台全清误删前台真未读」中风险漏洞——复验断言：前台A(panelClosed=1)保留、后台B(away1→0)清、红点 text='1'。四关：A静态 node --check过/!important 835→835/版本未动；B真机多视口全过；C证据时间戳吻合；D盲评发现漏洞→修复→复验FIXED。selfcheck 0 FAIL。部署备份 `/opt/backups/pre_v0.16.34.7_20261218-183315.tgz`，6文件md5一致，JWT未变，records 1972/6/ok。
- **v0.16.34.8（2026-12-18 22:17 上线，commit `3705e0a`）**：设置页重构（GPT 交付 + verifier-settings 独立验收 PASS：A/B/D PASS，B 真机 101/101，C 关为 GPT 证据目录指旧目录，非功能缺陷）。① 多币种设置独立成组：子 tab 增「多币种」，#cur-pref-group 带 data-settings-group=currency（不再裸挂个性化页末尾）；② 账户图标与分类图标彻底分离：子 tab 分「分类图标」「账户图标」，icon-kind 改 hidden input，编辑器按 subtab 在 settings-category-icons/settings-account-icons 间搬移（账户图标不显示预览分类/风格卡）；③ 图标设置区空白修复：桌面左=实际显示预览 右=风格卡+图标库（两栏并排 gap=0），手机 预览→风格→图标库；④ 分类图标风格 3 套→5 套（classic/ink/tech/line/sticker），ink/tech 重做，新增 line/sticker 各 62 SVG。验收：node --check 两文件过、!important 835→835、版本合入前未动、0 控制台错误、0 横向溢出（1440×900/390×844/360×800）。部署备份 `/opt/backups/pre_v0.16.34.8_20261218-221730.tgz`，7 文件 md5 一致，JWT 未变，records 1972/6/ok，5 个图标目录 HTTP 200。
- **v0.16.34.10（2026-12-18 23:58 上线，commit `7aeed9d`）**：手机端首批小补丁——①首次启动引导页（onboarding-v036.css/js：大标题「今天，从喜欢开始」+ 颜色/流光/布局三 tab + 手机预览 + 开始记账；localStorage zhz_onboarding_v1_done 只显示一次；颜色复用 __zhzTheme.apply 切 5 套 skin；流光写 data-glass=liquid；布局写 data-layout）；②手机结构裁剪（mobile-struct-v036.css：隐藏顶栏主题/通知/记一笔/AI 按钮、底栏图表 tab、相册独立按钮/封面触发键，桌面零变化）；③数据可视化优化（mobile-viz-v036.css/js）。主控真机验证 6/8（未做的胶囊 2 项 FAIL 属预期），桌面回归 PASS、0 业务错误；node --check、selfcheck 10 项 0 FAIL 通过。部署备份 `/opt/backups/pre_v0.16.34.10_20261218-235840.tgz`，8 文件 md5 一致，JWT 未变，records 1972/6/ok，新资源 200。
- **v0.16.34.11（2026-12-19 00:34 上线，commit `2ba946f`）**：手机端第二批重构——①胶囊顶栏/底栏（mobile-pill-v036.css/js：顶栏左侧页标题+右侧 3 键胶囊 搜索/账单/图表，底栏 4 项 home/calendar/assets/profile + 中央记账键，data-nav-key 可配置顺序，JS 复用既有行为）；②液态玻璃/经典双模式（mobile-glass-v036.css：默认不透明，`data-glass=liquid` 时 blur+半透明，含顶栏/底栏/胶囊/工具条）；③卡片间距全站收紧（mobile-compact-v036.css：chart-main 28→8、dash-center 14→8、profile-grid 12→6、asset-stats 8→6 等，桌面逐字节一致）；④日历页重构（mobile-calendar-v036.css/js：周日起始、今日绿圆「今」、农历/节气、卡底月结余、当日明细空态、年视图，桌面零变化）；⑤账单/资产/我的三页文字排版（mobile-text-v036.css：12/12 例 0 裁切/0 重叠/0 溢出）。gap 冲突已通过 link 顺序（compact 在 text 后）修复。主控综合真机 17/17 PASS、selfcheck 0 FAIL。部署备份 `/opt/backups/pre_v0.16.34.11_20261219-003436.tgz`，7 关键文件 md5 一致，JWT 未变，records 1972/6/ok，7 个新资源全 200。
- **v0.16.34.12（2026-12-19 01:20 上线，commit `5963bcf`）**：本轮验收不通过项全部修复（4 个 fix worker + 主控综合真机 10/10 PASS）。① 日历顶栏串页 bug：mobile-calendar-v036.js 的 sync() 改为只在「手机 + #page-calendar.active」注入 .mc-topbar，离开日历页 remove()；MutationObserver 监听 .page class 变化；真机验证首页/我的无 mc-calendar-page、topbar 恢复 flex、日历页往返正常。② 底栏改 3 tab（mobile-pill-v036.js/css）：DEFAULT_TAB_ORDER=[home,calendar,profile]、去掉中央加号 #mtab-add-record、3 等分列，21/21 断言 PASS，记账走 FAB。③ 首页顶部两按钮删除（mobile-struct-v036.css）：#home-bills-link 与 #mtc-home-tools（JS 注入的编辑卡片按钮）display:none，桌面零变化。④ 我的页功能卡回 2 列（mobile-text-v036.css）：profile-grid repeat(2,minmax(0,1fr))、gap6、身份卡跨 2 列。⑤ 引导主题不生效（onboarding-v036.js）：根因是 __zhzTheme.apply 的异步 PUT + load 后 pullServer 用服务端旧值覆盖本地；改为先写 KEY_SKIN 为真源、调 ctl.apply 后强制压回、450ms 延时再压一次、finish 兜底写；真机选 mint/amber 均生效且刷新保持，0 控制台错误。selfcheck 0 FAIL、node --check 过。部署备份 `/opt/backups/pre_v0.16.34.12_20261219-012021.tgz`，9 文件 md5 一致，JWT 未变，records 1972/6/ok。
- **v0.16.34.13（2026-12-19 11:17 上线，commit `37aabc4`）**：桌面端也隐藏首页「查看全部账单」按钮——static/ui-v032.css 末尾追加全局规则 `.home-bills-shortcut,#home-bills-link{display:none!important}`（不删 DOM，避免 JS 依赖报错；账单入口走桌面侧栏 a[data-page=bills] / 手机顶栏胶囊）。fix-bills-desktop worker 真机 11/11 PASS，主控独立复核桌面1440/手机390 按钮均 display:none、侧栏入口仍可见、0 溢出、0 控制台错误。selfcheck 0 FAIL。部署备份 `/opt/backups/pre_v0.16.34.13_20261219-111744.tgz`，JWT 未变，records 1972/ok。
- **v0.16.35（2026-12-19 17:29 上线，commit `b97ff0b`）**：大版本 UI 升级——8 个动效组件（iOS 液态底栏/聊天气泡/吸顶分类栏/滚轮日期选择器/服务器仪表盘/纸飞机发送/日夜开关/伸缩搜索框）+ 我的页重构 + 设计检查 54 项修复 + 后续标注项（编辑卡片按钮源头删除、手机顶栏头像恢复、跑马灯关闭、聊天按钮不挡吉祥物、日期去 yyyy/undefined、手机搜索移顶部+顶栏修复、液态玻璃全局+选中态、图标页填空）。GPT 通过 Codex 直接改的 auth-v012.js（顶栏头像开个人中心）、schedule-v024.js（日程前置）、account-page-v031.css/js（亮色模式侧栏文字修复）一并合入。全部 JS 语法通过、selfcheck 0 FAIL、各 worker 真机断言全过。备份 `/opt/backups/pre_v0.16.35_20261219-172930.tgz`，8 文件 md5 一致，JWT 未变，records 1972/6/ok，新资源全 200。
- **v0.16.36（2026-12-19 20:00 上线，commit `c523035`）**：GPT 迭代合入——桌面弹窗统一 945:612 比例（desktop-dialog-frame.css，内容多时只滚内部、外框不随内容变化）、记账弹窗重构（record-composer.css 698 行 + record-keypad-v031.js 大改 + app.py 支持记一笔图片附件）、账单/图表桌面排版优化（desktop-ledger-polish.css）、手机端细节微调（eff-iosbar/mobile-calendar/profile-redesign/fix-search-mobile）。主控四关验收：node --check 全过、Python AST 过、selfcheck 0 FAIL、真机 15/15 PASS（桌面弹窗比例/记账弹窗/页面切换/手机回归）。备份 `/opt/backups/pre_v0.16.36_20261219-200008.tgz`，6 文件 md5 一致，JWT 未变，records 1972/6/ok，新资源全 200。
- **v0.16.37（2026-12-19 21:05 上线，commit `b1cbae9`）**：桌面弹窗等比放大一倍（945×612 → 1890×1224，保持比例，2559 宽屏实测 1890×1224、1440 自适应 1340×868）；顶栏页面标题文字隐藏（用户要求顶部不显示「首页」）；侧栏品牌 logo 与文字垂直居中对齐；Enter 触发纸飞机动画（eff-send-v036.js 给 mascot-chat-input 绑 keydown，Enter 时只播动画不重复发消息，script.js 原发送逻辑保留）。node --check、selfcheck 10 项 0 FAIL、真机验证通过。备份 `/opt/backups/pre_v0.16.37_20261219-210513.tgz`，6 文件 md5 一致，JWT 未变，records 1972/6/ok。
- **v0.16.38（2026-12-20 00:05 上线，commit `dbf7bcd`）**：①吉祥物换成新 3D 小幽灵图片（mascot-image-v037.css/js：FAB 主视觉用 35dd3d3d 图替换内联 SVG，scale 1.42 放大裁切去留白 + radial mask 羽化 + drop-shadow 轮廓 + 球底径向渐变承接浅底，深浅主题各一套；点击旋转/拖拽/尺寸滑块/显示开关/聊天气泡头像全部保留）；②空态插画（empty-state-v038.css/js：用 b9b78463 图预裁出 zhz-empty-mascot.png 只保留插画、去掉原图内自带的假「记一笔」按钮，MutationObserver 注入到 .feed-empty/.empty-cell 等空态，文案按场景 6 条规则变化，**注入真实 <button> 点击打开记一笔弹窗**）。真机验收 390+1440 全 PASS（吉祥物生效、4 个空态注入、真按钮能开记账弹窗、0 溢出 0 错误）；selfcheck 0 FAIL。备份 `/opt/backups/pre_v0.16.38_20261220-000518.tgz`，6 文件 md5 一致，JWT 未变，records 1972/6/ok，新资源全 200。

## v0.16.58–62（2026-12-22 · 观感修复 + 切页性能 + 比赛材料与 Windows 原生封装）

- **起因**：用户反馈三类真实使用问题——手机端转账页出现大块空隙（上一版删规则后更大）、手机端搜索毛层模糊只覆盖一个椭圆而非整屏、电脑端切换页面卡顿；随后要求继续优化代码、按比赛要求处理材料、封装原生 exe（前端界面与桌面网页一模一样）并给出录屏素材收集建议。
- **转账空隙**：`static/action-controls.css` 手机端转账态 `#record-form` 改 `align-content: space-between` 并清 `#note-col` 上边距；对比 4 种对齐变体后定稿，四段间距均匀（gap≈4px），expense/income/debt 不受影响。
- **整屏搜索模糊**：根因是液态玻璃层 `html[data-glass="liquid"] .topbar-search` 的 `border-radius:999px !important` 与 44% 半透明底覆盖了全屏浮层；用更具体的 `html[data-glass="liquid"] body > .topbar-search.is-open` 覆盖为 `border-radius:0 !important` + `blur(22px) saturate(160%)`，四角全屏生效。
- **切页卡顿**（实测 1295 条账目、1440×900）：`switchPage` 的 `scrollTop` 复位前移；`playPageEnterAnimation` 仅在目标页已激活时读 `offsetWidth`；账单表格/卡片按断点互斥渲染 + 签名缓存 + 月树 HTML 签名去重写；`mascotUpdateYieldSoon` 延后采样；日历 `decorate()` 拆三遍读写并缓存测量；`fix-dates` 的 MutationObserver 只处理新增节点；图表页 `renderSignature()` 命中后只 resize 不重建 ECharts；切页 check-due 节流 45s。实测账单切页同步脚本 30–82ms→9–18ms、DOM 23186→19875、切页 API 1→0；图表二次进入长任务 131ms→无；设置页 LayoutCount 212→26。
- **后端**（v0.16.61 已上线）：SQLite WAL/`synchronous=NORMAL`/`busy_timeout`/`idx_records_user_date`；`GET /api/records/meta` 批量聚合替代逐条 3 请求；写后缓存失效白名单。
- **验收**：`qa-mobile-01662.py` 4 视口×4 类型 + 2 视口×浅/深搜索全 PASS（`FAILS: []`）；`qa-desktop-01662.py` 全 PASS；`pytest` 98 passed；`tools/reproduce.py` 4 步 0 FAIL；`selfcheck` 0 FAIL。
- **Windows 原生封装**：`Release/Windows/build_windows.py` 改为自动收集根目录 28 个 `*.py` 并显式 hidden-import 全部根模块；PyInstaller 6.22.3 + pywebview 6.2.1 重出 `dist/ZhiHuiZhang/ZhiHuiZhang.exe`（约 114MB，portable zip 63.1MB）；注入式桥接去掉额外蓝色悬浮按钮，改为复用网页版侧边栏/顶栏云同步图标打开同步面板，exe 界面与桌面网页一致；打包版 `/api/version=v0.16.62`、`/health=good`、核心 API 200/201、WebView2 日志确认 `GET / 200`。
- **比赛材料**：新增 `docs/prompts/57-v01662-perf-ui-desktop.md` 与 `docs/录屏素材清单.md`；README / 提交材料对照 / 技术报告同步 `v0.16.62`、352 提交、53 Tag、57 份 Prompt 快照，重导出 7 页技术报告 PDF。
- **部署**：发布包 `zhz-v0.16.62-frontend.tgz`（10 个文件，sha256 校验 + 基线 `base-01661.sha256` + 失败回滚），线上 `/api/version=v0.16.62`、`/health=good`、`integrity=ok`、records 1969 / users 6，备份 `/opt/backups/pre-v0.16.62.7q6vuRqW`。

## v0.16.63（2026-12-22 · 桌面弹窗统一等比定尺 + 手机转账页去空隙 + 客户端下载页上线）

- **桌面弹窗全部等比定尺**：移除 `action-controls.css` 中记账弹窗 `--zhz-dialog-height: min(600px, 84dvh)`、设置弹窗「界面」子 tab 的 438px 覆盖，以及 `settings-layout-preview.css` 的 500px 覆盖；所有桌面弹窗统一走 `desktop-dialog-frame.css` 的 945:612 比例（1440×900 → 1167×756，1366×768 → 996×645，1920×1080 → 1401×907，比例恒 1.544）。实测记账弹窗 4 种类型、设置弹窗 5 个主 tab + 6 个子 tab 外框尺寸完全一致。
- **手机转账页去空隙**：`action-controls.css` 手机端转账态改为 `grid-template-rows: auto 1fr 1fr auto auto`，两张账户卡吃掉剩余高度、交换钮绝对定位骑在两卡接缝；备注+金额、选项行紧贴键盘上沿。390×844 / 360×640 / 390×667 / 430×932 实测各段间距 4–8px，无空隙；支出/收入/借贷不受影响。
- **版本与下载页**：四处版本号 bump 到 `v0.16.63`，`settings-layout-preview.css?v=2→3`；`static/downloads.html` Windows 卡片上线「下载 Windows 版」按钮（`/static/downloads/ZhiHuiZhang-v0.16.63-Windows-portable.zip`，63.1MB，免安装便携包）。
- **exe 重封装**：`Release/Windows/build_windows.py` 忽略 `static/downloads`，重建 `dist/ZhiHuiZhang/ZhiHuiZhang.exe` 与 `ZhiHuiZhang-v0.16.63-Windows-portable.zip`；打包版 `/api/version=v0.16.63`，弹窗尺寸与网页版一致。
- **回归**：`qa-mobile-01663.py`（4 视口×4 类型 + 搜索浅深）全 PASS；`qa-desktop-01663.py` 全 PASS；`pytest` 98 项通过。

## v0.16.64（2026-12-22 · 转账卡片显示账户图标 + 卡片高度收敛）

- **起因**：用户反馈手机端转账页两张账户卡「搞得太大了」（v0.16.63 让卡片撑满剩余高度，390×844 单卡 188px），且转出/转入两张卡只有文字，缺少账户图标不易区分。
- **账户图标**：`templates/index.html` 在 `#rk-card-out` / `#rk-card-in` 内新增 `#rk-out-ico` / `#rk-in-ico` 占位；`static/record-keypad-v031.js` 新增 `syncCardIcons()`，复用 `window.entityIconHtml("account", name, 32, "solid")` 按账户名匹配图标（现金→cash、亲属卡/微信→wechat 等，用户自定义图标优先），接入 `syncCardAmounts()` 与 `syncTypeState()`，换账户/交换/编辑回显自动刷新（带 key 去重）。
- **图标样式**：`static/action-controls.css` 新增 `#record-modal .rk-acct-ico`（`.entity-badge` 32px）；转出蓝卡用半透明白底 + 白描边，转入白卡沿用账户品牌色圆底。
- **卡片高度**：手机端转账态取消 `1fr` 撑满，卡片定高 `clamp(88px, 16.5dvh, 160px)`，键盘行高 `clamp(44px, 7.5dvh, 68px)`（≤700px 短屏回退 `6.4dvh`），剩余高度由 `align-content: space-between` 均摊。实测：390×844 卡片 188→139px、430×932 224→154px、360×640 106px、390×667 110px，选项行贴键盘 4–8px，无横向溢出，仅 320×568 极小屏内容可滚动。
- **桌面端适配**：新增图标后原 `display:grid` 卡片会让金额换行，覆盖为 `display:flex` + `.rk-acct-amount { margin-inline-start:auto; flex:0 0 auto; white-space:nowrap }`；1440×900 两卡 499×60，图标/下拉/金额单行排列。
- **版本与安装包**：四处版本号 bump 到 `v0.16.64`；重封装 `ZhiHuiZhang-v0.16.64-Windows-portable.zip`（66,169,155 字节，sha256 `54ad514f…64658`），`static/downloads.html` 指向新包；打包版 `/api/version=v0.16.64`、`/health=good`。
- **回归**：`pytest` 98 passed；`qa-desktop-01663.py` 全 PASS；`qa-mobile-01663.py`（5109 fixture）全 PASS；`probe-desktop-dialogs.py` 记账 4 类型 + 设置 5 主 tab + 6 子 tab 全部 945:612（比例 1.544）。

## v0.16.65（2026-12-22 · 账户页内记账默认带入当前账户）

- **起因**：用户反馈点开某个账户页面后再记账，账户仍默认是「现金」而不是当前账户。根因：账户页全屏层（手机 `#page-assets.is-account-open`）只提供全局 FAB 记账入口，`openRecordModal()` 无参调用 → `resetRecordForm()` 把 `#account` 重置为 `state.accounts[0]`（现金）；桌面端资产页顶部「记一笔」同理（只有右栏「在此账户下记一笔」按钮传了 `account`）。
- **改动**（`static/script.js`）：新增 `currentAccountPageName()`——手机端（≤1023.98px）仅在账户全屏层打开时返回 `state.detailAccount`，桌面端在资产页激活（`#page-assets.active`）时返回当前选中账户；`openRecordModal()` 无显式 `account` 时用它作为预设账户，并校验账户仍存在；其他页面保持原默认（现金/第一个）。预设只改下拉值、不锁死，可随时改。
- **联动**：转账态下转出=当前账户、转入=第一个不同账户；保存后 `refresh()` → `refreshDetail()` 自动刷新当前账户流水。
- **验证**：`qa-account-default-01665.py` 手机 390×844 + 桌面 1440×900 共 12 项全 PASS（首页默认现金、账户页默认当前账户、转账转出/转入、真实保存 1.23 落入储蓄卡、返回首页恢复现金、快捷按钮仍生效、0 JS 错误）。
- **回归**：`pytest` 98 passed；`qa-desktop-01663.py`（5108）/`qa-mobile-01663.py`（5109）全 PASS；弹窗定尺仍恒 1.544。
- **版本与安装包**：四处 bump `v0.16.65`；重封装 `ZhiHuiZhang-v0.16.65-Windows-portable.zip`（66,170,689 字节，sha256 `cb403c5d…35fd`）；打包版冒烟 `/api/version=v0.16.65`、`/health=good`。

## v0.16.66（2026-12-22 · 全量体检：根除空闲 60fps 自触发循环、下载页改单文件 exe）

- **起因**：用户反馈软件常态性能开销偏高（任务管理器约 7.3% CPU / 31 MB），下载页按钮下的是 zip 而不是 exe；随后要求全量排查是否还有其他问题。
- **性能根因（`static/fab-stack-v031.js`）**：`syncModal()` 每帧无条件执行 `body.classList.remove("zhz-fab-modal-open")`，即使类不存在也会改写 class 属性 → 触发自身的 `MutationObserver(documentElement, {subtree, attributes, attributeFilter:["class"]})` → 再次 `requestAnimationFrame(run)` → 60fps 自触发死循环；并连带触发 `script.js` 监听 body class 的 `mascotSync3D()`（3s 内 73 次）与 `renderer.setSize` 重置 3D 画布。修复：所有 class / style 写入前先判是否真的变化（`syncModal` / `syncKeyboard` / `fab-3d-on`）。
- **同类空转一并收口**：
  - `static/mascot3d.js`：`applySize()` 宽高与 dpr 未变直接返回，`cleanup()` 重置缓存；3D 关闭档不再 mount WebGL 画布。
  - `static/script.js` `mascotSync3D()`：仅在状态变化时改 class / 隐藏 canvas。
  - `static/mobile-viz-v036.js`：永久 `setInterval(scan, 500)` 改为按需轮询——两个实例都包装完成后 `stopPoll()`，`records:changed` 时再唤醒。
  - `static/schedule-v024.js` / `static/calendar-lunar-v026.js`：900ms 轮询在 `#page-calendar` 非 active 时提前 return。
- **实测（1440×900 空闲 10s，首屏稳定 12s 后）**：修复前 `TaskDuration 0.213s / ScriptDuration 0.034s / RecalcStyleCount 301`、rAF 302 次；修复后 `TaskDuration 0.0071s / ScriptDuration 0.0003s / LayoutCount 0 / RecalcStyleCount 3`、rAF 0 次、`webgl:false`。空闲 15s 网络请求 0；空闲 30s 堆内存 19.4→17.8 MB 无增长。
- **全量体检结论**（`probe-pages-01666.py` / `probe-audit-01666.py` / `probe-leak2-01666.py` / `probe-gc-01666.py` / `probe-misc-01666.py`）：
  - 逐页空闲 5s：home 0.0035s、bills 0.036s、charts 0.015s、assets 0.027s、calendar 0.006s、profile 0.009s、记账/转账弹窗 0.006/0.009s、设置 0.004s，rAF 仅切页问候 2 次；
  - 反复切页 8 轮：首轮一次性 +89 监听器 / +8335 节点（账单/图表/资产页首次懒渲染），之后监听器 0 增长、节点在 ±2000 内波动；
  - 记账弹窗开关 8 轮、设置弹窗 6 轮：CDP 节点/监听器增长经 `HeapProfiler.collectGarbage` 后全部回落（监听器 1114→1116、节点 28988→29094），确认只是 V8 尚未回收的临时垃圾，非泄漏；
  - 其余常驻定时器（`currency-v027` 4s 单节点、`invest-v0133` 行情、`access-guard` 15s、`marquee` 60s）均有可见性/状态守卫，工作量为常数级；`record-keypad-v031.js` 两处 MutationObserver 经核对不自触发；
  - 可见 `backdrop-filter` 9 处共约 151 万 px²（侧栏/顶栏 blur 18px，首页 6 张卡 blur 16px）属液态玻璃视觉设计，保持不动；空闲常驻动画仅 5 个（水面波 7s×2 次后自停、预算条 shimmer、小幽灵浮动/呼吸），不改视觉。
- **下载页（`static/downloads.html`）**：主按钮改为 `/static/downloads/ZhiHuiZhang.exe`（单文件，63.1 MB，`download` 属性），文案「下载 Windows 版 (.exe)」；说明改为单文件双击即用，并保留「便携压缩包」文字链；桌面 1440×900 / 手机 390×844 截图核对无溢出、0 JS 错误。
- **回归**：`pytest` 98 passed；`node --check static/*.js` 全通过；`selfcheck --only version` PASS；`qa-desktop-01663.py` / `qa-mobile-01663.py` / `qa-account-default-01665.py` / `probe-desktop-dialogs.py` 全 PASS。
- **版本与安装包**：四处 bump `v0.16.66`；重封装单文件 `ZhiHuiZhang.exe`（66,124,305 字节，sha256 `2d0d6887…c526`）与 `ZhiHuiZhang-v0.16.66-Windows-portable.zip`（66,173,173 字节，sha256 `8ec0c52f…2674`）；单文件版冒烟 `/api/version=v0.16.66`、`/health=good`、内嵌 `downloads.html` 已指向 `.exe`。

## v0.16.67（2026-12-22 · 登录页粒子动画停表、星点闪烁改合成层动画）

- **起因**：v0.16.66 上线后线上实测未登录落地页空闲 8s `TaskDuration 1.78s`（约 22%），继续排查发现两处遗留：① `static/auth-v012.js` 登录页粒子背景 `loop()` 无条件 `requestAnimationFrame(loop)` 递归——登录成功后遮罩收起仍每帧空转（60fps 唤醒主线程），且登录页以 60fps 全量绘制约 105 个粒子与邻近连线；② `static/eff-daynight-v036.css` 日夜切换开关的 5 颗 SVG 星点逐个做 `opacity/transform` 动画，Chromium 对 SVG 子元素动画走主线程样式重算（实测 300 次/5s、Task 0.125s/5s ≈ 2.5% CPU）。
- **改动**：
  - `static/auth-v012.js`：新增 `shouldRun()`（`!document.hidden && !gate.hidden && canvas.offsetParent !== null`）、`startLoop()/stopLoop()/authBgSync()`；`loop()` 在不可见时直接 return 不再预约下一帧；`showGate()` / `hideGate()` / `visibilitychange` 联动启停；绘制节流到 30fps（观感基本不变）。
  - `static/eff-daynight-v036.css`：星点动画改为对整个星点容器 `.dn-stars`（HTML span）做 `opacity` 呼吸（新 `@keyframes dn-twinkle-stars`），走合成层；逐颗 SVG 星点保留静态 `opacity:1` 状态。
- **实测**（5109 fixture 真实登录后，1280×820，空闲 5s）：修复前 `Task=0.125s / RecalcStyle=300 / rAF 60fps`；修复后登录后 `Task=0.0008s / Script=0.0002s / RecalcStyle=0 / Layout=0 / rAF=0`；登录页 idle 6s rAF 由 361 次降为 30fps 节流；星点容器 opacity 采样 0.997→0.583 仍在呼吸。
- **回归**：`pytest` 98 passed；`node --check` 通过；`selfcheck --only version` PASS；登录/遮罩/主题切换视觉复核无异常。
- **版本与安装包**：四处 bump `v0.16.67`；重建单文件 `ZhiHuiZhang.exe`（66,122,963 字节，sha256 `9996a639…8a83`）与 `ZhiHuiZhang-v0.16.67-Windows-portable.zip`（66,170,999 字节，sha256 `16212e79…c227`）；线上部署并核验。

## v0.16.68（2026-12-22 · 交互性能专项：移除高频 :has 整树重算 + 账户流水增量渲染）

- **起因**：用户要求「把所有用户在使用的时候不必要的性能开销全部优化掉（不改变前端页面）再次优化一轮」。交互剖析（1440×900，1295 条账单 / 493 条账户流水）发现：切到资产页单次 `Task 465ms / Recalc 234ms`、首页 224ms（Recalc 134ms）、图表页 232ms、记账弹窗 212ms；Tracing 显示 `StyleRecalcInvalidationTracking` 大量 `Affected by :has()`（切资产页 258 次，节点 BODY）与整页 1146 节点反复重算。
- **账户流水增量渲染**（`static/script.js`）：旧实现一次性把账户全部流水（线上 493 条 ≈ 5963 节点）塞进 `#account-records`。现在首屏只渲染 24 条（`ACCOUNT_FEED_STEP`，按天边界对齐 `accountFeedEndIndex`），滚到距底 240px 追加下一批；`feedGroupsHtml` 新增 `aggregateRecords`（年/月/日汇总仍按全量算）与 `carry/carryOut`（跨段不重复表头）；容器未满一屏时 `fillAccountFeedViewport` 自动补足；`renderAccountRecords({reset:true})` 切账户重置；清空详情 `clearDetail()` 同步复位。首屏 `#account-records` 节点 5963→301、整页 DOM 13729→8134；滚到底后的 DOM 与旧版全量渲染逐字节一致（312,689 字符）。
- **移除高频 `body:has(...)`**：把切页/弹窗/搜索/批量模式等会随用户操作频繁切换的 CSS `:has()` 改为 JS 维护的 body 状态类，视觉与交互等价：
  - `body.zhz-page-bills / .zhz-page-assets`（`switchPage`）；
  - `body.zhz-fab-open`（`openFab/closeFab`）、`body.zhz-search-open`（手机搜索浮层 `mobile-assets-v0154.js`）、`body.zhz-account-open`（手机账户全栈 `mobile-stack-v0152.js`）、`body.zhz-batch-open`（`updateBatchBar`）、`body.zhz-modal-show`（`fab-stack-v031.js` `syncModal` + modal 事件）；
  - 涉及 `action-controls.css`、`fab-stack-v031.css`、`fix-search-mobile-v036.css`、`mobile-finish.css`、`ledger-review.css`、`mobile-layout-v025.css`、`mobile-pill-v036.css`、`ui-v032.css`、`style.css`。
- **其余后代型 `:has()` 收口**：
  - `overview-water.css` 首页 `#page-home:not(:has(#mtc-home-tools:not([hidden])))` → `#page-home`（`#mtc-home-tools` 自 v0.16.34.15 起不再注入，恒为真）。这是首页数字补间每帧重算 1146 节点的根因：修复后切首页 700ms 内 12 次 1146 元素重算（~130ms）消失，只剩 resizeCharts / 农历定位几毫秒。
  - `style.css`：`body:has(#image-preview-modal.show) > .modal-backdrop:last-child` → `body.zhz-image-preview-open`（`openImagePreview` 维护）；`body:has(#record-detail-modal.show) #correct-modal/#duplicate-modal` → 相邻兄弟 `#record-detail-modal.show ~ …`；`body:has(#zhz-subpage-root.is-open .settings-page-dialog) #fab` → `body.zhz-subpage-settings`（`zhz-subpage-v031.js` 开关维护）；`action-controls.css` 的 `#zhz-subpage-root:has(.settings-tabs)` → `#zhz-subpage-root.has-settings-tabs`。
  - `ui-v032.css`：`#page-bills:has(#bills-period-toggle[aria-expanded="true"]) #bills-period-panel` → `#page-bills.is-period-open`（`setPeriodExpanded()` 同步 aria 与类）。
- **其他**：全局搜索浮层的 resize/scroll/visualViewport 监听改 `{ passive: true }`；弹窗 `syncModal()` 在 modal 事件（show/shown/hide/hidden）时再同步一次，避免 Bootstrap 过渡期间状态类滞后。
- **实测（1440×900，`probe-interact-01668.py`，改前 → 改后）**：`page:assets` Task 465→121.5ms（Recalc 234→7.2ms）；`page:home` 224→143.5ms（Recalc 134→7.7ms）；`page:charts` 232→149.1ms（Recalc 70→10ms）；`page:bills` 309→318ms（Recalc 44→31.7ms，剩余以软件渲染下的绘制/布局为主）；`modal:open-record` 212→170.7ms（Recalc 71→15.5ms）；`modal:close-record` 154→96.1ms；`modal:open-settings` 173→138.6ms；`search:type` 271→233.2ms；`search:clear` 123→128.5ms（含重渲染）。逐页空闲 5s 不变（home 171ms / bills 115ms / charts 103ms / assets 70ms / calendar 49ms / profile 64ms，rAF 3 次以内）。
- **验证**：`verify-01668.py` 29 项全 PASS（增量首屏/滚到底 DOM 逐字节一致/折叠展开/点行开详情/切账户重置/批量栏/原图遮罩 1285/手机 FAB、搜索、账户栈、期间面板、批量、设置子页、弹窗状态类，桌面与手机 0 JS 错误）；`qa-desktop-01663.py` 16 项全 PASS；`qa-mobile-01663.py` FAILS: []；`qa-account-default-01665.py` 14 项全 PASS；`probe-desktop-dialogs.py` 弹窗定尺恒 1.544；`pytest` 98 passed；`node --check` 全通过；`selfcheck --only version` PASS。
- **版本与安装包**：四处 bump `v0.16.68`；重封装单文件 `ZhiHuiZhang.exe`（66,126,740 字节，sha256 `9e16562d…f668dc`）与 `ZhiHuiZhang-v0.16.68-Windows-portable.zip`（66,174,789 字节，sha256 `86a4f159…037f33c`）；打包版冒烟 `/api/version=v0.16.68`、`/health=good`，内嵌 `downloads.html` 指向 `v0.16.68` 便携包，6 个改动静态资源 sha256 与仓库一致。


## v0.17 测试迭代 1（2026-12-22 · 图表页滚动联动 + 手机时间段紧凑化 + 后端连接池；测试版）

- **起因**：用户要求「图表页面滑动时旁边的图表类型选择栏随之高亮；手机端同样调整，并把手机端时间段选择按钮做小；严格检查前后端优化空间，后端自己改、前端先告知；作为 v0.17 发布并同步桌面端」。
- **图表页滚动联动**（`static/charts-v013.js`）：新增 scroll spy —— 桌面监听 `#page-charts .chart-main`、手机监听 `.main`（`passive: true`），卡片顶部越过判定线即更新 `.chart-subnav [data-chart-section]` 高亮并写入 `storeSection`；手机判定线取吸顶 `.chart-subnav` 底边 + 16px，桌面取容器顶部 + min(120px, 22% 高)；滚到底高亮 `summary`；点击子菜单后 320ms 程序化滚动锁内不回写、结束后强制校准；恢复页面 60ms 后按当前滚动位置同步。
- **手机端时间段选择器缩小**（`static/overview-water.css`）：`≤768px` 下 `.chart-periods` 由整行 grid 改为居中 4 列 44px 胶囊（190×42），按钮 44×34（原整行宽×50px 高），触控命中区仍由 `touch-target-v031.css` 的 `::after` 保底 44px；`.chart-nav` 仍占满整行。
- **后端优化**：
  - `database.py` 新增原生 sqlite3 进程内连接池（`_PooledConnection` / `_CONN_POOL_MAX=6`）：`get_conn()` 复用空闲连接，`close()` 改为回滚未提交事务后归还；已归还连接再访问抛 `ProgrammingError`（与原生关闭一致）；`check_same_thread=False` 但同一时刻只租借给一个调用方；切换 `DB_PATH` 自动丢弃旧连接；MySQL/SQLAlchemy 分支不变。每次新建连接首条查询实测线上 Linux 约 1.47ms、Windows 约 4.4ms，复用后约 0.01ms。
  - 本地 5108 预览实测（改前 → 改后）：`/api/version` 6.7→1.5ms、`/api/accounts` 11.7→1.5ms、`/api/categories` 13→2.0ms、`/api/notifications` 12~18→2.1ms、`/api/records` 19.5→8~10ms、`/api/invest/overview` 22→2.0ms；120 并发请求 2.07s 全部 200。
  - `app.py` `/api/records` 透传 `?limit=N`（`database.list_records` 原本已支持 SQL LIMIT，路由此前未接），非法值 400，`limit<=0` 等价不传。
  - 新增 `tests/test_conn_pool_v017.py` 6 项：复用同一连接、未提交回滚、`with conn` 提交、关闭后 `ProgrammingError`、池上限、`limit` 透传。
- **前端优化排查（仅告知用户，本版未改动）**：`three.min.js`（654KB）+ `mascot3d.js` 全站同步加载；`script.js` 821KB 单文件同步加载；首页引用 75 个 `<link>` + 56 个 `<script>`；18 个 CSS 仍含 `:has()`（action-controls 11 / style.css 10 / record-keypad 9 / overview-water 7 等）；`html2canvas.min.js` 全站加载但仅月度结单用。
- **验证**：`pytest` 104 passed（原 98 + 新增 6）；`node --check` 通过；`tools/selfcheck.py --only version` PASS（版本正则放宽为支持两段式 `v0.17`）；`probe-charts-017.py` 桌面+手机全 PASS（手机时间段 190×42 / 按钮 44×34）；`verify-01668.py` 29 项全 PASS；`qa-desktop-01663.py` / `qa-mobile-01663.py` / `qa-account-default-01665.py` FAILS: []；`probe-desktop-dialogs.py` 弹窗定尺恒 1.544。
- **版本与安装包**：四处 bump `v0.17`（`admin_guard.py`、SW `CACHE_NAME`/`ASSET_VERSION`/PRECACHE、`templates/index.html` 119 处 `?v=`、`static/downloads.html`）；重封装单文件 `ZhiHuiZhang.exe`（66,130,986 字节，sha256 `db6c037c4542…44d642`）与 `ZhiHuiZhang-v0.17-Windows-portable.zip`（66,179,061 字节，sha256 `9ca0e7e98c5b…c1b84d`），删除旧 v0.16.68 便携包；打包版冒烟 `/api/version=v0.17`、`/health=good`、`downloads.html` 指向 v0.17 便携包、4 个静态资源 sha256 与仓库一致。


## v0.17 测试迭代 2（v0.17.1，2026-12-22 · 前端重资源按需加载；测试版，未上线）

- **起因**：用户同意 v0.17 发布后给出的前端优化清单（重资源按需加载、`:has()` 清理等）。
- **移除已废弃的 3D 渲染依赖**（`templates/index.html`）：`three.min.js`（669,884 B）+ `mascot3d.js`（19,924 B）此前每页同步加载；自 v0.16.10 F7 起 `mascot3dShouldShow()` 恒为 `false`，账小幽统一由图片/SVG 呈现，`script.js` 在 `window.Mascot3D` 缺失时静默回退。两个 `<script>` 标签已删除（文件保留备查），首屏省 689,808 B。
- **`math.min.js`（677,224 B）按需加载**（`static/script.js`）：新增通用 `window.__zhzLoadScript(src)`（Promise 缓存，失败可重试）与 `ensureMathLib()`；金额框输入算式时 `updateAmountHint()` 触发加载并自动补算提示，`saveRecord()` 在金额含算式且库未就绪时先 `await ensureMathLib()` 再校验，普通数字记账全程不加载。
- **`html2canvas.min.js`（198,689 B）按需加载**（`static/monthly-report-v020.js`）：`exportPng()` 在点击导出时若库未加载，先显示「正在准备画图组件…」并注入脚本，成功后自动续跑导出，失败给出可重试提示；`window.__zhzMonthlyReport.exportPng()` 接口不变。
- **Service Worker**（`static/service-worker.js`）：`math.min.js`、`html2canvas.min.js` 从预缓存清单移除，首次按需加载后由 fetch 处理器运行时缓存；`CACHE_NAME`/`ASSET_VERSION` 同步 `v0.17.1`。
- **图表时间段滑块去 `:has()`**（`static/overview-water.css` + `static/charts-v013.js`）：`syncPeriodButtons()` 给 `.chart-periods` 写 `data-active-period`，CSS 改用属性选择器驱动 `--chart-period-index`，切年/季/月/周不再触发 `:has()` 样式失效重算。
- **验证**：`probe-lazyload-0171.py` 全 PASS（首屏 0 次请求 three/mascot3d/math/html2canvas、账小幽图像正常且无 3D 画布、普通数字记账不加载 math、公式 25+N 动态加载并正确入账、导出前无 html2canvas 请求且点击后成功生成 PNG 268 KB、桌面无 JS 报错）；时间段滑块 `data-active-period` 四档联动 year→quarter→month→week 对应 `--chart-period-index` 0/1/2/3；`probe-charts-017.py`、`verify-01668.py` 29 项、`qa-desktop/mobile-01663.py`、`qa-account-default-01665.py` 全 PASS（FAILS: []）；`probe-desktop-dialogs.py` 定尺恒 1.544；`pytest` 104 passed；`node --check` 全通过；`selfcheck --only version` PASS。
- **版本与安装包**：四处 bump `v0.17.1`（`admin_guard.py`、SW `CACHE_NAME`/`ASSET_VERSION`/PRECACHE、`templates/index.html` 116 处 `?v=`、`static/downloads.html`）；重封装 `ZhiHuiZhang.exe`（66,131,259 字节，sha256 `1b4c2a1122c8…fa21da`）与 `ZhiHuiZhang-v0.17.1-Windows-portable.zip`（66,179,849 字节，sha256 `b3482dae591e…e6cebd6d`），删除旧 v0.17 便携包；打包版冒烟 `/api/version=v0.17.1`、`/health=good`、首页 116 处 `?v=0.17.1` 且无重库 `<script>`、`downloads.html` 指向 v0.17.1 便携包、内嵌资源哈希与仓库一致。


## v0.17 正式版（2026-12-22 · 版本号统一为 v0.17：按需加载并入正式版，连接池回退）

- **版本号决定**：用户确认「最终版本号定为 0.17，v0.17.1 / v0.17.2 等中间版本算作测试版本，作为 v0.16 的补丁」。正式版统一为 `v0.17`：图表页滚动联动、手机端时间段选择器紧凑化、首屏重资源按需加载（移除 three/mascot3d，math/html2canvas 按需）、时间段滑块去 `:has()`、`/api/records?limit` 透传、Windows 桌面端同步；后端保持「每请求独立连接」，**不包含**测试期尝试的 SQLite 连接池。git 上 `v0.17` 标签移至正式版提交，`v0.17.1` 保留为测试版标签。
- **测试期事故与处置**：测试版（含连接池）20:12 上线，20:16:13 起线上出现 `sqlite3.DatabaseError: database disk image is malformed`（`/api/schedules/today`、`/api/budgets` 等 500；`/api/budgets/status` 读到错位值）。立即停服、保留现场（`/opt/backups/corrupt-records-v017-20261222-2016.db`）、用启动前自动备份 `records.db.bak-20261222-201213`（integrity ok、2048 条 / active 2045 / UID3 705 / 通知 85）恢复数据库，并把 `database.py` 回退为无连接池版本，服务恢复 active、`/health=good`。
- **取证**：逐页比对损坏库与 20:12:13 备份：651 页中 6 页有差异，其中 `schema_migrations` 表页与索引页（72/73 页）整页被写零，其余为合法数据变更（预算 2000→30000、维护公告时间窗、`sqlite_sequence` 随迁移递增）；损坏在 20:26 停机 checkpoint 时落入主库，导致重启后 init_db 读迁移表失败。
- **复现与结论**：本地 8 线程混合压测（13799 成功 / 1934 `RemoteDisconnected`，integrity ok）、线上隔离目录同款 gunicorn gthread + 连接池版（60s 10481 请求全成功、integrity ok）、启动后并发首请求竞态 12 轮、精确复刻 20:16 突发 6 轮（每轮 67 请求）均未复现；连接池跨线程误用 / ABA 插桩在 pytest 与 30s 压测中 0 异常；AST 扫描未发现关闭时序问题。根因无法定位，按「生产数据安全优先」永久移除连接池（SQLite 官方也建议不跨线程共享连接；新建连接首条查询仅约 1.5ms，不值得冒险）。
- **代码**：`database.py` 恢复 `sqlite3.connect(DB_PATH)` + 5 条 PRAGMA + `row_factory=Row` 的每请求独立连接（MySQL/SQLAlchemy 分支不变）；`tests/test_conn_pool_v017.py` 改为 `tests/test_conn_v017.py`（独立连接、未提交回滚、`with conn` 提交、关闭后 ProgrammingError、PRAGMA/Row 口径、`/api/records?limit` 共 6 项）；版本串统一回 `v0.17`（`admin_guard.py`、SW `CACHE_NAME`/`ASSET_VERSION`/PRECACHE、`templates/index.html` 116 处 `?v=`、`static/downloads.html`）。
- **验证**：`pytest` 104 passed；`node --check` 全通过；`selfcheck --only version` PASS（v0.17）；`probe-lazyload-0171.py` 全 PASS（FAILS: []，首屏不加载重库、公式 `25+N` 动态加载、导出 PNG 273,024 B）。
- **版本与安装包**：重封装单文件 `ZhiHuiZhang.exe`（66,127,809 字节，sha256 `704b0ec57303…20c49e`）与 `ZhiHuiZhang-v0.17-Windows-portable.zip`（66,176,021 字节，sha256 `56658d9a42b8…be3899`），删除旧 v0.17.1 便携包；打包版冒烟 `/api/version=v0.17`、`/health=good`、首页 116 处 `?v=0.17` 且重库 `<script>` 标签 0、`script.js` 含 `__zhzLoadScript`、`downloads.html` 指向 v0.17 便携包，打包内 `database.py` 无 `_CONN_POOL`。
- **上线核验**：rollout 成功（备份 `/opt/backups/pre-v0.17-final.zw2us2Ga`，上线前热备 `/opt/backups/db/records.db.pre-v017-final-20261222-205324` integrity ok）；线上 `/api/version=v0.17`、`/health=good`、首页 116 处 `?v=0.17`、重库 `<script>` 0、`script.js` 含 `__zhzLoadScript`、`downloads.html` 指向新 exe/便携包（sha256 与本地一致：`704b0ec5…20c49e` / `56658d9a…be3899`）；9 个上线文件与仓库 HEAD 哈希逐一相同；`records.db` integrity ok、records 2048 / active 2045 / UID3 707 / 通知 max id 85；journal 无 error。

## v0.18.3（2026-12-23 · 账小幽与 AI 记账提速：确定性快路径 + 口语金额归一 + 截图识别前缩图；v0.17 公告重写与比赛文档收口）

- **背景**：用户反馈「加日程要思考差不多 30 秒」并要求整体优化 AI 记账的速度、智能性、准确性（含语音与截图算法），同时完善视频拍摄指南、重写 v0.17 更新公告、对照比赛要求整理文档。团队模式 3 名队友因 429 频率限制失败后由主控接手完成。
- **确定性快路径（不调模型，0 延迟）**：`mascot_actions.quick_schedule()` 用正则解析日程短句的标题/日期/时间（支持 今天/明天/后天/下周X/周X/X月X日/YYYY-MM-DD/只写「X号」，只说月日没说年份时今年已过自动算明年；上午/下午/晚上/N点/点半/中文数字时刻；默认 09:00），命中直接 `execute(create_schedule)` 落库；`quick_query()` 解析「上个月外卖花了多少」「今天花了多少」等时间段收支查询（时间段 + 可选分类/账户/关键词，分类 0 笔时退回关键词再查），直接查库按模板出话术；`quick_command()`（主题/跳页）与寒暄固定回复沿用。`app.py` 的 `_mascot_run_agent` 接入两条快路径，`_mascot_needs_agent` 纳入快路径入口（否则「明天下午3点开会」会被当纯聊天交给模型），`_mascot_quick_hit` 命中时跳过 `_mascot_facts` 聚合。
- **模型调用策略**：`mascot_agent_chat` timeout 30→22s、max_tokens 900→700、temperature 0.6→0.4；`_chat`（文本/语音记账解析）与 `parse_image` 显式 `max_retries=0`（失败立刻换候选模型，不在慢模型上重试翻倍）；写操作直接收尾（v0.18.2 的 `_MASCOT_DIRECT_REPLY_TOOLS`）与按意图裁剪工具集（`select_tools`）继续生效。
- **口语金额归一**：`ai_service.normalize_spoken_amounts()` 把「三十块五 / 一百二十块 / 两块八毛 / 1万2千块 / 30块5」确定性转成阿拉伯数字（含中文数字解析与省略单位规则），在 `_chat` 与 `mascot_parse_record` 解析前调用，文本与语音记账共用。
- **截图识别优化**：`ai_service._prepare_vision_image()` 在送视觉模型前把最长边 >1600 或体积 >600KB 的原图缩到最长边 1600 的 JPEG（q86），体积降到 1/3~1/8；Pillow 不可用/压缩无收益时原样返回；落盘展示图仍由 `_compress_ai_image` 生成。
- **实测（5109 本地 fixture 库 + 真实模型）**：`帮我设置1月8日放假的日程` 13ms、`1月8日放假提醒我` 11ms、`明天下午3点开会` 11ms、`你好` 0ms、`查一下上个月外卖花了多少` 24ms（此前同批指令走模型 2.2~54s）；真实 `/api/records/ai` 文本「昨天打车花了三十块五」→ 30.5 / 交通 / 打车，「午饭一百二十块」→ 120 / 餐饮 / 午饭。
- **测试**：`tests/test_mascot_smart.py` 新增快路径解析/拒绝用例、`quick_query` 汇总与流式 0 次模型调用、口语金额归一、视觉缩图（34 项）；更新原 2 个日程测试为快路径/带「重复每年」走模型短路两种口径；全量 `pytest` **159 passed**；`tools/selfcheck.py` 9 项 FAIL 0（修 `CACHE_NAME` 为 `ai-accounting-v0.17` 使版本串三处一致）。
- **公告**：重写 `docs/更新公告-v0.17.md`（8 条分点，逐条对照 dev-log 核实，删除无依据的「可归档」等表述），更新线上 `notifications` id=86 标题为「v0.17 更新通知：更聪明的账小幽、更流畅的智汇账」与正文（备份 `/opt/backups/records_before_notice86_20261223-185914.db`，publish_date/visible_at 保持 2026-12-20 10:00，`list_notifications(visible_only)` 首位返回 8 行）。
- **关于页更新说明**：`app.py` 的 `APP_UPDATE_NOTES` 改为「账小幽加日程/查账秒回、回复更快更准；修复手机输入框文字偏上与预览版头像；新增安卓预览版与版本检查」，`APP_UPDATE_PUBLISHED_AT` 2026-12-22→2026-12-23；`/api/app-update` 4 项测试通过。
- **文档**：`docs/video-script.md` 重写为 v0.18.3 · 7 分 30 秒版（C01–C22，Prompt 段 C10–C15 ≥2:30，新增账小幽快路径/确认卡/思考计时、性能对比、多端安装包镜头，附拍摄前清单、素材清单、成片自检、诚实口径表）；`docs/tech-report.md` 新增 §4.5 账小幽 Agent 与提速并重生成 `docs/tech-report.pdf`（8 页）；`docs/提交材料对照.md`、`docs/README.md`、`README.md`、`docs/architecture.md`、`docs/公开文档说明.md` 数字更新（374 提交 / 61 Tag / 57 份 Prompt / 159 项回归 / 244 路由 / app.py 约 5830 行）。

## v0.18.4（2026-12-23 · 讯飞语音实测与提速、AI 快记简单句快路径、文本模型升级 GLM-4.7-Flash）

- **背景**：用户追问「讯飞 key 没有搞吗？还要其他 AI 模型我让你优化的」。核查发现 `.env`（本机与线上）早已配置 `XUNFEI_APP_ID/XUNFEI_API_KEY/XUNFEI_API_SECRET`，v0.18.3 汇报中「无讯飞 key」的口径有误；同时 AI 快记文本解析、账小幽记账、截图识别仍走旧的 `glm-4.5-flash`（实测 8~27s），需要把提速从账小幽扩到其他 AI 链路。
- **讯飞语音（真实可用 + 算法优化）**：用 5.55s 16kHz/16bit/mono 中文语音样本实测 `transcribe_audio_xunfei` 返回正确文字（「欢迎大家来体验达摩院推出的语音识别模型。」）；`business` 按官方 v2 文档显式带 `eos=3000`、`ptt=1`（标点）、`nunum=1`（阿拉伯数字）；音频帧间隔 `XUNFEI_FRAME_INTERVAL` 0.04→0.02（实测 1.54s→1.01s，线上 HTTP 1.02s、本地 0.84s）；前端 `static/voice-v017.js` 的 `resampleLinear` 在降采样（44.1k/48k→16k）时改为窗口取平均（盒式低通抗混叠），减少高频噪声折叠造成的转写错字；升采样/同采样率仍走线性插值。
- **文本模型升级与降级链**：`TEXT_MODELS` 默认 `glm-4.7-flash,glm-4-flash,glm-4.5-flash`（智谱新一代永久免费模型，实测同一套记账提示词 1.8~2.7s；旧 `glm-4.5-flash` 慢时 8~19s 且官方已列入下线计划）；`VISION_MODELS` 保持 `glm-4.6v-flash,glm-4v-flash`（4.6v 429 时 0.1~0.4s 内降级 4v）。`_create_completion` 新增 `PRIMARY_MODEL_TIMEOUT_CAP=10.0`：有备用候选时首选模型 10s 封顶，超时立刻降级，避免「首选干等 20s + 再降级」拖到 26s+；`generate_notification` 补 `timeout=REQUEST_TIMEOUT, max_retries=0`。真实 10 类意图（记账/收入/转账/借贷/报销/联系人/投资/听不懂/人名数字干扰）10/10 解析正确。
- **AI 快记简单句快路径**：`ai_service.quick_record_intent()` 在 `parse_intent()` 最前（无补充修改上下文、无 AI 记忆命中时）尝试确定性解析：金额必须带 块/元/¥ 或「花了/到账…」后的唯一数字；类型按收入/支出关键词；分类按关键词表（餐饮/交通/居住/医疗/教育/娱乐/购物/工资薪酬/其他收入，顺序即优先级）；账户按用户真实账户名最长匹配或常见渠道词；日期支持 今天/昨天/前天/明天、X月X日、YYYY-MM-DD、中午/晚上 与当前时间；摘要去掉金额/日期/账户/口头填充词。借贷、转账、投资、报销、联系人、多金额、问句、超 60 字一律返回 None 交回模型；命中后仍走 `_normalize_intent` 同一套校验（金额/分类/账户模糊纠正/auto_corrected）。
- **实测**：本地临时库真实 HTTP `/api/records/ai`：「午饭三十块五」201/48.6ms（30.5 餐饮 午饭）、「昨天打车花了30」201/38.5ms（30.0 交通 打车 昨天 00:00）；复杂句「借给小王20元」走模型 4.9s（含 429 降级）；`parse_intent` 模型路径 2.4~5.1s（此前 8~27s）；`mascot_parse_record` 5.3s→4.0s；`parse_image` 6.7s→3.9s（4.6v 429 降级 4v）；线上 `/api/asr/xunfei` 1.02s、账小幽快路径 0~25ms。
- **测试**：新增 `test_quick_record_intent_hits_simple_bookkeeping` / `_rejects_complex_sentences` / `test_parse_intent_uses_quick_path_without_model` / `test_free_model_chain_prefers_newest_flash` / `test_create_completion_caps_primary_timeout_and_falls_back`（`tests/test_mascot_smart.py`）与 `test_xunfei_request_uses_punctuation_numeric_and_fast_pacing`（`tests/test_voice_asr.py`）；口语金额补 `30块5`/`30块五` 混写用例；全量 `pytest` **165 passed**（22 个测试文件），`node --check static/voice-v017.js` 通过，`tools/selfcheck.py` 9 项 FAIL 0。
- **上线**：备份 `/opt/backups/ai_service_v0183_*.py` 与 `voice-v017_v0183_*.js` 后覆盖 `ai_service.py`、`static/voice-v017.js`，重启 `zhihuizhang.service` active、`/health=good`、`/api/version=v0.17`；线上核验 ASR 1.02s 返回正确文字、快路径 0~25ms、`TEXT_MODELS=['glm-4.7-flash','glm-4-flash','glm-4.5-flash']`。
- **文档**：`README.md`（模型/语音/降级表/165 项/快路径）、`docs/tech-report.md` §4.5 扩为 v0.17–v0.18.4 并重生成 `docs/tech-report.pdf`、`docs/architecture.md`、`docs/提交材料对照.md`、`docs/video-script.md`（v0.18.4 版）、`docs/公开文档说明.md`、`docs/语音API配置指引.md`（补充当前部署已配置并实测）。

---

## v0.18.5（2026-12-24 · 收入分类拆「奖金津贴」、账小幽金额排序默认只看支出、补 4 条回归）

- **收入分类拆细**：`ai_service.quick_record_intent()` 原先 `_QUICK_INCOME_SALARY_RE` 把「奖金/绩效/提成/补贴/津贴」也归入「工资薪酬」；拆为 `_QUICK_INCOME_SALARY_RE`（工资|薪水|薪资|月薪|薪酬 → 工资薪酬）与 `_QUICK_INCOME_BONUS_RE`（奖金|绩效|提成|补贴|津贴 → 奖金津贴），其余收入仍「其他收入」；`is_income` 判定同时看两个正则。实测：`奖金5000元` → income/5000.0/奖金津贴；`绩效2000元` → 奖金津贴；`这个月工资收入8000元` → 工资薪酬。
- **账小幽查账不再混入转账**：`mascot_actions._tool_query_records()` 在 `sort` 为 `amount_desc/amount_asc` 且未传 `type` 时默认按 `expense` 过滤；显式传 `type=income/transfer` 按传入查询；`TOOL_SPECS.query_records` 与 `sort` 说明补充该默认行为。起因：录屏 C08 原句「帮我查一下上个月支出最高的三笔」模型未传 type，结果把转账排进了支出。
- **测试**：新增 `test_quick_record_intent_evening_takeout`、`test_quick_record_intent_rejects_debt_and_repay`、`test_quick_record_intent_bonus_category`（`tests/test_mascot_smart.py`，39→42）与 `test_query_records_amount_sort_defaults_to_expense`（`tests/test_mascot_actions.py`，17→18）；全量 `pytest` **169 passed**（22 个测试文件）。
- **文档**：`README.md`、`docs/tech-report.md`（§4.5 增 v0.18.5 行并重生成 `docs/tech-report.pdf`）、`docs/architecture.md`、`docs/video-script.md`、`docs/提交材料对照.md` 口径 165→169。
- **文档勘误（同日追加）**：`tech-report.md`、`conversation-cases.md`、`video-script.md`、`提交材料对照.md` 中「`ai_memory` 无 user_id / 全局共享纠错池」为 v0.16 早期口径，现已过时；自提交 `dd3b398`（AI 记忆/纠错日志/反馈按 user_id 隔离）起表含 `user_id` 且查询按当前用户过滤（`list_ai_memories`/`search_ai_memories` → `WHERE user_id = ?`），统一改为「按用户隔离的个人纠错记忆，各用户经验不互通、不宣称千人千面」。重生成 `tech-report.pdf`。
