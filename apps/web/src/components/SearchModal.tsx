import { useEffect, useRef, useState } from 'react';
import { Search, X } from 'lucide-react';
import { memoApi } from '../lib/api';
import type { SearchHit } from '../lib/types';

interface SearchModalProps {
  open: boolean;
  onClose: () => void;
  onSelectNode: (hit: SearchHit) => void;
}

export function SearchModal({ open, onClose, onSelectNode }: SearchModalProps) {
  const [query, setQuery] = useState('');
  const [backend, setBackend] = useState<'empty' | 'fts_trigram' | 'instr_fallback'>('empty');
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [loading, setLoading] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (open) {
      setTimeout(() => inputRef.current?.focus(), 20);
    } else {
      setQuery('');
      setHits([]);
      setBackend('empty');
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    if (!query.trim()) {
      setHits([]);
      setBackend('empty');
      return;
    }
    const timer = window.setTimeout(() => {
      setLoading(true);
      void memoApi
        .searchNodes(query)
        .then((res) => {
          setBackend(res.backend);
          setHits(res.hits);
        })
        .catch(() => {})
        .finally(() => setLoading(false));
    }, 120);
    return () => window.clearTimeout(timer);
  }, [query, open]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 bg-black/70 backdrop-blur-xs flex items-start justify-center pt-20 p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-xl rounded-xl border border-slate-700 bg-slate-900 shadow-2xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2.5 px-4 py-3 border-b border-slate-800">
          <Search className="w-4 h-4 text-slate-400" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索概念、题号（如 P3372）、矩阵、栈、C++..."
            className="flex-1 bg-transparent text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none"
          />
          {backend !== 'empty' && (
            <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-slate-800 text-slate-400">
              {backend === 'fts_trigram' ? 'FTS5 trigram' : '短词回退'}
            </span>
          )}
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded hover:bg-slate-800 text-slate-400 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="max-h-96 overflow-y-auto divide-y divide-slate-800/70">
          {loading ? (
            <div className="p-6 text-center text-xs text-slate-400">检索中...</div>
          ) : !query.trim() ? (
            <div className="p-6 text-center text-xs text-slate-500">
              支持 1–2 字中文短词（如“栈”“矩阵”）与 3 字符以上 FTS5 trigram 极速检索 · 按 Esc 关闭
            </div>
          ) : hits.length === 0 ? (
            <div className="p-6 text-center text-xs text-slate-400">未找到匹配节点</div>
          ) : (
            hits.map((h) => (
              <button
                key={h.id}
                type="button"
                onClick={() => {
                  onSelectNode(h);
                  onClose();
                }}
                className="w-full text-left px-4 py-3 hover:bg-slate-800/70 flex items-center justify-between gap-3 cursor-pointer"
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="text-[10px] uppercase font-mono px-1.5 py-0.5 rounded bg-slate-800 text-emerald-400">
                      {h.type}
                    </span>
                    {h.source_code_ref && (
                      <span className="text-[11px] font-mono text-amber-300">{h.source_code_ref}</span>
                    )}
                    <span className="text-sm text-slate-100 truncate">{h.title}</span>
                  </div>
                </div>
                <span className="text-[11px] font-mono text-slate-400 shrink-0">
                  P{h.priority} · {h.status}
                </span>
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
