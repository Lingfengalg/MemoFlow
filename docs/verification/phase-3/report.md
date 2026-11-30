# MemoFlow Phase 3（双端增量同步、冲突收敛与 Linux VPS 自托管）验收报告

- **执行日期**：2026-11-30
- **运行环境**：Windows x64 (`Node.js v24.19.0`, `SQLite 3.53.3`, `rustc 1.100.1`, `ts-fsrs@6.0.1`)
- **协议与数据版本**：`protocolVersion = 1.0.0`, `syncProtocolVersion = sync-v1`, `schemaVersion = 3`（新增迁移 [003_sync.sql](../../../packages/db/src/migrations/003_sync.sql)）

---

## 一、核心交付清单

| 模块 | 关键产物 | 职责 |
| :--- | :--- | :--- |
| 协议与重放 (`@memoflow/core`) | [protocol.ts](../../../packages/core/src/sync/protocol.ts), [topic.ts](../../../packages/core/src/scheduler/topic.ts) | `sync-v1` 信封/变异类型、字段白名单校验（严格过滤 `rid`、FSRS 投影与本机路径）、确定性 Topic 复习重放 |
| 迁移与双端引擎 (`@memoflow/db`) | [003_sync.sql](../../../packages/db/src/migrations/003_sync.sql), [sync-capture.ts](../../../packages/db/src/sync-capture.ts), [sync-engine.ts](../../../packages/db/src/sync-engine.ts), [backup.ts](../../../packages/db/src/backup.ts) | `sync_outbox` / `change_log` / `entity_heads` / `conflict_backups` / `sync_tokens`；全写操作同事务入队；可重入写屏障基线入队；CAS 冲突检测与防墓碑复活；VPS 恢复自动递增 `vault_epoch` |
| VPS 同步服务端与本机同步器 (`@memoflow/server`) | [sync-server.ts](../../../apps/server/src/sync-server.ts), [sync-client.ts](../../../apps/server/src/sync-client.ts), [cli.ts](../../../apps/server/src/cli.ts), [api-routes.ts](../../../apps/server/src/routes/api-routes.ts) | 仅开放 `/healthz`、`/api/sync/{handshake,push,pull}`、`HEAD/PUT/GET /api/blobs/:sha256`（流式哈希校验 + `Range 206/416` + 限流 + 磁盘水位）；每设备 SHA-256 可撤销令牌；单队列本机同步 worker、代次变更先备份后救回、安全缓存清理 |
| 桌面端 IPC 与界面 (`@memoflow/desktop`, `@memoflow/web`) | [main.rs](../../../apps/desktop/src-tauri/src/main.rs), [DraftsAndSettingsPage.tsx](../../../apps/web/src/pages/DraftsAndSettingsPage.tsx), [PdfDualReader.tsx](../../../apps/web/src/components/PdfDualReader.tsx) | 放行本机 `/api/sync/`、`/api/blobs/`、`/api/cache/` 受限 IPC；设置页分列游标/附件/冲突与双侧原文裁决；阅读器在附件未达时明确提示并支持一键校验拉取 |
| Linux VPS 自部署方案 | [deploy/vps/](../../../deploy/vps/README.md) | 非 root Docker Compose、systemd 服务与每日定时一致备份 Timer、Caddy HTTPS 反代模板与灾后恢复运维手册 |

---

## 二、计划书第 6.4 节与第 10.2 节强制反例实测证据

所有双端与回退演练均通过真实 Fastify HTTP VPS 实例 + 两套独立 SQLite 数据库与 BlobStore 执行（测试入口：[phase3-sync.test.ts](../../../apps/server/src/tests/phase3-sync.test.ts)、[verify-phase3-vps-cli.mjs](../../../scripts/verify-phase3-vps-cli.mjs)）。

