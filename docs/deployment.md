# 部署与配对

## Mac 登录自启

1. 准备 Node 22.13+，确认本机 Codex CLI 已经能使用现有账户。运行 `hub/scripts/node22 -v` 检查版本。默认数据目录是本项目的 hub/。
2. 启动已有的 Tailscale。Hub 首次创建 config.json 时读取 Tailscale 客户端的 IPv4 地址。只在该地址出现在本机 utun 网卡时打开尾网监听，同时监听 127.0.0.1。尾网断开时仍可在本机访问，恢复时 Hub 每 5 秒检查监听。
3. 在项目根目录运行 `hub/scripts/install-launchd.sh`。脚本在 ~/Library/LaunchAgents/ 写入 local.agent-console.hub.plist，使用实际 Node 路径启动服务。登录后自启，退出后由 launchd 拉起。安装脚本会重载同名服务，更新时先看农场是否有运行中的任务。
4. 运行 `launchctl print "gui/$(id -u)/local.agent-console.hub"` 确认 state 为 running。查看 `hub/logs/service.log` 的启动探活。Hub、DSH、Magpie、Codex、Tailscale 分别报告。若端口占用，修改 hub/config.json 的 port 并重启 Hub；手机端也要更新端口。
5. 仅需临时前台调试时，可在单独的 HUB_HOME 创建私有配置，选用空闲端口。卸载常驻任务可执行 `launchctl bootout "gui/$(id -u)/local.agent-console.hub"`，并移走对应的 LaunchAgents plist。账本、产物保存在原数据目录。

## 首次连接手机

在项目根目录执行。第一条命令显示地址，第二条命令将令牌放入 Mac 剪贴板。把令牌通过自己的设备安全传给手机，在录入后清空剪贴板。

```sh
hub/scripts/node22 --input-type=module -e "import {configure} from './hub/src/config.mjs';const c=configure();console.log('http://'+c.tailscaleIp+':'+c.port)"
hub/scripts/node22 -e "process.stdout.write(JSON.parse(require('node:fs').readFileSync('hub/config.json')).token)" | pbcopy
```

在手机上启用 Tailscale，打开 APP「连接设置」，填入地址、端口和配对令牌。手机会先请求健康接口，成功后将令牌用 Android Keystore 加密保存。Android 只有一个 VPN 槽位，使用指挥台时需从 Clash 切换到 Tailscale。农场显示「Mac 掉线」时可查看最后在线时间。401 表示凭据有误，重新录入即可。

Mac 的 hub/config.json 权限须为 0600。替换 token 后重启 Hub 并重新配对手机。Hub 的 HTTP 与 WS 统一校验 Authorization 请求头，令牌不进入 URL。尾网以外不需要端口转发。

## 免网关直连开箱模式（Route B · 社区快速上手）

未安装私有 Magpie 本地网关（`:3425`）或 DSH 桥（`:51585`）的 macOS / Linux 开发者，可直接提供任意标准 OpenAI 兼容 API Key（如 OpenAI、DeepSeek、OpenRouter、Ollama、百炼兼容端点等），一键启动并跑通「隔离 Git Worktree 编码 → 双盲方案 / 只读代码二审 → 单测门禁自动合入」全链路：

```sh
AGENT_CONSOLE_OPENAI_API_KEY="sk-..." \
OPENAI_BASE_URL="https://api.openai.com/v1" \
OPENAI_MODEL="gpt-4o-mini" \
./hub/scripts/node22 hub/src/server.mjs
```

也可复制 `hub/config.example.json` 为 `hub/config.json`（权限须设为 `0600`）并在 `directProvider` 中持久化配置；公开或多人测试环境建议保留示例配置中的 `phase2.dotIsolated: true` 与 `quotaPolicy.autoReleaseOnApprove: false`。

## 实例私有标识与资产配置

生产账号、飞书标识、节点地址和额度数值不写入仓库。Antigravity 账号使用 `phase2.agyAccount`（及 `phase2.agyPlan` / `AGENT_CONSOLE_AGY_ULTRA_ACCOUNT`）配置，未配置时 Gemini / Claude 派单保持阻断。界面与告警展示名称可通过 `identityLabels` 自定义（默认采用中性化的 `管理员`、`DSH`、`本机 Codex`、`远端协同`、`Codex 共享池`、`OpenAI 兼容直连`）。外部资产首次只建立空值目录，通过已鉴权的 `POST /api/assets/register` 和 `POST /api/assets/update` 写入实例额度。

公开仓库只保留合成测试夹具。真实令牌、数据库、日志、任务工作区和构建产物保存在 `.gitignore` 排除的本地目录。

## DSH 本机桥配对

