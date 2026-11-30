import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

interface EngineStatusResponse {
  instanceId: string;
  protocolVersion: string;
  schemaVersion: number;
  engineVersion: string;
  searchBackend: string;
  sqliteVersion: string;
  activeLeases: number;
  mode: string;
}

interface ProbeSummary {
  sqliteVersion: string;
  journalMode: string;
  synchronous: number;
  foreignKeys: number;
  trigramSupported: boolean;
  searchBackend: string;
  integrityCheck: string;
  foreignKeyViolations: number;
}

function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

export function App() {
  const [status, setStatus] = useState<EngineStatusResponse | null>(null);
  const [probe, setProbe] = useState<ProbeSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const inTauri = isTauriRuntime();

  async function refresh() {
    setLoading(true);
    setError(null);
    try {
      if (!inTauri) {
        setError('当前在普通浏览器模式运行；受限 IPC 仅通过 Tauri 原生桌面壳提供。');
        return;
      }
      const [st, pr] = await Promise.all([
        invoke<EngineStatusResponse>('engine_status'),
        invoke<ProbeSummary>('engine_probe'),
      ]);
      setStatus(st);
      setProbe(pr);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void refresh();
  }, []);

  return (
    <main className="min-h-screen bg-slate-950 text-slate-100 p-6 font-sans">
      <div className="max-w-3xl mx-auto space-y-6">
        <header className="flex items-center justify-between border-b border-slate-800 pb-4">
          <div>
            <h1 className="text-2xl font-semibold tracking-tight text-emerald-400">
              MemoFlow
            </h1>
            <p className="text-xs text-slate-400 mt-1">
              Phase 0 Native Desktop Skeleton · Tauri v2 + Node 24 SQLite + Locked PDF.js
            </p>
          </div>
          <button
            type="button"
            onClick={() => void refresh()}
            className="px-3 py-1.5 rounded-md bg-emerald-600 hover:bg-emerald-500 text-sm font-medium text-white cursor-pointer"
          >
            重新探针
          </button>
        </header>

        <section className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="rounded-lg border border-slate-800 bg-slate-900/70 p-4 space-y-2">
            <h2 className="text-sm font-medium text-slate-300">运行时与 PDF.js 锁定校验</h2>
            <dl className="text-xs space-y-1.5 text-slate-400">
              <div className="flex justify-between">
                <dt>宿主容器</dt>
                <dd className="text-slate-100 font-mono">
                  {inTauri ? 'Tauri v2 Native WebView' : 'Browser Preview'}
                </dd>
              </div>
              <div className="flex justify-between">
                <dt>pdfjs-dist 版本</dt>
                <dd className="text-emerald-400 font-mono">{pdfjsLib.version}</dd>
              </div>
              <div className="flex justify-between">
                <dt>本地 Worker 路径</dt>
                <dd className="text-slate-200 font-mono truncate max-w-[180px]" title={pdfWorkerUrl}>
                  {pdfWorkerUrl ? 'Bundled Local Worker' : 'Missing'}
                </dd>
              </div>
            </dl>
          </div>

          <div className="rounded-lg border border-slate-800 bg-slate-900/70 p-4 space-y-2">
            <h2 className="text-sm font-medium text-slate-300">本机单写者引擎连接</h2>
            {loading ? (
              <p className="text-xs text-slate-400">正在通过受限 Rust IPC 校验引擎身份...</p>
            ) : error ? (
              <p className="text-xs text-amber-400 break-all">{error}</p>
            ) : status ? (
              <dl className="text-xs space-y-1.5 text-slate-400">
                <div className="flex justify-between">
                  <dt>引擎状态</dt>
                  <dd className="text-emerald-400 font-medium">已鉴权连接</dd>
                </div>
                <div className="flex justify-between">
                  <dt>Instance ID</dt>
                  <dd className="text-slate-100 font-mono">{status.instanceId}</dd>
                </div>
                <div className="flex justify-between">
                  <dt>协议 / Schema</dt>
                  <dd className="text-slate-100 font-mono">
                    {status.protocolVersion} / v{status.schemaVersion}
                  </dd>
                </div>
                <div className="flex justify-between">
                  <dt>活跃租约数</dt>
                  <dd className="text-slate-100 font-mono">{status.activeLeases}</dd>
                </div>
              </dl>
            ) : null}
          </div>
        </section>

        {probe && (
          <section className="rounded-lg border border-slate-800 bg-slate-900/70 p-4 space-y-2">
            <h2 className="text-sm font-medium text-slate-300">SQLite 能力探针（本机引擎实测）</h2>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
              <div className="p-2.5 rounded bg-slate-950 border border-slate-800">
                <div className="text-slate-500">SQLite</div>
                <div className="font-mono text-slate-100 mt-0.5">{probe.sqliteVersion}</div>
              </div>
              <div className="p-2.5 rounded bg-slate-950 border border-slate-800">
                <div className="text-slate-500">Journal / Sync</div>
                <div className="font-mono text-emerald-400 mt-0.5">
                  {probe.journalMode.toUpperCase()} / {probe.synchronous === 2 ? 'FULL' : probe.synchronous}
                </div>
              </div>
              <div className="p-2.5 rounded bg-slate-950 border border-slate-800">
                <div className="text-slate-500">搜索后端</div>
                <div className="font-mono text-emerald-400 mt-0.5">{probe.searchBackend}</div>
              </div>
              <div className="p-2.5 rounded bg-slate-950 border border-slate-800">
                <div className="text-slate-500">完整性 / 外键</div>
                <div className="font-mono text-emerald-400 mt-0.5">
                  {probe.integrityCheck} / {probe.foreignKeyViolations} err
                </div>
              </div>
            </div>
          </section>
        )}
      </div>
    </main>
  );
}
