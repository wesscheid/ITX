import React, { useState, useRef, useEffect, useCallback } from 'react';
import { LogEntry } from '../types';

interface LogConsoleProps {
  logs: LogEntry[];
  title?: string;
  defaultExpanded?: boolean;
  /** Epoch ms when the job started; drives the elapsed readout. */
  startedAt?: number;
  /** True while the job is still running (elapsed ticks). */
  live?: boolean;
}

export const formatElapsed = (ms: number): string => {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return minutes > 0 ? `${minutes}m ${seconds.toString().padStart(2, '0')}s` : `${seconds}s`;
};

const LogConsole: React.FC<LogConsoleProps> = ({
  logs,
  title = 'Runtime Logs',
  defaultExpanded = true,
  startedAt,
  live = false,
}) => {
  const [showConsole, setShowConsole] = useState(defaultExpanded);
  const [copied, setCopied] = useState(false);
  const [stickToBottom, setStickToBottom] = useState(true);
  const [now, setNow] = useState(() => Date.now());
  const scrollRef = useRef<HTMLDivElement>(null);

  // Tick once a second while live so the elapsed readout stays current.
  useEffect(() => {
    if (!live) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [live]);

  // Auto-scroll only the log container (never the page), and only while
  // the user hasn't scrolled up to read earlier lines.
  useEffect(() => {
    const el = scrollRef.current;
    if (el && showConsole && stickToBottom) {
      el.scrollTop = el.scrollHeight;
    }
  }, [logs, showConsole, stickToBottom]);

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    setStickToBottom(distanceFromBottom < 40);
  }, []);

  const jumpToLatest = () => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
    setStickToBottom(true);
  };

  const handleCopyLogs = () => {
    if (!logs || logs.length === 0) return;
    const text = logs
      .map((entry) => `[${new Date(entry.t).toLocaleTimeString([], { hour12: false })}] ${entry.text}`)
      .join('\n');
    navigator.clipboard.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  if (!logs || logs.length === 0) return null;

  const firstAt = startedAt ?? logs[0].t;
  const lastAt = live ? now : logs[logs.length - 1].t;
  const elapsed = formatElapsed(lastAt - firstAt);

  return (
    <div className="w-full animate-in fade-in duration-500">
      <div className="mb-2 flex items-center justify-between gap-2">
        <button
          onClick={() => setShowConsole(!showConsole)}
          className="flex min-h-11 items-center gap-1 text-left text-xs font-medium text-slate-500 transition-colors hover:text-orange-500 dark:text-slate-400 dark:hover:text-orange-400"
          aria-expanded={showConsole}
        >
          <svg xmlns="http://www.w3.org/2000/svg" className={`h-3.5 w-3.5 shrink-0 transition-transform ${showConsole ? 'rotate-180' : ''}`} fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
          </svg>
          <span>
            {showConsole ? `Hide ${title}` : `Show ${title}`}
            <span className="text-slate-400 dark:text-slate-500">
              {' '}· {logs.length} {logs.length === 1 ? 'line' : 'lines'} · {elapsed}{live ? ' elapsed' : ''}
            </span>
          </span>
        </button>
        <button
          onClick={handleCopyLogs}
          className="flex min-h-11 shrink-0 items-center rounded-lg bg-slate-200 px-3 font-sans text-[11px] text-slate-600 transition-colors hover:bg-slate-300 dark:bg-slate-700 dark:text-slate-300 dark:hover:bg-slate-600"
        >
          {copied ? '✓ Copied' : 'Copy Logs'}
        </button>
      </div>

      {showConsole && (
        <div className="relative overflow-hidden rounded-lg border border-slate-700 bg-slate-900 font-mono text-xs text-green-400 shadow-inner">
          <div
            ref={scrollRef}
            onScroll={handleScroll}
            className="custom-scrollbar flex h-48 flex-col space-y-1 overflow-y-auto p-4"
          >
            {logs.map((entry, i) => (
              <div key={i} className="break-all opacity-90 transition-opacity hover:opacity-100">
                <span className="mr-2 text-slate-500 selection:bg-orange-500/30">
                  [{new Date(entry.t).toLocaleTimeString([], { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' })}]
                </span>
                {entry.text}
              </div>
            ))}
          </div>
          {!stickToBottom && (
            <button
              onClick={jumpToLatest}
              className="absolute bottom-2 right-2 flex min-h-11 items-center rounded-lg bg-orange-600 px-3 font-sans text-[11px] font-semibold text-white shadow-lg transition-colors hover:bg-orange-500"
            >
              ↓ Jump to latest
            </button>
          )}
        </div>
      )}
    </div>
  );
};

export default LogConsole;
