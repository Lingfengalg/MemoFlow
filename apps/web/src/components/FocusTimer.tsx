import { useEffect, useRef, useState } from 'react';
import { Pause, Play, RotateCcw } from 'lucide-react';
import { memoApi, newOpId } from '../lib/api';

interface FocusTimerProps {
  activeTrackId?: string | null;
  onChunkRecorded?: () => void;
}

const CHUNK_SECONDS = 900;

export function FocusTimer({ activeTrackId, onChunkRecorded }: FocusTimerProps) {
  const [running, setRunning] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [chunksDone, setChunksDone] = useState(0);
  const sessionIdRef = useRef<string>(newOpId('focus'));
  const lastTickRef = useRef<number | null>(null);

  useEffect(() => {
    if (!running) {
      lastTickRef.current = null;
      return;
    }
    lastTickRef.current = Date.now();
    const id = window.setInterval(() => {
      if (document.hidden) {
        lastTickRef.current = Date.now();
        return;
      }
      const now = Date.now();
      const deltaMs = lastTickRef.current ? now - lastTickRef.current : 1000;
      lastTickRef.current = now;
      if (deltaMs > 5000) return;
      setElapsedSec((prev) => prev + Math.max(1, Math.round(deltaMs / 1000)));
    }, 1000);
    return () => window.clearInterval(id);
  }, [running]);

  useEffect(() => {
    const completedChunks = Math.floor(elapsedSec / CHUNK_SECONDS);
    if (completedChunks > chunksDone) {
      const nextIdx = chunksDone;
      setChunksDone(completedChunks);
      void memoApi
        .recordFocusChunk(newOpId('fchunk'), {
          sessionId: sessionIdRef.current,
          chunkIndex: nextIdx,
          trackId: activeTrackId ?? null,
          durationSec: CHUNK_SECONDS,
        })
        .then(() => onChunkRecorded?.())
        .catch(() => {});
    }
  }, [elapsedSec, chunksDone, activeTrackId, onChunkRecorded]);

  const mins = String(Math.floor(elapsedSec / 60)).padStart(2, '0');
  const secs = String(elapsedSec % 60).padStart(2, '0');

  return (
    <div className="inline-flex items-center gap-1.5 type-sm text-[var(--ink-secondary)] tabular">
      <button
        type="button"
        onClick={() => setRunning((r) => !r)}
        title={running ? '暂停专注计时' : '开始专注计时（每满 15 分钟计 2 分）'}
        className="mf-btn inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md hover:bg-[var(--bg-subtle)] text-[var(--ink-primary)] cursor-pointer"
      >
        {running ? (
          <Pause className="w-3.5 h-3.5 text-[var(--accent)]" />
        ) : (
          <Play className="w-3.5 h-3.5 text-[var(--ink-secondary)]" />
        )}
        <span className="font-medium w-11 text-left">
          {mins}:{secs}
        </span>
      </button>
      {elapsedSec > 0 && (
        <button
          type="button"
          onClick={() => {
            setRunning(false);
            setElapsedSec(0);
            setChunksDone(0);
            sessionIdRef.current = newOpId('focus');
          }}
          aria-label="重置专注计时"
          title="重置计时"
          className="mf-btn p-1.5 rounded-md hover:bg-[var(--bg-subtle)] text-[var(--ink-tertiary)] cursor-pointer"
        >
          <RotateCcw className="w-3.5 h-3.5" />
        </button>
      )}
    </div>
  );
}
