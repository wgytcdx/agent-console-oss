# Android 真机验收清单

本清单覆盖 USB 安装、Tailscale 连接、HTTPS 配对、任务链路、OTA 和断网恢复。USB 调试与 App 访问 Hub 使用两条独立链路。

## 环境准备

1. 在手机启用开发者选项和 USB 调试。
2. 用 USB 连接手机并接受 RSA 授权。
3. 确认设备状态为 `device`。

```sh
ADB="${ANDROID_HOME:-android/.toolchain/sdk}/platform-tools/adb"
"$ADB" devices -l
"$ADB" -d install -r android/app/build/outputs/apk/release/app-release.apk
```

4. 在手机安装并登录 Tailscale，确认手机与 Mac 在同一 Tailnet。
5. 在 Mac 读取当前 Tailscale IPv4 和 Hub 端口。Release 包填写受证书信任的 HTTPS 地址，Debug 包可在回环或 Tailscale IPv4 上使用受限 HTTP。
6. 通过设备自己的安全通道传递配对令牌，配对完成后清理剪贴板。

## 验收步骤

| 编号 | 操作 | 通过标准 |
| --- | --- | --- |
| A1 | Release 包启动 | 首屏打开，未出现明文通信错误 |
| A2 | HTTPS 配对 | 健康检查成功，令牌保存后重启应用仍能连接 |
| A3 | 任务读取 | 任务列表、详情、事件和产物可读取 |
| A4 | 任务操作 | 新建、保存分派、开始执行、暂停、恢复和验收按权限生效 |
| A5 | 实时状态 | WebSocket 连接后状态变化能在手机端刷新 |
| A6 | 产物下载 | 图片、视频和 APK 下载成功，失败时显示明确错误 |
| A7 | OTA | Hub 发布更高 `versionCode` 后出现升级提示，下载、SHA-256 校验和安装成功 |
| A8 | 断网恢复 | 暂停 Tailscale 后出现断线状态，恢复后自动重连并刷新任务 |
| A9 | Release 明文门禁 | Release 包的 Manifest 为 `usesCleartextTraffic=false` |
| A10 | Debug 范围门禁 | Debug 仅接受回环或 Tailscale IPv4 的 HTTP 地址 |

## 当前证据

- 本轮已将 Release 明文通信默认关闭，Debug 仅允许回环或尾网 IPv4 的 HTTP。
- 当前环境缺少 Java Runtime，`./gradlew :app:testDebugUnitTest --no-daemon` 尚未启动；Android 真机设备也未连接。
- 真机 HTTPS、Tailscale、OTA 和断网恢复状态为 `NOT_VERIFIED`，待连接 Android 设备后按 A1–A10 逐项填写证据。
