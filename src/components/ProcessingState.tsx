import React, { useEffect, useState } from 'react';
import { AppStatus, ProcessingProgress } from '../types';
import LogConsole, { formatElapsed } from './LogConsole';

interface ProcessingStateProps {
  status: AppStatus;
  progress: ProcessingProgress;
}

// Work out which host is handling the job from the verbose log lines the
// server already emits (e.g. "[Vercel] Routing to TrigKey worker...").
// The raw log stays intact below; this is just a readable summary chip.
const hostLabel = (progress: ProcessingProgress): string | null => {
  const texts = (progress.logs || []).map((entry) => entry.text);
  const joined = texts.join('\n');
  if (/TrigKey/i.test(joined) && /Vercel/i.test(joined)) return 'Vercel → TrigKey worker';
  if (/TrigKey/i.test(joined)) return 'TrigKey worker';
  if (/Vercel/i.test(joined)) return 'Vercel';
  for (let i = texts.length - 1; i >= 0; i--) {
    const match = texts[i].match(/^\[([^\]]{1,30})\]/);
    if (match) return match[1];
  }
  return null;
};

const ProcessingState: React.FC<ProcessingStateProps> = ({ status, progress }) => {
  const isDownloading = status === AppStatus.DOWNLOADING;
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  const elapsed = progress.startedAt ? formatElapsed(now - progress.startedAt) : null;
  const host = hostLabel(progress);
  const stages = [
    { label: isDownloading || progress.stage === 'downloading' ? 'Downloading' : 'Reading file', active: isDownloading, done: !isDownloading },
    { label: 'Transcribing', active: !isDownloading, done: false },
    { label: 'Done', active: false, done: false },
  ];

  return (
    <div className="flex w-full flex-col items-center justify-center space-y-5 py-4 animate-in fade-in duration-500">
      <div className="flex flex-col items-center space-y-3">
        <div className="relative h-16 w-16">
          <video
            src="/logoAnimated.webm"
            autoPlay
            loop
            muted
            playsInline
            className="h-full w-full object-contain"
          />
          <div
            className="spinner-ring absolute left-0 top-0 h-full w-full rounded-full border-4 border-orange-600 dark:border-orange-500"
            style={{
              clipPath: `polygon(50% 50%, 50% 0%, ${50 + 50 * Math.cos((progress.percentage / 100) * 2 * Math.PI)}% ${50 + 50 * Math.sin((progress.percentage / 100) * 2 * Math.PI)}%, 50% 50%)`,
              transform: 'rotate(-90deg)',
              transition: 'clip-path 0.3s cubic-bezier(0.4, 0, 0.2, 1)',
              animation: 'glow 2s ease-in-out infinite alternate',
            }}
          ></div>
        </div>

        <div className="text-center">
          <h3 className="text-lg font-semibold text-slate-800 dark:text-slate-200">
            {progress.message || (isDownloading ? 'Fetching Audio' : 'Analyzing & Transcribing')}
          </h3>
          <p className="text-sm text-slate-500 dark:text-slate-400">
            {isDownloading
              ? 'Extracting audio stream from link...'
              : 'Transcribing and translating with Gemini...'}
            {elapsed && <span className="font-medium text-orange-500"> · {elapsed} elapsed</span>}
          </p>

          {/* Stage + host chips: summary of the verbose log below */}
          <div className="mt-3 flex flex-wrap items-center justify-center gap-1.5">
            {stages.map((stage, i) => (
              <React.Fragment key={stage.label}>
                {i > 0 && <span className="text-slate-300 dark:text-slate-600">→</span>}
                <span
                  className={`rounded-full px-2.5 py-1 text-[11px] font-semibold ${
                    stage.active
                      ? 'bg-orange-600 text-white'
                      : stage.done
                        ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300'
                        : 'bg-slate-100 text-slate-400 dark:bg-slate-700 dark:text-slate-500'
                  }`}
                >
                  {stage.done ? '✓ ' : ''}{stage.label}
                </span>
              </React.Fragment>
            ))}
            {host && (
              <span className="rounded-full bg-slate-800 px-2.5 py-1 text-[11px] font-semibold text-orange-300 dark:bg-slate-900">
                Host: {host}
              </span>
            )}
          </div>

          {progress.percentage > 0 && (
            <div className="mx-auto mt-4 w-64">
              <div className="relative h-2 overflow-hidden rounded-full bg-slate-200 dark:bg-slate-700">
                <div
                  className="h-2 rounded-full bg-orange-600 transition-all duration-300"
                  style={{ width: `${progress.percentage}%` }}
                ></div>
              </div>
              <span className="mt-1 block text-[10px] font-medium text-slate-600 dark:text-slate-400">
                {progress.percentage.toFixed(1)}%
              </span>
            </div>
          )}
        </div>
      </div>

      <LogConsole logs={progress.logs || []} startedAt={progress.startedAt} live />
    </div>
  );
};

export default ProcessingState;
