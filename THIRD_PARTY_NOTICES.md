# 第三方资源与许可证清单

本文件记录公开仓库中由构建工具、运行依赖和界面资源带入的材料。项目源码与自制图标均遵循根目录 MIT 许可证，第三方构建/运行时依赖按各自开源许可证处理。

## 构建与运行依赖

| 材料 | 版本 | 许可证 | 来源与核对入口 |
| --- | --- | --- | --- |
| Gradle Wrapper | 8.9 | Apache-2.0 | `android/gradle/wrapper/gradle-wrapper.jar` 与 `gradle-wrapper.properties` |
| Android Gradle Plugin | 8.7.3 | Apache-2.0 | `android/build.gradle.kts`，坐标 `com.android.application` |
| Kotlin Gradle Plugin | 2.0.21 | Apache-2.0 | `android/build.gradle.kts`，坐标 `org.jetbrains.kotlin.android` |
| Kotlin Compose Compiler Plugin | 2.0.21 | Apache-2.0 | `android/build.gradle.kts`，坐标 `org.jetbrains.kotlin.plugin.compose` |
| AndroidX Activity Compose | 1.9.3 | Apache-2.0 | `android/app/build.gradle.kts`，坐标 `androidx.activity:activity-compose` |
| Jetpack Compose BOM | 2024.10.01 | Apache-2.0 | `android/app/build.gradle.kts`，坐标 `androidx.compose:compose-bom` |
| Jetpack Compose Material 3 | 由 BOM 管理 | Apache-2.0 | `android/app/build.gradle.kts`，坐标 `androidx.compose.material3:material3` |
| OkHttp | 4.12.0 | Apache-2.0 | `android/app/build.gradle.kts`，坐标 `com.squareup.okhttp3:okhttp` |
| Go Standard Library (`pty-daemon`) | Go 1.22+ | BSD-3-Clause | `hub/pty-daemon/go.mod`，零第三方 Go 模块与零 CGO 依赖 |
| JUnit 4 / Hamcrest / Gson（仅测试） | 由 Gradle 8.9 分发包提供 | EPL-1.0 / BSD-3-Clause / Apache-2.0 | `android/app/build.gradle.kts` `testImplementation`，仅用于本地/CI JVM 单测，不打入 APK |

Hub 与 Win Worker 运行时均为零 npm 依赖。Android 单测仅使用构建环境提供的 JUnit / JSON 测试类库。

## 图标与设计资源

| 路径 | 当前状态 | 许可证 |
| --- | --- | --- |
| `hub/src/dashboard/icons/*.png` | 由项目内置 `hub/scripts/generate-oss-icons.mjs` 程序化生成的几何通道图标，不含第三方品牌原图或外部设计工具资产。 | MIT（本项目原创生成） |
| `android/app/src/main/res/drawable-nodpi/ic_agent_*.png` | 与 Web 端图标逐字节一致的自生几何图标。 | MIT（本项目原创生成） |
| `hub/src/dashboard/favicon.svg` | 项目内原创 SVG。 | MIT |
| `android/app/src/main/res/drawable/console_mark.xml` | 项目内原创 Android Vector Drawable。 | MIT |
| `docs/images/showcase/*.webp` | 基于虚拟中性夹具数据在本地无头渲染导出的实机界面演示图集（零 EXIF/XMP 元数据与第三方受版权保护素材）。 | MIT |
| `docs/images/demo.gif` | 基于虚拟中性夹具数据在本地录制的实机界面动图演示（不含隐私信息与第三方受版权保护素材）。 | MIT |
| `docs/images/diagrams/*.svg` | 项目内程序化生成的深浅色矢量协同拓扑图与系统架构图。 | MIT |

> 商标声明：文档与界面中提及的 OpenAI、Codex、Anthropic、Claude、Google、Gemini、xAI、Grok、腾讯混元、阿里云百炼、飞书与 Tailscale 等名称仅用于描述兼容通道或协议对接能力，相关商标归各自权利人所有。
