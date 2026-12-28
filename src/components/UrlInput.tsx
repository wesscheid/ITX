import React, { useState, useEffect, useCallback, useRef } from 'react';
import { isValidVideoUrl } from '../services/videoDownloaderService';
import PostCaptionCard from './PostCaptionCard';
import LanguageRow from './LanguageRow';
import { formatElapsed } from './LogConsole';
import type { Intent } from '../types';

interface UrlInputProps {
  onUrlSubmit: (url: string) => void;
  disabled: boolean;
  /** URL preserved by App across unmounts (e.g. after a Transcribe error). */
  initialUrl?: string;
  onUrlChange?: (url: string) => void;
  /** The one mode choice: what the user wants from this link. */
  intent: Intent;
  onIntentChange: (intent: Intent) => void;
  selectedLanguage: string;
  onLanguageChange: (language: string) => void;
  onSwitchToUpload: () => void;
}

const INTENTS: { value: Intent; label: string }[] = [
  { value: 'transcribe', label: 'Transcribe' },
  { value: 'caption', label: 'Caption' },
  { value: 'download', label: 'Download' },
];

const OUTCOME: Record<Intent, string> = {
  transcribe: 'Transcript + post caption, saved to History.',
  caption: 'Caption only — no transcription. Image-only posts too. Saved to History.',
  download: 'Video file only, MP4 up to 720p (~60s server limit).',
};

