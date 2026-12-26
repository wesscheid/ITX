import React, { useState, useEffect, useCallback } from 'react';
import { isValidVideoUrl } from '../services/videoDownloaderService';
import PostCaptionCard from './PostCaptionCard';

interface UrlInputProps {
  onUrlSubmit: (url: string) => void;
  disabled: boolean;
}

const UrlInput: React.FC<UrlInputProps> = ({ onUrlSubmit, disabled }) => {
  const [url, setUrl] = useState('');
  const [downloadState, setDownloadState] = useState<'idle' | 'preparing' | 'done' | 'error'>('idle');
  const [downloadError, setDownloadError] = useState('');
  const [captionState, setCaptionState] = useState<'idle' | 'loading' | 'done' | 'error'>('idle');
  const [captionError, setCaptionError] = useState('');
  const [captionResult, setCaptionResult] = useState<{ title?: string; caption: string; captionAuthor?: string; captionDate?: string; sourceUrl?: string } | null>(null);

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
  }, [url]);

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
    if (url.trim()) {
      onUrlSubmit(url.trim());
    }
  };

  // Download the video only, without transcribing. Reuses the same
  // /api/download endpoint as the post-transcription Download Video button
  // (yt-dlp best <=720p mp4, remuxed; cookies honored server-side).
  const handleDownloadVideo = async () => {
    const target = url.trim();
    if (!target || downloadState === 'preparing') return;
    setDownloadState('preparing');
    setDownloadError('');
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
    }
  };
  // Caption only, no transcription: for image-only posts (or any post
  // where just the caption is wanted). Uses /api/resolve?captionOnly=1,
  // which skips video formats entirely. On failure the pasted URL is
  // left exactly as-is.
  const handleGetCaption = async () => {
    const target = url.trim();
    if (!target || captionState === 'loading') return;
    setCaptionState('loading');
    setCaptionError('');
    setCaptionResult(null);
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
  };

  const handleClear = () => {
    setUrl('');
    setCaptionState('idle');
    setCaptionError('');
    setCaptionResult(null);
  };

  return (
    <div className="w-full min-w-0 max-w-4xl mx-auto px-0 sm:px-4">
      <form onSubmit={handleSubmit} className="flex flex-col gap-6">
        <div className="flex flex-col sm:flex-row items-stretch gap-2 min-w-0 bg-slate-800 dark:bg-slate-900 p-2 rounded-2xl border border-slate-700 shadow-2xl">
          <div className="relative flex-1 min-w-0">
            <input
              type="url"
              id="video-url"
              required
              placeholder="Insert video link here..."
              value={url}
              onChange={(e) => { setUrl(e.target.value); setDownloadState('idle'); setDownloadError(''); setCaptionState('idle'); setCaptionError(''); setCaptionResult(null); }}
              disabled={disabled}
              className="w-full bg-transparent text-white pl-4 pr-10 py-4 focus:outline-none placeholder-slate-500 text-base sm:text-lg min-w-0"
            />
            {url && (
              <button
                type="button"
                onClick={handleClear}
                disabled={disabled}
                className="absolute right-2 top-1/2 -translate-y-1/2 p-1.5 text-slate-500 hover:text-slate-300 transition-colors disabled:opacity-50"
                title="Clear input"
              >
                <svg xmlns="http://www.w3.org/2000/svg" className="h-5 w-5" viewBox="0 0 20 20" fill="currentColor">
                  <path fillRule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zM8.707 7.293a1 1 0 00-1.414 1.414L8.586 10l-1.293 1.293a1 1 0 101.414 1.414L10 11.414l1.293 1.293a1 1 0 001.414-1.414L11.414 10l1.293-1.293a1 1 0 00-1.414-1.414L10 8.586 8.707 7.293z" clipRule="evenodd" />
                </svg>
              </button>
            )}
          </div>
          
          <div className="grid grid-cols-2 sm:flex gap-2 min-w-0">
            <button
              type="button"
              onClick={handlePaste}
              disabled={disabled}
              className="flex w-full sm:w-auto min-w-0 items-center justify-center gap-1.5 sm:gap-2 bg-slate-700 hover:bg-slate-600 text-white px-2 sm:px-6 py-3 rounded-xl text-sm sm:text-base font-bold whitespace-nowrap border border-slate-600 transition-all active:scale-95 disabled:opacity-50 group"
            >
              <svg xmlns="http://www.w3.org/2000/svg" className="h-4 w-4 sm:h-5 sm:w-5 shrink-0 text-slate-400 group-hover:text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2" />
              </svg>
              <span>Paste</span>
            </button>

            <button
              type="button"
              onClick={handleDownloadVideo}
              disabled={disabled || !url.trim() || downloadState === 'preparing'}
              title="Download the video only, without transcribing"
              className="flex w-full sm:w-auto min-w-0 items-center justify-center gap-1.5 sm:gap-2 bg-purple-600 hover:bg-purple-500 disabled:bg-slate-700 disabled:text-slate-500 text-white px-2 sm:px-6 py-3 rounded-xl text-[13px] sm:text-base font-bold whitespace-nowrap transition-all active:scale-95 shadow-lg shadow-purple-900/20"
            >
              <svg xmlns="http://www.w3.org/2000/svg" className="hidden sm:block h-5 w-5 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" />
              </svg>
              <span>{downloadState === 'preparing' ? 'Preparing...' : 'Download Video'}</span>
            </button>
            <button
              type="submit"
              disabled={disabled || !url}
              className="col-span-2 sm:col-span-1 flex w-full sm:w-auto min-w-0 items-center justify-center gap-2 bg-blue-600 hover:bg-blue-500 disabled:bg-slate-700 disabled:text-slate-500 text-white px-4 sm:px-8 py-3 rounded-xl text-sm sm:text-base font-black whitespace-nowrap transition-all active:scale-95 shadow-lg shadow-blue-900/20"
            >
              <span>Process</span>
              <svg xmlns="http://www.w3.org/2000/svg" className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M14 5l7 7m0 0l-7 7m7-7H3" />
              </svg>
            </button>
          </div>
        </div>
        
        {downloadState === 'preparing' && (
          <p className="text-center text-sm text-purple-300">Fetching video from the source — this can take a bit. Long or large videos may hit the server's ~60s limit.</p>
        )}
        {downloadState === 'done' && (
          <p className="text-center text-sm text-emerald-400">Download started — check your downloads.</p>
        )}
        {downloadState === 'error' && (
          <p className="text-center text-sm text-red-400">{downloadError}</p>
        )}
        <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 sm:gap-3 -mt-2">
          <button
            type="button"
            onClick={handleGetCaption}
            disabled={disabled || !url.trim() || captionState === 'loading'}
            title="Grab just the post caption — no transcription. Works for image-only posts."
            className="flex w-full sm:w-auto min-w-0 items-center justify-center gap-2 bg-pink-600 hover:bg-pink-500 disabled:bg-slate-700 disabled:text-slate-500 text-white px-4 sm:px-6 py-3 rounded-xl text-sm sm:text-base font-bold whitespace-nowrap transition-all active:scale-95 shadow-lg shadow-pink-900/20"
          >
            <svg xmlns="http://www.w3.org/2000/svg" className="h-5 w-5 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M7 8h10M7 12h6m-6 4h4M5 3h14a2 2 0 012 2v14a2 2 0 01-2 2H5a2 2 0 01-2-2V5a2 2 0 012-2z" />
            </svg>
            <span>{captionState === 'loading' ? 'Getting caption...' : 'Get Caption'}</span>
          </button>
          <p className="text-center sm:text-left text-xs sm:text-sm text-slate-500 dark:text-slate-400">
            Caption only, no transcription — works for image-only posts too.
          </p>
        </div>
        {captionState === 'error' && (
          <p className="text-center text-sm text-red-400">{captionError}</p>
        )}
        {captionState === 'done' && captionResult && (
          <div className="text-left bg-white dark:bg-slate-800 rounded-2xl border border-pink-100 dark:border-slate-700 shadow-xl overflow-hidden">
            <PostCaptionCard
              title={captionResult.title}
              caption={captionResult.caption}
              captionAuthor={captionResult.captionAuthor}
              captionDate={captionResult.captionDate}
              sourceUrl={captionResult.sourceUrl}
            />
          </div>
        )}
        <div className="flex flex-wrap justify-center gap-x-4 gap-y-2 text-[10px] font-bold text-slate-500 uppercase tracking-[0.2em]">
           <span className="hover:text-slate-400 transition-colors cursor-default">Instagram</span>
           <span className="text-slate-700">•</span>
           <span className="hover:text-slate-400 transition-colors cursor-default">TikTok</span>
           <span className="text-slate-700">•</span>
           <span className="hover:text-slate-400 transition-colors cursor-default">YouTube</span>
           <span className="text-slate-700">•</span>
           <span className="hover:text-slate-400 transition-colors cursor-default">Twitter/X</span>
           <span className="text-slate-700">•</span>
           <span className="hover:text-slate-400 transition-colors cursor-default">Facebook</span>
        </div>
      </form>
    </div>
  );
};

export default UrlInput;
