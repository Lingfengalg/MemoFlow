import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { MEMOFLOW_ENGINE_VERSION } from '@memoflow/core';

interface DiscoveryInfo {
  instanceId: string;
  protocolVersion: string;
  port: number;
}

interface TokenInfo {
  instanceId: string;
  token: string;
}

function resolveDataDir(): string {
  if (process.env.MEMOFLOW_DATA_DIR?.trim()) {
    return resolve(process.env.MEMOFLOW_DATA_DIR.trim());
  }
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local');
    return resolve(localAppData, 'MemoFlow');
  }
  return resolve(homedir(), '.memoflow');
}

async function queryEngineStatus(): Promise<{ available: boolean; status?: unknown; error?: string }> {
  const dataDir = resolveDataDir();
  const discPath = join(dataDir, 'engine.discovery.json');
  const tokPath = join(dataDir, 'engine.token');
  if (!existsSync(discPath) || !existsSync(tokPath)) {
    return { available: false, error: 'MemoFlow local engine is not running.' };
  }
  try {
    const disc = JSON.parse(readFileSync(discPath, 'utf8')) as DiscoveryInfo;
    const tok = JSON.parse(readFileSync(tokPath, 'utf8')) as TokenInfo;
    if (disc.instanceId !== tok.instanceId) {
      return { available: false, error: 'Engine discovery/token instance mismatch.' };
    }
    const res = await fetch(`http://127.0.0.1:${disc.port}/api/status`, {
      headers: { Authorization: `Bearer ${tok.token}` },
      signal: AbortSignal.timeout(2000),
    });
    if (!res.ok) {
      return { available: false, error: `Engine rejected status request (${res.status}).` };
    }
    return { available: true, status: await res.json() };
  } catch (err) {
    return { available: false, error: err instanceof Error ? err.message : String(err) };
  }
}

const server = new McpServer({
  name: 'memoflow',
  version: MEMOFLOW_ENGINE_VERSION,
});

// Phase 0 read-only adapter probe: talks ONLY to the local engine HTTP API, never SQLite directly.
server.registerTool(
  'memoflow_get_status',
  {
    title: 'Get MemoFlow local engine status',
    description: 'Read-only Phase 0 probe verifying authenticated loopback connectivity to MemoFlow local engine.',
  },
  async () => {
    const result = await queryEngineStatus();
    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    };
  },
);

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

void main();
