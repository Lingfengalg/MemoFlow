# MemoFlow

> 个人渐进学习工作台：融合 SuperMemo 渐进阅读思想、确定性 FSRS-6 间隔重复算法、洛谷式 04:00 每日打卡热力图、PDF/公式框选 AI 伴读（Antigravity MCP），以及支持 **Windows / Linux / Android** 离线多端收敛的自部署同步体系。

[![CI](https://github.com/Lingfengalg/MemoFlow/actions/workflows/ci.yml/badge.svg)](https://github.com/Lingfengalg/MemoFlow/actions/workflows/ci.yml)
[![Release](https://github.com/Lingfengalg/MemoFlow/actions/workflows/release.yml/badge.svg)](https://github.com/Lingfengalg/MemoFlow/actions/workflows/release.yml)

---

## 核心特性

- **双轨渐进学习与防崩盘调度**
  - `Topic`（概念切片，A-Factor 递增调度）+ `Item`（主动回忆闪卡，锁定 `ts-fsrs@6.0.1` FSRS-6 算法、`enable_fuzz: false`）+ `Exercise`（依赖前置概念自动解锁的练习节点与错因溯源）。
  - 每日分类预算 + 优先级队列 + 一键预演/应用/撤销的顺延（Auto-postpone）防积压机制。
- **纸墨研习室阅读器与 AI 伴读（Antigravity MCP）**
  - 内置 PDF、Markdown、纯文本与 C/C++ 源码双模阅读器，支持划词摘录、公式区域框选 PNG 裁图、PDF 目录一键导入章节。
  - 通过 Antigravity MCP 插件（`apps/agy-plugin`）将当前锚点上下文与裁图无感同步给 AI，生成待审闪卡草稿并经人工审核入库。
- **洛谷式每日打卡热力图**
  - 按 `04:00` 学习日切分，统一累计复习、阅读推进、练习完成与专注计时分值。
- **真正跨平台离线优先 + 自部署同步（`sync-v1`）**
  - **Windows / Linux 原生桌面端**（Tauri v2 + 本地 Node 24 Sidecar + SQLite WAL/FTS5，零管理员权限安装、支持系统托盘与当前用户开机自启）。
  - **Android 原生离线端**（Capacitor + IndexedDB 离线存储 + 与桌面端共享 `@memoflow/core` 确定性 FSRS-6 引擎，断网可刷卡/读 PDF/做笔记，联网直连自部署 VPS）。
  - **自部署 Linux VPS 同步服务端**（`apps/server --mode=sync`，支持可吊销设备令牌、流式 SHA-256 断点续传、并发编辑冲突保留双方版本、回滚 Epoch 救援与一键 Docker / systemd / Caddy 部署）。
- **数据主权与可迁移性**
  - 升级前 `VACUUM INTO` 自动快照、只读防降级守卫、完整一致性备份与空目录校验恢复、一键导出可读 Markdown / JSON 与脱敏诊断报告。

---

## 下载安装

前往 [GitHub Releases](https://github.com/Lingfengalg/MemoFlow/releases) 下载对应平台产物：

| 平台 | 安装包 | 说明 |
| --- | --- | --- |
| **Windows 10/11 (x64)** | `MemoFlow_*_x64-setup.exe` | 当前用户安装（无需管理员权限），支持托盘常驻与开机自启，卸载保留学习数据 |
| **Linux (Debian / Ubuntu)** | `MemoFlow_*_amd64.deb` | XDG 规范存储（`$XDG_DATA_HOME/memoflow` 或 `~/.memoflow`）与 `~/.config/autostart` |
| **Linux (通用发行版)** | `MemoFlow_*_amd64.AppImage` | 赋予可执行权限（`chmod +x`）后直接运行 |
| **Android** | `MemoFlow_*_android.apk` | 离线本地存储 + 共享 FSRS-6 算法 + 直连自部署 VPS 同步 |
| **Linux VPS 同步服务端** | `MemoFlow_*_vps-sync-server.tar.gz` | 含单文件同步服务端与 `deploy/vps/` Docker / systemd / Caddy 模板 |
| **Antigravity MCP 插件** | `MemoFlow_*_antigravity-plugin.zip` | 在 Antigravity IDE 中无缝伴读当前 PDF/公式锚点 |

---

## 仓库架构

```text
MemoFlow/
├── packages/
│   ├── core/            # 共享确定性领域引擎（FSRS-6、Topic 调度、优先级队列、04:00 热力图、sync-v1 协议）
│   ├── db/              # 桌面端与服务端 SQLite WAL/FTS5 存储、备份恢复、迁移与同步投影
│   └── mobile-engine/   # Android 离线引擎（IndexedDB 持久化 + 全量 sync-v1 同步客户端）
├── apps/
│   ├── server/          # 本地 HTTP 引擎（--mode=local）与自部署 VPS 同步服务端（--mode=sync）
│   ├── web/             # 共享 React 19 + Tailwind v4 纸墨研习室界面（同时构建桌面与移动端包）
│   ├── desktop/         # Tauri v2 跨平台原生桌面壳（Windows NSIS & Linux .deb/.AppImage）
│   ├── android/         # Capacitor 原生 Android 工程（Gradle + WebView + 硬件返回键与文件导入）
│   └── agy-plugin/      # Antigravity 伴读 MCP 插件与 Skill
├── deploy/vps/          # VPS Docker Compose、systemd、Caddyfile 与备份脚本
└── docs/                # 发布与运维手册及各阶段验证报告
```

---

## 本地开发与构建

### 环境要求

- **Node.js `24.19+`**（内置 `node:sqlite`）
- **Rust stable**（用于桌面端 Tauri 构建）
- **Linux 桌面构建额外依赖**（Ubuntu 24.04）：
  ```bash
  sudo apt-get install -y libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev libgtk-3-dev libssl-dev patchelf
  ```
- **Android APK 构建额外依赖**：JDK 21 + Android SDK

### 常用命令

```bash
# 安装依赖
npm install

# 全量构建（core / db / mobile-engine / server / web / agy-plugin）
npm run build

# 运行全套测试（含桌面 SQLite <-> VPS <-> Android MobileEngine 三端同步 E2E 测试）
npm test

# 构建桌面端（Windows NSIS）
npm run desktop:build

# 构建 Linux 桌面端（.deb + .AppImage，需在 Linux 环境下运行）
npm run desktop:build:linux

# 同步 Android 离线前端并编译 APK（需 JDK 21 + Android SDK）
npm run android:sync
cd apps/android/android && ./gradlew assembleDebug
```

更多自部署 VPS、升级迁移、备份恢复与故障排查步骤，请参阅 [发布与运维文档](docs/RELEASE_AND_OPERATIONS.md)。

---

## License

[MIT](LICENSE)
