# Phase 1A & 1B 验收报告：离线日课闭环、双模阅读与一致备份恢复

- **执行日期**：2026-11-30
- **目标工程**：`G:\SuperMemo`
- **新增锁定依赖**：`katex@0.16.45`（及 `@types/katex`）、`marked`、`lucide-react`、`rfd@0.15.4`、`base64@0.22`、`pdfjs-dist@6.5.438` 本地 `standard_fonts/`（16 文件离线打包）
- **状态口径**：仅用 `通过` / `待验` / `失败` / `已降级`

---

## 1. 新版桌面产物哈希（SHA-256）

| 产物 | 字节数 | SHA-256 |
| :--- | ---: | :--- |
| `apps/desktop/src-tauri/target/release/memoflow-desktop.exe` | `5416960` | `dae51bafa624fb06b62590ac3499256c1260622331fb4e2ec488353930d07fea` |
| `apps/desktop/src-tauri/target/release/bundle/nsis/MemoFlow_0.1.0_x64-setup.exe` | `26855097` | `986c54dfc22eae0b9ce0a6c98c2b53cfaf680be15c084de698aa9d510d7eaf2a` |

---

## 2. 逐项验收记录

| 编号 | 验收项 | 命令 / 输入 | 预期结果 | 实得结果 | 状态 |
| :--- | :--- | :--- | :--- | :--- | :---: |
| P1-01 | 核心三轨与第 3.4 章全部领域单测 | `npm run test:core` | 软前置解锁（双前置/不回锁/暂停优先）、11:59/12:00 短重学步倒计时与配额豁免、温和顺延白名单保护、03:59:59 vs 04:00:00 跨日与同 Topic 同日 2 次封顶、Topic 倍率均通过 | 11/11 通过（`160ms`） | **通过** |
| P1-02 | 数据库仓储、幂等回执、顺延撤销与整库含附件备份/空目录恢复 | `npm run test:db` | 完整走通导入 PDF → 建章/锚点裁图 → 双前置锁定与解锁 → 错题反溯 → 待审卡采纳 → 同 `op_id` 重试不增记录、异载荷报 `409` → 预览/中途评分跳过/应用/撤销 → `VACUUM INTO` 备份（DB + PDF + 裁图）→ 空目录恢复验外键与字节一致 → 删一附件后拒绝恢复不建目录 | 2/2 通过（`246ms`） | **通过** |
| P1-03 | 三会话 HTTP 端到端闭环（离线学习 → 重启 → 备份 → 空目录重开） | `npm run test:server` | 会话 1 流式上传 PDF、读至第 2 页、摘录+解锁+刷题+刷卡（计 10 分达标 Streak=1）并备份；会话 2 重启验证持久化并恢复至空目录；会话 3 在恢复目录独立拉起引擎验证 PDF 字节、第 2 页、热度图 10 分/Streak 1 | 3/3 通过（`3004ms`） | **通过** |
| P1-04 | 旋转+偏移 CropBox 扫描 PDF 坐标回投精度（第 5.2 章） | `node scripts/verify-phase1-coords-and-perf.mjs`（`sample-rotated-scan-formula.pdf`, `rotate=90`, `CropBox=[36,36,559,756]`） | 在 `100%/200%` 缩放与 `0°/90°` 旋转下 `pdf-user` 往返误差 `<= 2 CSS px` | 实测最大误差 `0.000000 CSS px` | **通过** |
| P1-05 | 中文与非 BMP 符号源码 UTF-16 偏移锚点还原 | `node scripts/verify-phase1-coords-and-perf.mjs`（`sample-pointers.c` 含 `𝕏`） | 规范化 LF 后 UTF-16 半开区间精确切出目标片段 | `start=78, end=90, slice="𝕏 矩阵运算与指针退化"` 完全一致 | **通过** |
| P1-06 | 1 万节点 + 10 万活动事件本机队列延迟基准（第 9 章） | `node scripts/verify-phase1-coords-and-perf.mjs`（热缓存 100 次 `getTodayQueue`） | 目标 `p95 <= 250 ms` | 实测 `p50 = 37.12 ms`、`p95 = 41.43 ms`、`max = 48.28 ms`；10 万事件热图聚合 `215.94 ms` | **通过** |
| P1-07 | 新版 Tauri v2 Release 构建与脱机无 PATH Sidecar 回归 | `tauri:build` + `node scripts/verify-phase0-clean-sidecar.mjs` | 零警告链接出 `memoflow-desktop.exe` 与 `25.61 MiB` NSIS 安装包；剥离 PATH 冷启建库/重开/并发收敛通过 | 全部通过（`7191ms`） | **通过** |
| P1-08 | 第 8.3 章三条界面人工交互走查（纯离线建科导扫描 PDF 框选 / 错题反溯防重复按键 / 服务不可用降级） | 打开 `memoflow-desktop.exe` 人工交互走查 | 键盘快捷键、中文输入法防误触、无书签/扫描页框选高亮、原生文件/目录弹窗全流程体验正常 | 前端构建与后端逻辑已验，桌面端真人点击/键盘交互留待你实操体验 | **待验** |
