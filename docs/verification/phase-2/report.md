# Phase 2 验收报告：Antigravity 伴读插件协议与安全边界

- **执行日期**：2026-11-30
- **插件成品目录**：`G:\SuperMemo\apps\agy-plugin\dist-plugin\`（通过 `npm run pack:plugin` 生成，不直接覆盖宿主私有目录）
- **状态口径**：仅用 `通过` / `待验` / `失败` / `已降级`

---

## 1. 插件产物哈希（SHA-256）

| 文件 | 字节数 | SHA-256 |
| :--- | ---: | :--- |
| `apps/agy-plugin/dist-plugin/dist/mcp-server.js` | `1380676` | `86a7b68bd3270d59569665c6813db6903300a74e1633f23a001a3abfe06206ef` |
| `apps/agy-plugin/dist-plugin/dist/panel.html` | `241138` | `41117ab7ed1cea257919cc400ae188b91d6083933dd4eb19c060cdab3f33afc4` |

---

## 2. 逐项验收记录

| 编号 | 验收项 | 命令 / 输入 | 预期结果 | 实得结果 | 状态 |
| :--- | :--- | :--- | :--- | :--- | :---: |
| P2-01 | 独立插件与单文件 MCP App (`panel.html`) 构建 | `npm run pack:plugin` | `esbuild` 产出独立 `mcp-server.js`；`vite-plugin-singlefile` 产出零外链 `panel.html` (`< 1 MiB`)；无报错无警告 | 84ms 零警告产出；`panel.html` `241.13 kB`（未内嵌任何令牌） | **通过** |
| P2-02 | MCP 文本 + PNG 图像块伴读探针（不泄露本机绝对路径） | `node scripts/verify-phase2-mcp.mjs`（`memoflow_get_active_anchor`） | 返回文档名、物理页码、选文、用户问题与 `type:'image', mimeType:'image/png'` 块；不含本机绝对路径或 Bearer 令牌 | 实测 PNG base64 字节逐位一致；不含路径与令牌 | **通过** |
| P2-03 | 候选卡限量 1–3 张与幂等重试（绝不直入活跃队列） | `node scripts/verify-phase2-mcp.mjs`（`memoflow_propose_cards` 同 `opId` 连调两次） | 仅写入 `status='draft'`；重试 `replayed=true` 不增卡；队列长度保持 `0` 直至人工采纳 1 张后变为 `1`；模型工具枚举中无直接批准/评分工具 | 全部断言通过 | **通过** |
| P2-04 | MCP App 资源契约与空参数入口调用 | `node scripts/verify-phase2-mcp.mjs`（`resources/read ui://memoflow/panel.html` + `memoflow_open_panel({})`） | MIME 严格为 `text/html;profile=mcp-app`，空参数返回实时 `structuredContent` | 通过 | **通过** |
| P2-05 | 真实 Antigravity App (`2.36.0`) / IDE (`2.1.1`) 宿主安装、模型真实视觉识别唯一符号与侧栏渲染实测 | 在 Antigravity 安装 `apps/agy-plugin/dist-plugin` 后实测对话与侧栏 | 核验当前宿主实际是否把 MCP `image` 块送入模型视觉以及 `aux_pane/global` 入口渲染效果 | 按第 7.2 章原则未擅自写入 `~/.gemini/config/plugins/`，待确认安装后执行宿主实机探针 | **待验** |
