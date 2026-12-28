import React, { useState, useEffect, useCallback, useRef } from 'react';
import { isValidVideoUrl } from '../services/videoDownloaderService';
import PostCaptionCard from './PostCaptionCard';
import { formatElapsed } from './LogConsole';

interface UrlInputProps {
  onUrlSubmit: (url: string) => void;
  disabled: boolean;
  /** URL preserved by App across unmounts (e.g. after a Process error). */
  initialUrl?: string;
  onUrlChange?: (url: string) => void;
}

const secondaryButtonClass =
  'flex min-h-11 w-full min-w-0 items-center justify-center gap-1.5 rounded-xl border border-slate-300 bg-white px-2 py-2.5 text-[13px] font-semibold leading-tight text-slate-700 transition-all hover:border-orange-400 hover:text-orange-600 active:scale-95 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-200 dark:hover:border-orange-500 dark:hover:text-orange-400 sm:text-sm';

const UrlInput: React.FC<UrlInputProps> = ({ onUrlSubmit, disabled, initialUrl = '', onUrlChange }) => {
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

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (url.trim()) {
      onUrlSubmit(url.trim());
    }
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

  return (
    <div className="w-full min-w-0">
      <form onSubmit={handleSubmit} className="flex flex-col gap-3">
        <div className="relative min-w-0 rounded-2xl border border-slate-700 bg-slate-800 shadow-2xl dark:bg-slate-900">
          <input
            ref={inputRef}
            type="url"
            id="video-url"
            required
            inputMode="url"
            autoComplete="off"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            placeholder="Insert video link here..."
            value={url}
            onChange={(e) => { setUrl(e.target.value); setDownloadState('idle'); setDownloadError(''); setCaptionState('idle'); setCaptionError(''); setCaptionResult(null); }}
            disabled={disabled || busy}
            className="w-full min-w-0 bg-transparent py-4 pl-4 pr-12 text-base text-white placeholder-slate-500 focus:outline-none sm:text-lg"
          />
          {url && (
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

        {/* THE primary action */}
        <button
          type="submit"
          disabled={disabled || busy || !url.trim()}
          className="flex min-h-11 w-full items-center justify-center gap-2 rounded-xl bg-orange-600 px-4 py-3.5 text-base font-black text-white shadow-lg shadow-orange-900/20 transition-all hover:bg-orange-500 active:scale-[0.99] disabled:cursor-not-allowed disabled:bg-slate-300 disabled:text-slate-500 disabled:shadow-none dark:disabled:bg-slate-700"
        >
          <span>Process</span>
          <svg xmlns="http://www.w3.org/2000/svg" className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M14 5l7 7m0 0l-7 7m7-7H3" />
          </svg>
        </button>

        {/* Quiet secondaries, one row */}
        <div className="grid grid-cols-3 gap-2">
          <button
            type="button"
            onClick={handlePaste}
            disabled={disabled || busy}
            className={secondaryButtonClass}
          >
            <svg xmlns="http://www.w3.org/2000/svg" className="h-4 w-4 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2" />
            </svg>
            <span>Paste</span>
          </button>
          <button
            type="button"
            onClick={handleGetCaption}
            disabled={disabled || busy || !url.trim()}
            title="Grab just the post caption — no transcription. Works for image-only posts."
            className={secondaryButtonClass}
          >
            <svg xmlns="http://www.w3.org/2000/svg" className="hidden h-4 w-4 shrink-0 sm:block" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M7 8h10M7 12h6m-6 4h4M5 3h14a2 2 0 012 2v14a2 2 0 01-2 2H5a2 2 0 01-2-2V5a2 2 0 012-2z" />
            </svg>
            <span>{captionState === 'loading' ? 'Getting…' : 'Get Caption'}</span>
          </button>
          <button
            type="button"
            onClick={handleDownloadVideo}
            disabled={disabled || busy || !url.trim()}
            title="Download the video only, without transcribing"
            className={secondaryButtonClass}
          >
            <svg xmlns="http://www.w3.org/2000/svg" className="hidden h-4 w-4 shrink-0 sm:block" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" />
            </svg>
            <span>{downloadState === 'preparing' ? 'Preparing…' : 'Download Video'}</span>
          </button>
        </div>
        <p className="text-center text-xs text-slate-500 dark:text-slate-400">
          Get Caption = caption only, no transcription (image-only posts too) · Download Video = file only
        </p>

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
