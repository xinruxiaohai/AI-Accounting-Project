# 语音 API 配置指引（讯飞 IAT）

> 目标：把「语音记账」从浏览器降级模式升级为讯飞专业识别。
> 本文只使用占位符。真实密钥只保存在部署环境的 `.env` 或密钥管理服务中，不要写入文档、聊天记录或提交。

## 一、两套 Key 的分工

| 用途 | 环境变量 | 是否必需 |
|---|---|---|
| AI 记账 / 账小幽聊天 / 截图识别（智谱 GLM） | `ZHIPU_API_KEY` | 可选；不配只影响 AI 功能，手工记账正常 |
| 语音转文字（讯飞 IAT） | `XUNFEI_APP_ID` / `XUNFEI_API_KEY` / `XUNFEI_API_SECRET` | 可选；三项齐全才启用讯飞 |

**不配讯飞也能用语音**：系统会自动使用浏览器自带的 Web Speech 识别（Chrome/Edge 需联网），中文精度和稳定性不如讯飞。三项齐全时优先走讯飞，调用失败自动降级并保留已录内容。

**当前部署状态（v0.18.4 实测）**：本机与线上 `.env` 已配置三项讯飞凭证，并用真实中文语音样本走通 `/api/asr/xunfei`（5.55 秒 16kHz WAV → 本地 0.84s / 线上 1.02s 返回正确文字）。v0.18.4 起首帧显式带 `ptt=1`（标点）、`nunum=1`（阿拉伯数字）、`eos=3000`（后端点静默），音频帧间隔 40ms→20ms；前端录音降采样由线性插值改为窗口平均（盒式低通抗混叠），减少转写错字。

## 二、申请讯飞 Key

1. **注册**：打开 <https://www.xfyun.cn/>，按页面提示完成账号注册。
2. **实名认证**：进入控制台完成实名认证；未认证无法调用接口。
3. **创建应用**：控制台 → 创建应用 → 名称填「智汇账」→ 选择合适分类 → 提交。
4. **添加服务**：进入应用 → 左侧「语音听写（流式版）」→ 领取免费额度或开通试用。具体额度以控制台用量页为准。
5. **记录三项凭据**：应用详情页 →「服务接口认证信息」中的 `APPID`、`APIKey`、`APISecret`。三项缺一不可，且为应用专属。

## 三、配置到部署环境

> 以下命令中的 `<DEPLOY_USER>`、`<DEPLOY_HOST>`、`<SSH_KEY_PATH>`、`<APP_DIR>`、`<SERVICE_NAME>` 均为占位符，请替换为你自己的部署配置。推荐使用密钥登录，不要使用口令或把私钥提交到仓库。

### 方式 A：SSH 登录后编辑（推荐）

```bash
ssh -i "<SSH_KEY_PATH>" <DEPLOY_USER>@<DEPLOY_HOST>
cd <APP_DIR>
nano .env
```

在 `.env` 末尾追加三行，把值换成你自己的凭据：

```ini
XUNFEI_APP_ID=your_app_id
XUNFEI_API_KEY=your_api_key
XUNFEI_API_SECRET=your_api_secret
```

保存退出后重启服务并检查：

```bash
sudo systemctl restart <SERVICE_NAME>
sudo systemctl is-active <SERVICE_NAME>
curl -fsS http://127.0.0.1:5000/api/version
```

### 方式 B：本机终端一条命令追加

```bash
ssh -i "<SSH_KEY_PATH>" <DEPLOY_USER>@<DEPLOY_HOST> \
  "cd <APP_DIR> && \
   printf '\nXUNFEI_APP_ID=%s\nXUNFEI_API_KEY=%s\nXUNFEI_API_SECRET=%s\n' 'your_app_id' 'your_api_key' 'your_api_secret' >> .env && \
   sudo systemctl restart <SERVICE_NAME> && sleep 3 && \
   sudo systemctl is-active <SERVICE_NAME> && curl -fsS http://127.0.0.1:5000/api/version"
```

> 不要把真实密钥粘贴到公开 Issue、聊天记录或文档中。若怀疑泄露，立即在讯飞控制台轮换凭据，并更新部署环境的 `.env`。

## 四、验证是否生效

1. 打开部署地址 `https://<DEPLOY_HOST>`，按 **Ctrl+F5** 强刷。
2. 打开 AI 快记或账小幽聊天，点麦克风说一句「昨天买咖啡二十五」。
3. 观察语音状态条：
   - 绿色「已识别：昨天买咖啡25」→ 成功，走的是讯飞；
   - 琥珀色「已切换到浏览器识别」→ 讯飞失败，已自动降级（查看服务端日志）；
   - 红色「未识别到语音，请重试」→ 未听清或未录到。
4. 服务端日志（只记录 uid、字节数、耗时与结果，不记录语音内容和识别文字）：

```bash
sudo journalctl -u <SERVICE_NAME> -n 50 | grep asr-xunfei
```

## 五、常见错误与处理

| 现象 / 错误码 | 含义 | 处理 |
|---|---|---|
| `10165` / 提示无权限 | 应用未添加「语音听写（流式版）」服务 | 回控制台为应用添加服务 |
| `11200` | 功能未授权（方言/高级功能） | 使用默认普通话即可 |
| `10105` / `10106` | 参数不合法 | 确认代码已包含 v0.16.19.1 的 v2 帧格式修复；仍报错时记录错误码排查 |
| `10161` | 超时或音频为空 | 说话太短或麦克风无权限，重录一次 |
| 额度用尽 | 免费额度用完 | 控制台查看用量，等待刷新或购买套餐 |
| 一直显示「已切换到浏览器识别」 | 讯飞调用失败 | 确认 `.env` 三行均有值，且已重启服务 |

**排错第一步**：确认 `.env` 三行都有值 → 已重启服务 → `journalctl` 中存在 `[asr-xunfei]` 记录。

## 六、注意事项

- 密钥只存在服务端 `.env`，不会下发到浏览器；前端拿不到。
- 修改 `.env` 后必须重启服务才生效（应用启动时读取一次）。
- `.env` 已被 `.gitignore` 忽略；`.env.example` 只保留占位符。
- 讯飞按次计费，音频会上传到讯飞服务器做识别。对隐私敏感时，可在「设置 → AI 功能」关闭语音 AI 记账，或不配置讯飞（仅使用浏览器识别）。
