# Android 指挥台

Android 8.0（API 26）及以上。通过手机的 Tailscale 连接 Mac Hub。任务页支持创建、选择负责人和执行者、派单、查看进度与验收；农场显示 Mac 与各组件状态；额度页展示用量、到期和止派线。

## 构建

在 `android/` 目录运行构建命令。使用 JDK 17 或 21，安装 Android SDK Platform 35、Build Tools 35.0.0 和 Platform Tools。Gradle 版本见 [Wrapper 配置](gradle/wrapper/gradle-wrapper.properties)，Android Gradle Plugin、Kotlin 和 Compose 插件版本见 [构建配置](build.gradle.kts)。

```sh
./gradlew :app:assembleDebug
./gradlew :app:lintDebug
```

APK 位于 `app/build/outputs/apk/debug/app-debug.apk`，Android Studio 可直接打开 `android/` 目录。构建前请配置 `ANDROID_HOME` 环境变量（或在 `android/local.properties` 中写入 `sdk.dir=/path/to/Android/sdk`），并确保 `JAVA_HOME` 指向 JDK 17 或 JDK 21。

## 首次使用

1. 在 Mac 按 [部署与配对](../docs/deployment.md) 启动 Hub 并获取令牌。
2. 手机启用 Tailscale，然后打开「连接设置」，录入 Hub 的完整 HTTP 尾网地址、端口和令牌。连接成功后凭据经 Android Keystore 加密保存在本机。
3. 创建任务并填写验收标准。进入详情后选择执行者、保存分派、开始执行。待验收时填写意见并选择通过或打回。
4. Android 只有一个 VPN 槽位，Clash 和 Tailscale 不能同时作为系统 VPN。切回 Tailscale 后应用会自动重连。
