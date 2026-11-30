import { useEffect, useRef, useState } from 'react';
import { Pause, Play, RotateCcw, Timer } from 'lucide-react';
import { memoApi, newOpId } from '../lib/api';

interface FocusTimerProps {
  activeTrackId?: string | null;
  onChunkRecorded?: () => void;
}

const CHUNK_SECONDS = 900; // 15 minutes = +2 score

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
      // Section 3.3: do NOT retroactively count sleep/suspended/hidden gaps > 5s
      if (document.hidden) {
        lastTickRef.current = Date.now();
        return;
      }
      const now = Date.now();
      const deltaMs = lastTickRef.current ? now - lastTickRef.current : 1000;
      lastTickRef.current = now;
      if (deltaMs > 5000) return; // ignore OS sleep jump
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
    <div className="inline-flex items-center gap-2 px-2.5 py-1 rounded-lg bg-slate-900 border border-slate-800 text-xs">
      <Timer className={`w-3.5 h-3.5 ${running ? 'text-emerald-400 animate-pulse' : 'text-slate-400'}`} />
      <span className="font-mono text-slate-200 w-12 text-center">
        {mins}:{secs}
      </span>
      <button
        type="button"
        onClick={() => setRunning((r) => !r)}
        title={running ? '暂停专注计时' : '开始专注计时（每满15分钟 +2分）'}
        className="p-1 rounded hover:bg-slate-800 text-slate-300 cursor-pointer"
      >
        {running ? <Pause className="w-3.5 h-3.5 text-amber-400" /> : <Play className="w-3.5 h-3.5 text-emerald-400" />}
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
          title="重置计时器"
          className="p-1 rounded hover:bg-slate-800 text-slate-400 cursor-pointer"
        >
          <RotateCcw className="w-3 h-3" />
        </button>
      )}
    </div>
  );
}