1. 保持 DSH 和原有本地桥运行。Hub 使用本机 51585 的 /ios/v1，配置中的 whaleSession 填入本人已确认的 DSH 会话 ID。
2. 在项目根目录运行 `hub/scripts/node22 hub/scripts/dsh-pair.mjs`。首次连接使用本机桥公开的配对入口获取短期挑战，以 P-256 签名完成设备登记。凭据保存在 ~/.dsh-bridge-client/agent-console-device.json，权限 0600。
3. 若 DSH 提示需要允许设备，请在 DSH 的桥配对界面确认后重跑命令。若提示目标会话不在清单，请核对 whaleSession。命令返回「配对有效，目标会话在清单中」即可派单。
4. 在手机上将执行者设为「DSH」，或用 `hub/scripts/node22 hub/scripts/sample.mjs whale` 发一条真实合成问候。可在日志与 REPLY.md 查看回执。

## 账户和健康

配置 `phase1.codexEnabled: true` 与 `phase2.codexFullRouting: true` 后，Hub 可派单给 Codex，按 5 层路由优先调度 `codex-pool/gpt-6.2-sol`（短期 Key `--cost 2` 硬上限，余额 < \$5 需确认）、`codex` Plus（`gpt-6.2-sol`，16:00 后或距周重置 ≤ 72h 且全窗 ≥ 50% 自动升档 `gpt-6.2-astra`）与关闭自动重置的 `codex/gpt-6-luna` Free 账号。填写仓库时使用独立 Git Worktree，可通过 `phase1.codexRepositories` 限定允许的仓库根路径。

配置 `phase2.agyEnabled: true` 和 `phase2.agyAccount` 后，Hub 通过本机已登录的 `/Applications/Gemini.app/Contents/Helpers/agy` 无头 CLI 受控派单给 `gemini`（默认 `gemini-4-neon-high`，余量充裕时 16:00 升档 `gemini-4-neon-xhigh`）与 `claude`（默认 `claude-sonnet-5-5-high`，余量充裕时 16:00 升档 `claude-opus-5-5-high`），并分别校验 Magpie `antigravity` 下的 Gemini 与 Claude 5h/7d 窗口余量（< 20% 止派，同池并发 = 1）。

农场的「唤醒并探活」立即处理 Hub 自有的文件队列、检查尾网监听并重新探活。Hub、DSH 桥、Magpie、Codex CLI、Antigravity CLI、Tailscale 分别报告状态。

## Phase 2 巡检与确认

在 Hub 私有配置中设置 `phase2.sweepEnabled: true` 并重启，可启用北京时间 16:00 巡检。Hub 启动时补最近一次应到的巡检，运行中每 30 秒检查一次。SQLite 按北京日期保存一份建议，覆盖已分派、已有线路且未进入自动派单队列的 DSH、Codex、Gemini、Claude 及 Grok 任务，并同步在看板汇总 48 小时内临期批次与 ≥ 50% 的充裕周期窗口提醒。建议生成后如任务或线路有变，需重新核对。

用只读令牌打开看板后，可核对巡检建议。逐项确认时输入执行令牌。Hub 校验同源请求和两分钟内的一次性确认值，再复用既有执行门禁派单。

填写 `phase2.sweepFeishuRecipient` 可将巡检待确认数量发到指定飞书用户或群。飞书群 ID、接收者 ID、应用凭据和回执路径必须通过私有配置或 `AGENT_CONSOLE_FEISHU_*` 环境变量提供。Hub 默认读取 `~/.config/agent-console/feishu-app.json`（或私有配置 `feishu.credentialsFile`），仅发送日期和建议数量。巡检编号作为飞书请求去重键，Hub 持久化投递结果，并在第一次尝试后 45 分钟内重试。接收者留空时可继续使用看板巡检。

## Grok 免费调研与可选协作

在任务里选择 Grok 并留空 Git 仓库，即可通过本机已登录的免费 CLI 执行文本任务。Hub 用独立目录、只读权限和两分钟超时运行 CLI。用量不入 Hub 账本。CLI 出错时，任务退回已分派并在详情时间线显示脱敏错误。

任务详情的「可选协作」中，双盲方案和只读审查可分别开启，默认关闭。双盲方案支持在 `DSH`、`Codex`、`Gemini`、`Claude` 之间任选两方独立输出方案，交付后由 DSH 汇总附入主任务简报。只读审查针对已交付文本与 Worktree 变更（大体积变更自动挂载只读 Worktree 检视），最多两轮；第二轮仍有阻断项时进入「阻塞待裁决」，由人工记录裁决并再验收。修改已审查内容会令旧审查结果失效，需重新运行受影响的检查。