| 编号 | 验收场景（对应计划书条款） | 实测结果 | 状态 |
| :--- | :--- | :--- | :--- |
| 3.1 | **VPS 路由边界、每设备可撤销令牌、429 限流与 413 体积上限**（第 6.1 节） | `/healthz` 仅返回 `{ok:true}`；`/api/tracks`、`/api/anchors/active`、`/api/documents/upload`、`/api/backup/create` 在 VPS 均返回 `404`；超限 Blob 返回 `413`；令牌撤销后立即 `401` 且客户端标 `authInvalid=true` 停止重试；突发请求触发 `429` + `Retry-After`（耗时 `573 ms`） | **通过** |
| 3.2 | **反例 1：Push ACK 不跳过他人数据 + 丢回执重试幂等 + 分页间并发写入**（第 10.2.1 节、第 6.4 节） | A/B 均拉至 `#10` 后离线，B 推 `#11`，A 推 `#12` 收 ACK 后 A 的 `pullCursor` 仍为 `10`；随后 Pull 一次收到 `#11` 与 `#12` 并推进至 `12`。模拟提交成功但丢 HTTP ACK 后重推同一评分信封，服务端返回 `replayed: true` 且 `review_logs`/`activity_events` 均为 `1` 条。分页 `limit=2` 期间 B 并发插入 2 条新命令，首轮按固定 `until_seq` 结束不漂移，次轮恰好拉取一次（耗时 `611 ms`） | **通过** |
| 3.3 | **反例 2：同毫秒双端评分 + 并发正文冲突（A 先/B 先双序、不同页大小）+ 裁决收敛**（第 10.2.2 节） | A/B 在完全相同毫秒 `1764500123456` 分别评 `Good`/`Again` 且同时改写标题正文；分别按 A 先（`limit=1`）与 B 先（`limit=2`）执行。两端均保留 2 条真实评分，收敛至完全一致的 `fsrs_json`、`due_at`、`reps=2`、`lapses` 与当日热力总分；冲突端 `conflict_backups` 完整保留双侧原文；分别执行 `keep_mine` 与 `keep_remote` 裁决后再次同步零二次冲突且双端一致（耗时 `943 ms`） | **通过** |
| 3.4 | **删/改防复活、已删节点历史评分保留、连续离线编辑与冲突级联阻断**（第 6.2.4 节、第 6.4 节） | A 删除节点后 B 离线编辑被拒（`ENTITY_DELETED`），墓碑未复活；B 的历史评分仍归档但节点绝不重入队列；显式恢复后节点正常恢复。3 次连续离线链式编辑无冲突时全部顺次提交成功；当首条冲突时后续依赖命令自动标记 `blocked_conflict`（`blocked_by_op_id` 精确指向首条）且不部分提交（耗时 `533 ms`） | **通过** |
| 3.5 | **反例 3：既有库基线入队、元数据先于附件、哈希校验、Range 206 续传、安全缓存清理与 VPS 快照回退救回**（第 4.2、6.3、6.4、10.2.3 节） | A 离线已有库通过原子写屏障入队；B 在附件上传前看到元数据且 `local_present=0`；错误字节上传被拒 `422`；未上传的唯一本地 PDF 执行 `prune-blobs` 拒绝删除（`prunedCount=0`）；A 上传后 B 从半截 `.dl.part` 通过 `Range 206` 续传并整文件 SHA-256 校验通过；已确认附件可安全清理并按需重新拉取。构造缺失单个 Blob 的损坏备份时 `restore-vps` 拒绝恢复。VPS 回退至旧快照（`epoch 1 -> 2`）后，客户端检测 `EPOCH_MISMATCH` 暂停同步，执行 `recoverFromEpochChange` 先生成本机一致备份，再成功救回快照后已 ACK 的新闪卡与新评分并同步至恢复库（耗时 `609 ms`） | **通过** |
| 3.6 | **单文件打包 VPS CLI 全链路探针**（[verify-phase3-vps-cli.mjs](../../../scripts/verify-phase3-vps-cli.mjs)） | 直接执行 `apps/server/dist-bundle/engine.mjs` 的 `--mode=token-issue` / `token-list` / `sync` / `backup` / `restore-vps` / `token-revoke`，`epoch 1 -> 2` 恢复耗时 `16 ms`，`integrity_check=ok`，`foreignKeyViolations=0` | **通过** |
| 3.7 | **全仓回归与 Tauri v2 桌面端打包复验** | `@memoflow/core` 11/11、`@memoflow/db` 2/2、`@memoflow/server` 8/8、Phase 0 干净 `PATH` Sidecar 4 项探针（`protocolVersion=1.0.0`, `schemaVersion=3`）、Phase 2 MCP 协议与图片锚点探针全部通过；重新生成 `MemoFlow_0.1.0_x64-setup.exe`（25.64 MiB） | **通过** |
| 3.8 | **真实公网 Linux VPS（HTTPS TLS + systemd 每日定时备份）实机演练** | 本地已完整交付 Dockerfile / docker-compose / systemd / Caddy 配置，但当前开发环境未连接用户自有公网 Linux VPS | **待验** |

---

## 三、复测命令

```powershell
npm run build
npm run build:server:bundle
npm run prepare:sidecar
npm test
node scripts/verify-phase0-clean-sidecar.mjs
node scripts/verify-phase2-mcp.mjs
node scripts/verify-phase3-vps-cli.mjs
```
