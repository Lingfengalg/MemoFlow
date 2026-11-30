# MemoFlow Linux VPS 自托管同步运维手册

本目录提供 MemoFlow Phase 3 私人单库自部署同步服务端（`--mode=sync`）的 Docker Compose 与 systemd 部署方案。服务端仅对外暴露同步元数据（`/api/sync/{handshake,push,pull}`）与内容寻址附件接口（`HEAD/PUT/GET /api/blobs/:sha256`）及健康探针（`/healthz`），**不暴露**本机管理、活动锚点、本地文件导入或在线签发令牌接口。

## 1. 部署方式（二选一）

### 方式 A：Docker Compose（推荐）
```bash
cd deploy/vps
docker compose up -d --build
curl -fsS http://127.0.0.1:8787/healthz
```
端口仅绑定在宿主 `127.0.0.1:8787`，请配合 [Caddyfile.example](Caddyfile.example) 或 Nginx 终止 HTTPS TLS。

### 方式 B：systemd 原生部署
1. 创建专用低权限账户与目录：
   ```bash
   sudo useradd --system --home /var/lib/memoflow --shell /usr/sbin/nologin memoflow
   sudo install -d -o memoflow -g memoflow -m 0700 /var/lib/memoflow /var/backups/memoflow
   ```
2. 将构建产物 `apps/server/dist-bundle/` 复制至 `/opt/memoflow-sync/`。
3. 安装服务与每日定时备份计时器：
   ```bash
   sudo cp deploy/vps/memoflow-sync.service /etc/systemd/system/
   sudo cp deploy/vps/memoflow-backup.service deploy/vps/memoflow-backup.timer /etc/systemd/system/
   sudo systemctl daemon-reload
   sudo systemctl enable --now memoflow-sync.service memoflow-backup.timer
   ```

## 2. 按设备签发与撤销令牌（仅宿主本地执行）
VPS 仅在 SQLite `sync_tokens` 表中保存令牌的 SHA-256 摘要，不存明文：

```bash
# Docker 模式签发设备令牌（明文仅打印一次，请妥善填入桌面端设置页）
docker compose exec memoflow-sync node /app/engine.mjs \
  --mode=token-issue --data-dir=/data --device-id=laptop-win --label="主力 Windows 笔记本"

# 查看已签发令牌列表（不含明文与哈希）
docker compose exec memoflow-sync node /app/engine.mjs --mode=token-list --data-dir=/data

# 立即撤销指定令牌
docker compose exec memoflow-sync node /app/engine.mjs \
  --mode=token-revoke --data-dir=/data --token-id=tok_XXXX
```

## 3. 每日一致备份与空目录安全恢复（代次递增）
**备份不能在运行时直接 `cp memoflow.db`**。使用内置 `--mode=backup`，基于 `VACUUM INTO` 生成一致快照并逐一校验全部引用 PDF/裁图的 SHA-256（若缺失任何附件将标注 `complete: false` 并返回非零退出码）：

```bash
# 手动触发一次一致备份
node /opt/memoflow-sync/engine.mjs --mode=backup \
  --data-dir=/var/lib/memoflow --dest=/var/backups/memoflow/manual-$(date +%Y%m%d)
```

建议将 `/var/backups/memoflow` 通过 `restic` / `borg` 加密推送至异机对象存储（备份密钥不得存放在同一目录）。

### 灾后回退 / 恢复演练
1. 先停止 `memoflow-sync` 写入进程；
2. 使用 `--mode=restore-vps` 恢复到**全新空目录**（自动校验 `manifest.json`、DB SHA-256、`PRAGMA integrity_check`、`foreign_key_check` 与全部 Blob 校验和，并自动将 `vault_epoch` 递增 +1）：
   ```bash
   node /opt/memoflow-sync/engine.mjs --mode=restore-vps \
     --backup-dir=/var/backups/memoflow/20261130T203000Z \
     --target-data-dir=/var/lib/memoflow-restored
   ```
3. 切换目录并重启 `memoflow-sync`。旧客户端重连后会自动收到 `EPOCH_MISMATCH` 提示，在“待审与设置 → 同步与冲突”点击**先备份本机并执行代次安全恢复**即可救回回退点之后已提交的复习历史，绝不静默覆盖。
