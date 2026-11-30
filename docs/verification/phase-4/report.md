# MemoFlow Phase 4（发布收口、非管理员安装升级与维护策略）验收报告

- **执行日期**：2026-11-30
- **运行环境**：Windows x64 (`Node.js v24.19.0`, `SQLite 3.53.3`, `rustc 1.100.1`, `Tauri v2.13.0`, `tray-icon v0.27.0`)
- **发布基线**：`engineVersion = 0.1.0`, `protocolVersion = 1.0.0`, `syncProtocolVersion = sync-v1`, `schemaVersion = 3`

---

## 一、核心发布产物

| 产物 | 路径 | 实测大小 / 说明 |
| :--- | :--- | :--- |
| Windows x64 非管理员安装包 | [MemoFlow_0.1.0_x64-setup.exe](../../../apps/desktop/src-tauri/target/release/bundle/nsis/MemoFlow_0.1.0_x64-setup.exe) | NSIS `installMode: "currentUser"`，无需管理员 UAC；含系统托盘、每用户开机自启、受限 IPC 与 Node 24 Sidecar |
| Windows 免安装主程序 | [memoflow-desktop.exe](../../../apps/desktop/src-tauri/target/release/memoflow-desktop.exe) | 配套同级 `memoflow-node.exe` 与 `engine/` 目录 |
| Antigravity 伴读插件产物包 | [apps/agy-plugin/dist-plugin/](../../../apps/agy-plugin/dist-plugin/plugin.json) | 含 `plugin.json`、`mcp_config.json`、`skills/memoflow-tutor/SKILL.md`、`dist/mcp-server.js` 与 `dist/panel.html`（241 KB） |
| 独立单文件 VPS 同步服务端 | [apps/server/dist-bundle/engine.mjs](../../../apps/server/dist-bundle/engine.mjs) | 配套 [deploy/vps/](../../../deploy/vps/README.md) Docker Compose / systemd / Caddy 部署套件 |
| 发布、升级与卸载运维手册 | [docs/RELEASE_AND_OPERATIONS.md](../../RELEASE_AND_OPERATIONS.md) | 覆盖非管理员安装、离线冷启动、升级前备份回退、Markdown 导出、缓存清理、插件发现与卸载资料保留 |

---

## 二、Phase 4 放行门槛实测证据

执行入口：[verify-phase4-release.mjs](../../../scripts/verify-phase4-release.mjs)、[phase4-upgrade-export.test.ts](../../../packages/db/src/tests/phase4-upgrade-export.test.ts)。

| 编号 | 验收项（对应计划书第 10.1 节 Phase 4） | 实测结果 | 状态 |
| :--- | :--- | :--- | :--- |
| 4.1 | **非管理员 NSIS 安装程序静默安装** | 以当前用户权限执行 `MemoFlow_0.1.0_x64-setup.exe /S /D=<隔离目录>`（无 UAC 提权），退出码 `0`；核验安装目录含 `memoflow-desktop.exe`、`memoflow-node.exe`、`engine/engine.mjs`、`engine/migrations/003_sync.sql` 与 `uninstall.exe` | **通过** |
| 4.2 | **已安装二进制离线冷启动 + 旧版 v2 资料库自动升级与升级前备份** | 构造真实 Schema v2 旧库后，剥离 `PATH`（仅保留 `C:\Windows\System32;C:\Windows`，无 Node/Rust/Git）运行已安装的 `memoflow-desktop.exe --phase0-probe`。实测 `protocolVersion=1.0.0`、`schemaVersion=3`、`integrityCheck=ok`、`foreignKeyViolations=0`、`unauthorizedStatus=401`；同时自动生成经校验的 `upgrade-backups/pre-v2-to-v3-*/upgrade-meta.json`（`verifiedIntegrityOk=true`），旧节点完好保留 | **通过** |
| 4.3 | **旧程序拒绝写入高版本 Schema（只读预检零字节改动）** | 构造 `schema_migrations(version=99)` 测试库，调用 `openMemoFlowDatabase` 抛出 `FutureSchemaVersionError(99, 3)`，前后文件 SHA-256 逐字节完全一致 | **通过** |
| 4.4 | **完整一致备份与空目录安全恢复** | 通过本机引擎 `/api/backup/create` 生成一致快照（`complete=true`）并经 `/api/backup/restore` 恢复至空目录，`integrityCheck=ok`、`foreignKeyViolations=0` | **通过** |
| 4.5 | **可读 Markdown + JSON 导出与脱敏诊断报告** | `/api/export/markdown` 生成 `README.md`、`memoflow-export.json` 与 `tracks/c-pointers/index.md`，核验不含令牌与本机绝对路径；`/api/diagnostics` 返回版本、计数与健康摘要，核验不含令牌、标题、正文、答案与宿主路径 | **通过** |
| 4.6 | **系统托盘、每用户开机自启与插件发现** | Rust 编译集成 Tauri v2 原生系统托盘（显示/隐藏/彻底退出、关闭最小化到托盘）与无管理员权限 `HKCU\...\Run\MemoFlow` 开关；`dist-plugin` 目录结构与 `mcp_config.json` 入口核验完整 | **通过** |
| 4.7 | **卸载默认保留全部用户资料** | 执行 `<安装目录>\uninstall.exe /S` 后，`memoflow-desktop.exe` 被完整卸载移除，而 `UserData\memoflow.db`、`upgrade-backups/` 与其中用户卡片记录 100% 原样保留 | **通过** |
| 4.8 | **全仓回归验证（Phase 0 / 1A / 1B / 2 / 3 / 4）** | `@memoflow/core` 11/11、`@memoflow/db` 3/3、`@memoflow/server` 8/8；`verify-phase0-clean-sidecar.mjs`、`verify-phase2-mcp.mjs`、`verify-phase3-vps-cli.mjs`、`verify-phase4-release.mjs` 全部退出码 `0` | **通过** |

---

## 三、复测命令

```powershell
npm run build
npm run build:server:bundle
npm run prepare:sidecar
npm run pack:plugin
npm --workspace @memoflow/desktop run tauri:build
npm test
node scripts/verify-phase0-clean-sidecar.mjs
node scripts/verify-phase2-mcp.mjs
node scripts/verify-phase3-vps-cli.mjs
node scripts/verify-phase4-release.mjs
```
