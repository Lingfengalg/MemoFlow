# Phase 0 验收报告：可行性与原生骨架

- **执行日期**：2026-11-30
- **目标工程**：`G:\SuperMemo`
- **验收状态口径**：严格使用 `通过` / `待验` / `失败` / `已降级` 四态，未在真实目标环境执行的项目保留 `待验`。

---

## 1. 锁定工具链与依赖版本清单

| 组件 | 锁定版本 | 锁文件 / 验证来源 |
| :--- | :--- | :--- |
| Node.js / npm | `v24.19.0` / `11.17.0` | `package.json` + 本机实测 |
| 内置 SQLite（`node:sqlite`） | `3.53.3` | 运行时 `SELECT sqlite_version()` 实测 |
| Rustup / rustc / cargo | `1.29.3` / `1.100.1` / `1.100.1` | `winget` 安装并验证 `x86_64-pc-windows-msvc` |
| Windows MSVC 工具链 | `Visual Studio 生成工具 2026` (`G:\VSproducts`) + SDK `10.0.26100.0` | `vswhere` 实测并完成 release 链接 |
| Edge WebView2 Runtime | `158.0.4370.45` | 注册表实测并拉起 `msedgewebview2.exe` |
| Git | `2.56.1.windows.1` | `winget` 安装并初始化 `main` 分支 |
| `ts-fsrs` | `6.0.1`（FSRS-6 21 权重锁定，v1 关闭 fuzz） | `package-lock.json` + `FSRSVersion = v6.0.1` |
| `pdfjs-dist` | `6.5.438`（含本地构建 `pdf.worker.min.mjs`） | `package-lock.json` + Vite 构建产物 |
| `fastify` / `zod` / `ulid` | `5.12.8` / `4.6.7` / `3.0.2` | `package-lock.json` |
| `react` / `vite` / `tailwindcss` | `19.3.1` / `8.4.0` / `4.3.5` | `package-lock.json` |
| `@tauri-apps/cli` / `tauri` (Rust) | `2.13.0` / `2.13.0` (`wry 0.58.2`, `tao 0.38.0`) | `package-lock.json` + `apps/desktop/src-tauri/Cargo.lock` |
| `@modelcontextprotocol/sdk` / `ext-apps` | `1.32.2` / `2.0.4` | `package-lock.json` |
| `typescript` / `esbuild` | `7.0.2` / `0.28.2` | `package-lock.json` |

---

## 2. 合成夹具与构建产物哈希（SHA-256）

| 文件 | 字节数 | SHA-256 |
| :--- | ---: | :--- |
| `tests/fixtures/sample-bookmarked-text.pdf` | `1502` | `7baa5acf97cfbd08ea1a38f16ab912db2dab64e1d852fe4912ab7d0f4f07671e` |
| `tests/fixtures/sample-rotated-scan-formula.pdf` | `957` | `850df071dfeff6538e9c163cc27477460b1b423afd9eda72dc9b8a5a7ac6f761` |
| `tests/fixtures/sample-pointers.c` | `692` | `809c1ea433ddaae857abafb8ddcebb9267f358bd7a390497ff702a6c6ce83c60` |
| `tests/fixtures/phase1-expected.json` | `1416` | `151c118e5400b045fae74face32f62f73044edba379378ca1da3a1e6fd58f91e` |
| `apps/desktop/src-tauri/target/release/memoflow-desktop.exe` | `3886592` | `982ece18b3225a3de8dfec7a4603eba50057d5cb86bf36a460b7fd7272a72a21` |
| `apps/desktop/src-tauri/target/release/bundle/nsis/MemoFlow_0.1.0_x64-setup.exe` | `25302961` | `b46e9f5a248d734bf120482d650e29b273c1387917744d551f3fcb0a3e108397` |

---

## 3. 逐项验收记录

