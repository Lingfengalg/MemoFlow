import { useEffect, useRef, useState } from 'react';
import { Search, X } from 'lucide-react';
import { memoApi } from '../lib/api';
import type { SearchHit } from '../lib/types';

interface SearchModalProps {
  open: boolean;
  onClose: () => void;
  onSelectNode: (hit: SearchHit) => void;
}

const TYPE_LABEL: Record<string, string> = {
  topic: '概念切片',
  exercise: '实践习题',
  item: '原子闪卡',
};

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
      className="fixed inset-0 z-50 bg-black/40 backdrop-blur-[2px] flex items-start justify-center pt-20 p-4"
      onClick={onClose}
    >
      <div
        className="mf-reveal w-full max-w-xl rounded-xl border border-[var(--line-strong)] bg-[var(--bg-surface)] shadow-2xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-3 px-4 py-3.5 border-b border-[var(--line-hairline)]">
          <Search className="w-4 h-4 text-[var(--ink-tertiary)] shrink-0" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索概念、题号（如 P3372）、矩阵、栈、C++..."
            className="flex-1 bg-transparent type-body text-[var(--ink-primary)] placeholder:text-[var(--ink-tertiary)] focus:outline-none"
          />
          {backend !== 'empty' && (
            <span className="type-sm text-[var(--ink-tertiary)] shrink-0">
              {backend === 'fts_trigram' ? 'Trigram 索引' : '短词扫描'}
            </span>
          )}
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭搜索"
            className="mf-btn p-1 rounded-md hover:bg-[var(--bg-subtle)] text-[var(--ink-secondary)] cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="max-h-96 overflow-y-auto divide-y divide-[var(--line-hairline)]">
          {loading ? (
            <div className="p-6 text-center type-sm text-[var(--ink-secondary)]">检索中...</div>
          ) : !query.trim() ? (
            <div className="p-6 text-center type-sm text-[var(--ink-tertiary)]">
              支持 1~2 字中文短词（如“栈”“矩阵”）及 3 字符以上全文检索 · 按 Esc 关闭
            </div>
          ) : hits.length === 0 ? (
            <div className="p-6 text-center type-sm text-[var(--ink-secondary)]">未找到匹配节点</div>
          ) : (
            hits.map((h) => (
              <button
                key={h.id}
                type="button"
                onClick={() => {
                  onSelectNode(h);
                  onClose();
                }}
                className="mf-btn w-full text-left px-4 py-3 hover:bg-[var(--bg-subtle)] flex items-center justify-between gap-4 cursor-pointer"
              >
                <div className="min-w-0">
                  <div className="type-body font-medium text-[var(--ink-primary)] truncate">
                    {h.source_code_ref ? `${h.source_code_ref} · ` : ''}
                    {h.title}
                  </div>
                  <div className="type-sm text-[var(--ink-secondary)] tabular">
                    {TYPE_LABEL[h.type] ?? h.type} · 优先级 {h.priority} · {h.status}
                  </div>
                </div>
                <span className="type-sm text-[var(--accent-ink)] shrink-0">打开</span>
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
