# MemoFlow 发布、安装、升级与运维手册（Windows x64 + Linux VPS）

本手册面向日常非管理员桌面使用与个人 Linux VPS 自托管维护，涵盖安装、离线冷启动、托盘/自启、数据备份与迁移回退、可读导出、缓存清理、Antigravity 插件发现及卸载策略。

---

## 1. Windows x64 安装与离线使用（无需管理员权限）

MemoFlow 桌面版采用单一经过验证的 **NSIS 每用户安装程序**（`installMode: "currentUser"`）：
- 安装程序：`MemoFlow_0.1.0_x64-setup.exe`
- 免安装单执行体：`memoflow-desktop.exe`（与同级 `memoflow-node.exe`、`resources/engine/` 配套使用）

### 特性与目录约定
- **零管理员权限**：安装至 `%LOCALAPPDATA%\MemoFlow`，无需 UAC 提权。
- **完全离线可用**：内置 Node 24 x64 Sidecar、SQLite 3.53+、KaTeX 字体与 PDF.js 标准字体，目标机器无需安装 Node.js、Rust、Git 或配置任何 API Key，断网即可冷启动、导入 PDF、复习与完整备份。
- **用户资料独立存放**：所有个人数据（`memoflow.db`、`blobs/`、`upgrade-backups/`、`desktop-prefs.json`）均默认保存在 `%APPDATA%\MemoFlow`（可通过环境变量 `MEMOFLOW_DATA_DIR` 指定独立目录），与程序安装目录完全分离。

### 系统托盘与开机自启
- **关闭最小化到托盘**：默认开启，点击窗口关闭按钮会隐藏至 Windows 系统托盘，保留学习专注计时与伴读连接；右键托盘图标可选择「显示主窗口」「隐藏到系统托盘」或「彻底退出 MemoFlow」（彻底退出会释放桌面租约，本机单写者引擎自动安全落盘并退出）。
- **开机自动启动**：在「待审与设置 → 备份与规则 → 系统托盘与开机自启」中开关。开启时写入当前用户注册表 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run\MemoFlow`（附带 `--minimized` 静默托盘参数），无需管理员权限。

---

## 2. 升级与不可逆 Schema 迁移回退策略

1. **先备份再迁移**：当新版 MemoFlow 打开旧 Schema 版本的磁盘资料库时，引擎在执行任何不可逆 SQL 迁移前，会自动通过 `VACUUM INTO` 创建并校验一致快照保存于：
   `%APPDATA%\MemoFlow\upgrade-backups\pre-v<旧版本>-to-v<新版本>-<时间戳>\`（附带 `upgrade-meta.json` 与 SHA-256 校验和）。
2. **禁止旧版程序试写新 Schema**：引擎在以读写模式打开磁盘数据库之前，会先以**只读模式**检查 `schema_migrations`。若发现数据库版本高于当前二进制支持的最高版本，立即报错拒绝打开且不改动原文件一字节。
3. **回退方式**：不做不受测的反向 SQL 迁移。若升级后确需回退至旧版，先停止当前程序，安装旧版二进制，再使用经过校验的升级前完整备份（或 `upgrade-backups/` 快照）恢复至全新空目录后切换使用。

---

## 3. 备份、可读导出与脱敏诊断

| 功能 | 入口 | 用途与边界 |
| :--- | :--- | :--- |
| **完整一致备份** | 设置页 → `创建一致备份` | 基于 `VACUUM INTO` 生成一致 SQLite 快照 + 逐一拷贝并校验所有引用 PDF/公式裁图的 SHA-256。缺失任何附件会明确标记 `complete: false`，绝不伪报成功。**唯一推荐的灾后恢复依据。** |
| **空目录安全恢复** | 设置页 → `校验并恢复到空目录` | 恢复前校验 `manifest.json`、DB 与全部 Blob 校验和、执行 `PRAGMA integrity_check` 与 `foreign_key_check`；严格禁止覆盖非空目录。 |
| **可读 Markdown 导出** | 设置页 → `导出可读 Markdown` | 导出标准 Markdown 目录（`README.md`、`tracks/<学科>/index.md`、逐条 YAML Frontmatter 笔记与 `memoflow-export.json`），可直接被 Obsidian / Typora 打开；不含原始 PDF、令牌或本机绝对路径，**不代替完整备份**。 |
| **脱敏诊断报告** | 设置页 → `导出脱敏诊断` | 仅包含版本号、SQLite 状态、表计数、同步游标/积压数与最近错误码；严格不含令牌、口令、教材正文/裁图、笔记答案与本机路径。 |

---

## 4. 本机附件缓存清理与 Linux VPS 同步运维

- **安全缓存清理**：在「待审与设置 → 同步与冲突」点击「清理已远端确认的本机附件缓存」。引擎仅清理在**当前 `(vaultId, vaultEpoch)`** 上已确认远端持有完整副本、无待发送出站引用且非活动锚点/打开文档的本地缓存；**未上传的唯一本地 PDF 绝不会被清理**。清理后若再次阅读该文档，点击「立即拉取原文件」即可按 SHA-256 校验重新下载。
- **Linux VPS 自部署与灾后恢复**：Docker Compose、systemd 每日定时一致备份、Caddy HTTPS 反代、按设备签发/撤销令牌与 `--mode=restore-vps` 代次递增恢复步骤，详见 [deploy/vps/README.md](../deploy/vps/README.md)。

---

## 5. Antigravity 伴读插件发现与手动安装（可选）

- 打包产物位于 `apps/agy-plugin/dist-plugin/`（含 `plugin.json`、`mcp_config.json`、`skills/memoflow-tutor/SKILL.md`、`dist/mcp-server.js` 与单文件 `dist/panel.html`）。
- 如需在 Antigravity 中启用伴读，将 `dist-plugin` 目录复制至 `%USERPROFILE%\.gemini\config\plugins\memoflow` 并重启宿主即可；桌面端设置页会自动检测安装状态。
- 未安装插件时，桌面端所有离线阅读、框选公式、FSRS 复习、备份与同步功能均完全不受影响。

---

## 6. 卸载与资料保留策略

- **默认保留全部资料**：通过 Windows“应用和功能”或程序目录中的 `uninstall.exe` 卸载 MemoFlow 时，仅移除 `%LOCALAPPDATA%\MemoFlow` 程序文件与快捷方式，**默认完整保留 `%APPDATA%\MemoFlow` 中的数据库、PDF/裁图附件与升级前备份**。
- **彻底清理（仅在确认不再需要本地数据时手动执行）**：卸载程序后，手动删除 `%APPDATA%\MemoFlow` 即可；如曾开启开机自启，请先在设置页关闭自启开关，或手动删除 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` 下的 `MemoFlow` 键值。