| 编号 | 验收项 | 执行命令 / 输入 | 预期结果 | 实得结果 | 状态 |
| :--- | :--- | :--- | :--- | :--- | :---: |
| P0-01 | 6 包 Monorepo 编译与前端/引擎打包 | `npm run build && npm run build:server:bundle && npm run prepare:sidecar` | `core`/`db`/`server`/`web`/`agy-plugin` 零错误编译；生成单文件 `engine.mjs` 与 `pdf.worker.min.mjs` | 全部零错误通过；Vite 本地打包 `pdf.worker.min.mjs` (`1271.91 kB`)；生成 `memoflow-node-x86_64-pc-windows-msvc.exe` (`88.53 MiB`) | **通过** |
| P0-02 | `ts-fsrs@6.0.1` 空卡评分与双端同毫秒确定性重放 | `npm run test:core` | 空卡 `1..4` 评分有效；New 卡 `retrievability` 为 `null`；同毫秒双端乱序重放结果一致；缺配置或同 ID 异载荷抛错；04:00 学习日边界正确 | 6/6 用例通过（`117ms`） | **通过** |
| P0-03 | SQLite 能力探针与短词检索回退 | `npm run test:db` | `WAL` + `FULL(2)` + `FK=1`；非法外键/非法类型状态被拒；`>=3` 码点走 `fts_trigram`（含 `可逆性`/`P3372`/`c++`/`"栈"`），`<3` 走 `instr_fallback`（命中 `矩阵`/`栈`）；软删恢复同步索引；`BlobStore` 去重原子落盘 | 1/1 综合探针通过，`integrity_check=ok`，`foreign_key_check=0` | **通过** |
| P0-04 | 本机引擎安全边界与单写者互斥锁 | `npm run test:server` | `/healthz` 仅 `{ok:true}`；缺/错 Bearer 返回 `401`；伪造 `Host` 与跨源 `Origin` 返回 `403`；同目录第二实例被 Windows 内核命名管道拒绝 | 全部断言通过 | **通过** |
| P0-05 | 桌面与模拟 MCP 并发冷启动与租约退出 | `npm run test:server` | 两端同时冷启动收敛为唯一 `instanceId`，双租约计数 `2`；首个客户端退出后引擎存活（`activeLeases=1`）；最后租约释放后自动清理发现记录并退出 | 通过（`2542ms`） | **通过** |
| P0-06 | Windows x64 Release 二进制与 NSIS 安装包构建 | `npm --workspace @memoflow/desktop run tauri:build` | Rust/MSVC 链接零错误产出 `memoflow-desktop.exe` 与 `MemoFlow_0.1.0_x64-setup.exe` | 1m31s 完成构建；安装包 `24.13 MiB`（`currentUser` 非管理员模式） | **通过** |
| P0-07 | 剥离开发 PATH 的独立安装布局 Sidecar 探针 | `node scripts/verify-phase0-clean-sidecar.mjs`（`PATH=C:\Windows\System32;C:\Windows`） | 不依赖系统 Node/Rust/Git 拉起随包 `memoflow-node.exe` + `engine.mjs`，建库并拒绝未鉴权请求（`401`），冷关后成功重开，并发双进程收敛到唯一 `instanceId`，MCP stdio 握手读取引擎状态 | 4/4 探针通过（冷启建库 `200704` 字节、重开新实例、并发收敛 `01M8N5952E6VJ996X8CZKCZDEM`、MCP `tools/list` & `memoflow_get_status` 返回实时状态） | **通过** |
| P0-08 | 开发机 Tauri 原生窗口拉起与父进程强杀隔离 | 启动 `memoflow-desktop.exe`（独立临时 `MEMOFLOW_DATA_DIR`） | 可见标题为 `MemoFlow` 的原生窗口与 `msedgewebview2.exe` 子进程；`memoflow-node.exe` 启动并持有 1 份桌面租约；父进程强杀后引擎继续按租约 TTL + 空闲窗独立自清理退出 | 可见窗口 `title='MemoFlow'` + `msedgewebview2.exe` + `memoflow-node.exe` 启动成功；强杀桌面后引擎在租约到期后自动清理 `engine.discovery.json` 并退出 | **通过** |
| P0-09 | 合成夹具 `pdfjs-dist` 解析校验 | `node tests/fixtures/generate-fixtures.mjs` + `pdfjs-dist` 读取探针 | 书签 PDF 解析出 2 页与 2 条书签；旋转扫描 PDF 解析出 `rotate=90`、`CropBox=[36,36,559,756]`、`textItems=0`、`outlines=null` | 完全符合预期（注：发现需在 Phase 1A 将 `pdfjs-dist/standard_fonts/` 纳入本地静态资源以消除标准字体告警） | **通过** |
| P0-10 | 另一台无系统 Node/Rust/Git 的干净 Windows 实机安装验收 | 将 `MemoFlow_0.1.0_x64-setup.exe` 复制至独立干净 Windows（含 WebView2）安装运行并冷启重开 | 非管理员完成安装、启动建库、关闭重开 | 当前会话仅有一台开发机，已用 P0-07 剥离 PATH 模拟验证，独立实机环境尚未执行 | **待验** |
| P0-11 | Antigravity 宿主真实插件安装与 MCP App (`ui://`) 握手 | `agy plugin validate/install` 与侧栏握手 | 确认宿主实际支持的能力集 | 本关不阻塞，按计划归入 Phase 2 独立探测 | **待验** |

---

## 4. 发现项与 Phase 1A 前置注意事项

1. **Cargo 代理适配记录**：本机系统代理同时配置了 `ALL_PROXY=socks5://127.0.0.1:7897` 与 `HTTPS_PROXY=http://127.0.0.1:7897`；Cargo 的 libcurl 在 Windows 下对 `ALL_PROXY=socks5://` 报错，构建时显式使用 `CARGO_HTTP_PROXY=$env:HTTPS_PROXY` 并清空 `ALL_PROXY` 可稳定拉取 crates.io 与 NSIS 工具包。
2. **PDF.js 标准字体资源**：`pdfjs-dist@6.5.438` 解析标准 Type1 字体时提示提供 `standardFontDataUrl`；Phase 1A 将把 `pdfjs-dist/standard_fonts/` 打包进本地静态资源，保证 100% 离线无外链。
3. **干净 Windows 实机复测方式（P0-10）**：
   - 将 `apps/desktop/src-tauri/target/release/bundle/nsis/MemoFlow_0.1.0_x64-setup.exe` 复制到无 Node/Rust/Git 的 Windows 10/11 机器（或 Windows Sandbox）；
   - 非管理员双击安装后启动 **MemoFlow**，确认界面显示 `已鉴权连接` 与 `WAL / FULL`、`fts5_trigram`；
   - 关闭应用后重新打开，核对 `%LOCALAPPDATA%\MemoFlow\memoflow.db` 保留且再次连接正常。
