# 开源发布核对（Production OSS Edition）

## 双轨仓库同步架构

本项目采用**「本地开发仓（Private Dev） ↔ 开源发布仓（Public OSS）」同源双轨架构**：

1. **同源单代码库**：核心中枢（`hub/`）、Android 客户端（`android/`）与 Windows 执行端（`win-worker/`）在开发版与开源发布版之间保持 100% 同一套架构源码，私有账号、网关与高权限宿主透传全部收敛至本地 `.gitignore` 隔离的 `hub/config.json` 与 `hub/data/quota-policy.json`。
2. **路线 B 免网关开箱即用**：未安装私有 Magpie 网关时，只需配置 `OPENAI_API_KEY`（及可选 `OPENAI_BASE_URL` / `OPENAI_MODEL`）或填写 `hub/config.json` 的 `directProvider`，即可直接运行「隔离 Git Worktree 编码 → 只读二审 → 单测门禁自动落仓」全闭环。
3. **「开发实时迭代 ↔ 开源生产门禁晋级」两阶段发布**：日常开发迭代仅执行 `npm --prefix hub run release:sync` 同步私有开发主仓；默认累计满 3 个稳定小版本并在本地通过全量单测、`smoke-gate` 与 Android 构建校验后，再执行以下命令晋级同步至开源生产仓并完成全量历史隐私校验：

```sh
npm --prefix hub run release:promote-oss
```

## 当前发布基线状态

- **当前版本**：`v0.13.6`（同步自开发主干 `87ffb28`）
- **公开历史审计（`audit-public-history.mjs`）**：`PASSED (ok: true, findings: 0)`
- **第三方许可证与图标合规**：`PASSED`（全部通道图标均已替换为 `generate-oss-icons.mjs` 程序化生成的 MIT 几何图标）

## 公开上架门禁核对清单

- [x] 公开基线与旧开放 PR 处置已完成（旧堆叠 PR 已归档关闭，有效增量已合入主干）
- [x] 公开仓库全量 Git 历史审计通过（零运行日志、零 SQLite 台账、零密钥/个人邮箱/飞书 ID/内网尾网 IP）
- [x] 实例凭据完全外置隔离（仓库仅含 `hub/config.example.json` 与 `win-worker/config.example.json` 模板）
- [x] `THIRD_PARTY_NOTICES.md` 全部图标资源已替换为项目自生 MIT 资源并附商标声明
- [x] 路线 B 免私有网关 OpenAI 兼容直连闭环单测与主链路 `smoke-gate` 通过
- [x] `LICENSE`、`SECURITY.md`、`CONTRIBUTING.md` 与 `CODE_OF_CONDUCT.md` 已补齐