const UrlInput: React.FC<UrlInputProps> = ({ onUrlSubmit, disabled, initialUrl = '', onUrlChange, intent, onIntentChange, selectedLanguage, onLanguageChange, onSwitchToUpload }) => {
  const [url, setUrlState] = useState(initialUrl);
  const [downloadState, setDownloadState] = useState<'idle' | 'preparing' | 'done' | 'error'>('idle');
  const [downloadError, setDownloadError] = useState('');
  const [captionState, setCaptionState] = useState<'idle' | 'loading' | 'done' | 'error'>('idle');
  const [captionError, setCaptionError] = useState('');
  const [captionResult, setCaptionResult] = useState<{ title?: string; caption: string; captionAuthor?: string; captionDate?: string; sourceUrl?: string } | null>(null);
  const [busyStartedAt, setBusyStartedAt] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const inputRef = useRef<HTMLInputElement>(null);

  // One busy flag for every action: Process / Get Caption / Download Video
  // can never run over each other, and double-taps are ignored.
  const busy = captionState === 'loading' || downloadState === 'preparing';
  const busyElapsed = busyStartedAt ? formatElapsed(now - busyStartedAt) : null;

  useEffect(() => {
    if (!busy) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [busy]);

  const setUrl = useCallback((value: string) => {
    setUrlState(value);
    onUrlChange?.(value);
  }, [onUrlChange]);

  const checkClipboard = useCallback(async () => {
    try {
      // Browsers usually require a user gesture or permission for this
      const text = await navigator.clipboard.readText();
      if (text && isValidVideoUrl(text.trim()) && !url) {
        setUrl(text.trim());
      }
    } catch (err) {
      // Silently fail if clipboard access is denied or not supported
      console.log('Clipboard auto-paste not available');
    }
  }, [url, setUrl]);

  // Try to auto-paste on mount and on window focus
  useEffect(() => {
    if (!url) {
      checkClipboard();
    }

    const handleFocus = () => {
      if (!url) {
        checkClipboard();
      }
    };

    window.addEventListener('focus', handleFocus);
    return () => window.removeEventListener('focus', handleFocus);
  }, [checkClipboard, url]);

  // Enter (or the one big button) runs whichever intent is selected.
  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (busy || !url.trim()) return;
    if (intent === 'caption') void handleGetCaption();
    else if (intent === 'download') void handleDownloadVideo();
    else onUrlSubmit(url.trim());
  };

  // Download the video only, without transcribing. Reuses the same
  // /api/download endpoint as the post-transcription Download Video button
  // (yt-dlp best <=720p mp4, remuxed; cookies honored server-side).
  const handleDownloadVideo = async () => {
    const target = url.trim();
    if (!target || busy) return;
    setDownloadState('preparing');
    setDownloadError('');
    setBusyStartedAt(Date.now());
    setNow(Date.now());
    try {
      // Best-effort title for the filename; never block the download on it.
      let title = '';
      try {
        const meta = await fetch(`/api/resolve?url=${encodeURIComponent(target)}`);
        if (meta.ok) {
          const data = await meta.json();
          if (data.title && data.title !== 'Video Media') title = data.title;
        }
      } catch { /* filename falls back to video.mp4 */ }
      const titleParam = title ? `&title=${encodeURIComponent(title)}` : '';
      const response = await fetch(`/api/download?url=${encodeURIComponent(target)}${titleParam}`);
      if (!response.ok) {
        let message = `Download failed (${response.status})`;
        try {
          const data = await response.json();
          if (data.error) message = data.error;
        } catch { /* keep status message */ }
        if (response.status === 504) {
          message = 'Download timed out — the server has a ~60s limit, so long or large videos may not finish.';
        }
        throw new Error(message);
      }
      const blob = await response.blob();
      const disposition = response.headers.get('Content-Disposition') || '';
      const match = disposition.match(/filename="([^"]+)"/);
      const filename = match ? match[1] : 'video.mp4';
      const objectUrl = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = objectUrl;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      setTimeout(() => URL.revokeObjectURL(objectUrl), 4000);
      setDownloadState('done');
      setTimeout(() => setDownloadState('idle'), 4000);
    } catch (err) {
      setDownloadState('error');
      setDownloadError(err instanceof Error ? err.message : 'Download failed');
    } finally {
      setBusyStartedAt(null);
    }
  };

  // Caption only, no transcription: for image-only posts (or any post
  // where just the caption is wanted). Uses /api/resolve?captionOnly=1,
  // which skips video formats entirely. On failure the pasted URL is
  // left exactly as-is.
  const handleGetCaption = async () => {
    const target = url.trim();
    if (!target || busy) return;
    setCaptionState('loading');
    setCaptionError('');
    setCaptionResult(null);
    setBusyStartedAt(Date.now());
    setNow(Date.now());
    try {
      const response = await fetch(`/api/resolve?captionOnly=1&url=${encodeURIComponent(target)}`);
      const data = await response.json().catch(() => null);
      if (!response.ok || !data?.caption) {
        throw new Error(data?.error || 'No caption found for this post.');
      }
      setCaptionResult({
        title: data.title,
        caption: data.caption,
        captionAuthor: data.captionAuthor,
        captionDate: data.captionDate,
        sourceUrl: data.sourceUrl || target,
      });
      setCaptionState('done');
    } catch (err) {
      setCaptionState('error');
      setCaptionError(err instanceof Error ? err.message : 'Could not get the caption for this post.');
    } finally {
      setBusyStartedAt(null);
    }
  };

  const handlePaste = async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (text) {
        setUrl(text.trim());
      }
    } catch (err) {
      alert('Please allow clipboard access or paste manually (Ctrl+V).');
    }
    inputRef.current?.focus();
  };

  const handleClear = () => {
    setUrl('');
    setCaptionState('idle');
    setCaptionError('');
    setCaptionResult(null);
    setDownloadState('idle');
    setDownloadError('');
    inputRef.current?.focus();
  };

  const primaryLabel =
    captionState === 'loading'
      ? `Getting caption…${busyElapsed ? ` ${busyElapsed}` : ''}`
      : downloadState === 'preparing'
        ? `Preparing download…${busyElapsed ? ` ${busyElapsed}` : ''}`
        : intent === 'caption'
          ? 'Get Caption'
          : intent === 'download'
            ? 'Download Video'
            : 'Transcribe';

  return (
    <div className="w-full min-w-0">
      <form onSubmit={handleSubmit} className="flex flex-col gap-4">
        {/* 1 · Source: one link field, Paste lives inside it */}
        <div>
          <div className="relative min-w-0 rounded-2xl border border-slate-700 bg-slate-800 shadow-2xl dark:bg-slate-900">
            <input
              ref={inputRef}
              type="url"
              id="video-url"
              inputMode="url"
              autoComplete="off"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              placeholder="Paste a video or post link…"
              aria-label="Video or post link"
              value={url}
              onChange={(e) => { setUrl(e.target.value); setDownloadState('idle'); setDownloadError(''); setCaptionState('idle'); setCaptionError(''); setCaptionResult(null); }}
              disabled={disabled || busy}
              className={`w-full min-w-0 bg-transparent py-4 pl-4 text-base text-white placeholder-slate-500 focus:outline-none sm:text-lg ${url ? 'pr-12' : 'pr-24'}`}
            />
            {!url ? (
              <button
                type="button"
                onClick={handlePaste}
                disabled={disabled || busy}
                className="absolute right-1.5 top-1/2 flex min-h-11 -translate-y-1/2 items-center rounded-xl bg-orange-600 px-4 text-sm font-bold text-white transition-all hover:bg-orange-500 active:scale-95 disabled:cursor-not-allowed disabled:opacity-50"
              >
                Paste
              </button>
            ) : (
              <button
                type="button"
                onClick={handleClear}
                disabled={disabled || busy}
                className="absolute right-1 top-1/2 flex h-11 w-11 -translate-y-1/2 items-center justify-center text-slate-500 transition-colors hover:text-slate-300 disabled:opacity-50"
                title="Clear input"
                aria-label="Clear input"
              >
                <svg xmlns="http://www.w3.org/2000/svg" className="h-5 w-5" viewBox="0 0 20 20" fill="currentColor">
                  <path fillRule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zM8.707 7.293a1 1 0 00-1.414 1.414L8.586 10l-1.293 1.293a1 1 0 101.414 1.414L10 11.414l1.293 1.293a1 1 0 001.414-1.414L11.414 10l1.293-1.293a1 1 0 00-1.414-1.414L10 8.586 8.707 7.293z" clipRule="evenodd" />
                </svg>
              </button>
            )}
          </div>
          <p className="mt-2 text-center text-sm text-slate-500 dark:text-slate-400">
            or{' '}
            <button
              type="button"
              onClick={onSwitchToUpload}
              disabled={disabled || busy}
              className="min-h-11 font-medium text-orange-600 underline decoration-orange-300 underline-offset-2 transition-colors hover:text-orange-500 disabled:cursor-not-allowed disabled:opacity-50 dark:text-orange-400"
            >
              upload a file instead
            </button>
          </p>
        </div>

        {/* 2 · Intent: the only mode choice on the page */}
        <div
          role="radiogroup"
          aria-label="What do you want from this link?"
          className="flex rounded-2xl bg-slate-100 p-1 dark:bg-slate-700"
        >
          {INTENTS.map(({ value, label }) => (
            <button
              key={value}
              type="button"
              role="radio"
              aria-checked={intent === value}
              disabled={disabled || busy}
              onClick={() => onIntentChange(value)}
              className={`min-h-11 w-full min-w-0 whitespace-nowrap rounded-xl px-1 text-sm font-semibold leading-5 transition-all focus:outline-none focus:ring-2 focus:ring-orange-500 disabled:cursor-not-allowed ${
                intent === value
                  ? 'bg-orange-600 text-white shadow'
                  : 'text-slate-500 hover:text-orange-600 dark:text-slate-300 dark:hover:text-orange-300'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        {/* 3 · Context: only the controls this intent needs */}
        <div className="flex min-h-11 flex-col justify-center">
          {intent === 'transcribe' && (
            <LanguageRow value={selectedLanguage} onChange={onLanguageChange} disabled={disabled || busy} />
          )}
          <p className="text-center text-[13px] text-slate-500 dark:text-slate-400">{OUTCOME[intent]}</p>
        </div>

        {/* 4 · One button, label follows intent */}
        <button
          type="submit"
          disabled={disabled || busy || !url.trim()}
          className="flex min-h-11 w-full items-center justify-center gap-2 rounded-2xl bg-orange-600 px-4 py-4 text-[17px] font-extrabold text-white shadow-lg shadow-orange-900/20 transition-all hover:bg-orange-500 active:scale-[0.99] disabled:cursor-not-allowed disabled:bg-slate-300 disabled:text-slate-500 disabled:shadow-none dark:disabled:bg-slate-700 dark:disabled:text-slate-400"
        >
          <span>{primaryLabel}</span>
          {!busy && (
            <svg xmlns="http://www.w3.org/2000/svg" className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M14 5l7 7m0 0l-7 7m7-7H3" />
            </svg>
          )}
        </button>

        {downloadState === 'preparing' && (
          <p className="text-center text-sm text-orange-500" role="status">
            Fetching video from the source{busyElapsed ? ` — ${busyElapsed} elapsed` : ''}. Long or large videos may hit the server's ~60s limit. Your link stays put either way.
          </p>
        )}
        {downloadState === 'done' && (
          <p className="text-center text-sm text-emerald-500" role="status">Download started — check your downloads.</p>
        )}
        {downloadState === 'error' && (
          <p className="text-center text-sm text-red-500" role="alert">{downloadError} Your link is still in the box above.</p>
        )}
        {captionState === 'loading' && (
          <p className="text-center text-sm text-orange-500" role="status">
            Getting caption{busyElapsed ? ` — ${busyElapsed} elapsed` : ''}…
          </p>
        )}
        {captionState === 'error' && (
          <p className="text-center text-sm text-red-500" role="alert">{captionError} Your link is still in the box above.</p>
        )}
        {captionState === 'done' && captionResult && (
          <div className="overflow-hidden rounded-2xl border border-orange-100 bg-white text-left shadow-xl dark:border-slate-700 dark:bg-slate-800">
            <PostCaptionCard
              title={captionResult.title}
              caption={captionResult.caption}
              captionAuthor={captionResult.captionAuthor}
              captionDate={captionResult.captionDate}
              sourceUrl={captionResult.sourceUrl}
            />
          </div>
        )}
      </form>
    </div>
  );
};

export default UrlInput;
