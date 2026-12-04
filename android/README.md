# Android 指挥台

Android 8.0（API 26）及以上。通过手机的 Tailscale 连接 Mac Hub。任务页支持创建、选择负责人和执行者、派单、查看进度与验收；农场显示 Mac 与各组件状态；额度页展示用量、到期和止派线。

## 构建

从 android/ 执行。使用 JDK 17 或 21，Android SDK Platform 35、Build Tools 34.0.0、Platform Tools。设置 ANDROID_HOME 或在本机 local.properties 填 sdk.dir。Gradle Wrapper 固定 8.9，Kotlin 和 Compose 编译插件固定 2.0.21。

```sh
./gradlew :app:assembleDebug
./gradlew :app:lintDebug
```

APK 位于 app/build/outputs/apk/debug/app-debug.apk。Android Studio 可直接打开 android/。本次 Mac 构建把 SDK 存在 android/.toolchain/sdk，本机 local.properties 已指向该目录。JDK 可通过 `export JAVA_HOME="$HOME/tools/jdk-21.0.12.1+1/Contents/Home"` 选用。

## 首次使用

1. 在 Mac 按 [部署与配对](../docs/deployment.md) 启动 Hub 并获取令牌。
2. 手机启用 Tailscale，然后打开「连接设置」，录入 Hub 的完整 HTTP 尾网地址、端口和令牌。连接成功后凭据经 Android Keystore 加密保存在本机。
3. 创建任务并填写验收标准。进入详情后选择执行者、保存分派、开始执行。待验收时填写意见并选择通过或打回。
4. Android 只有一个 VPN 槽位，Clash 和 Tailscale 不能同时作为系统 VPN。切回 Tailscale 后应用会自动重连。
