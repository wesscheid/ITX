import React, { useState, useEffect } from 'react';
import Header from './components/Header';
import FileUpload from './components/FileUpload';
import UrlInput from './components/UrlInput';
import ProcessingState from './components/ProcessingState';
import ResultCard from './components/ResultCard';
import LogConsole from './components/LogConsole';
import SettingsModal from './components/SettingsModal';
import HistoryPanel from './components/HistoryPanel';
import LanguageRow from './components/LanguageRow';
import { SUPPORTED_LANGUAGES, AppStatus, ProcessingResult, ProcessingProgress, Intent } from './types';
import { validateFile, processFileInChunks, chunksToBlob } from './utils/fileHelpers';
import { translateVideoStream, transcribeUrl } from './services/geminiService';
import { fetchVideoFromUrl, DownloaderError } from './services/videoDownloaderService';

const stored = (key: string): string | null => {
  try { return localStorage.getItem(key); } catch { return null; }
};
const store = (key: string, value: string) => {
  try { localStorage.setItem(key, value); } catch { /* private mode etc. */ }
};

const App: React.FC = () => {
  const [status, setStatus] = useState<AppStatus>(AppStatus.IDLE);
  const [selectedLanguage, setSelectedLanguage] = useState<string>(() => {
    const saved = stored('itx-language');
    return saved && SUPPORTED_LANGUAGES.some((lang) => lang.name === saved) ? saved : 'English';
  });
  // History is a library (header button), not an input mode.
  const [showHistory, setShowHistory] = useState(false);
  // Source: a link (default) or an uploaded file.
  const [source, setSource] = useState<'link' | 'file'>(() => {
    const saved = stored('itx-source') || stored('itx-tab');
    return saved === 'file' || saved === 'upload' ? 'file' : 'link';
  });
  // Intent: the one mode choice — what the user wants from the link.
  const [intent, setIntent] = useState<Intent>(() => {
    const saved = stored('itx-intent');
    return saved === 'caption' || saved === 'download' ? saved : 'transcribe';
  });
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  // Kept in App so the pasted link survives UrlInput unmounting during
  // processing — an error must never wipe the user's URL.
  const [lastUrl, setLastUrl] = useState<string>('');
  const [result, setResult] = useState<ProcessingResult | null>(null);
  const [errorMsg, setErrorMsg] = useState<DownloaderError | null>(null);
  const [isDark, setIsDark] = useState<boolean>(() => {
    const saved = stored('itx-theme');
    if (saved === 'dark') return true;
    if (saved === 'light') return false;
    return !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
  });
  const [isSettingsOpen, setIsSettingsOpen] = useState<boolean>(false);
  const [progress, setProgress] = useState<ProcessingProgress>({
    stage: 'downloading',
    percentage: 0,
    message: 'Preparing...'
  });

  // Update HTML class when theme changes, and remember the choice
  useEffect(() => {
    if (isDark) {
      document.documentElement.classList.add('dark');
    } else {
      document.documentElement.classList.remove('dark');
    }
    store('itx-theme', isDark ? 'dark' : 'light');
  }, [isDark]);

  useEffect(() => { store('itx-language', selectedLanguage); }, [selectedLanguage]);
  useEffect(() => { store('itx-source', source); }, [source]);
  useEffect(() => { store('itx-intent', intent); }, [intent]);

  const toggleTheme = () => setIsDark(!isDark);

  const processFile = async (file: File) => {
    // Validate file before processing
    const validation = validateFile(file);
    if (!validation.isValid) {
      setErrorMsg(new DownloaderError(validation.error || "Invalid file", "VALIDATION_ERROR"));
      setStatus(AppStatus.ERROR);
      return;
    }

    const startedAt = Date.now();
    const sizeMb = (file.size / (1024 * 1024)).toFixed(2);
    setProgress({
      stage: 'processing',
      percentage: 0,
      message: 'Reading file...',
      startedAt,
      logs: [{ t: startedAt, text: `[Upload] ${file.name} (${sizeMb} MB, ${file.type || 'unknown type'}) → ${selectedLanguage}` }],
    });
    setStatus(AppStatus.PROCESSING);

    const pushLog = (text: string) =>
      setProgress(prev => ({ ...prev, logs: [...(prev.logs || []), { t: Date.now(), text }] }));

    try {
      // Use optimized processing with progress tracking; log milestones
      // so the upload path is as verbose as the URL path.
      let lastMilestone = -1;
      const chunks = await processFileInChunks(file, 5 * 1024 * 1024, (progress) => {
        const milestone = Math.floor(progress / 25) * 25;
        setProgress(prev => ({
          ...prev,
          percentage: progress,
          message: `Reading file: ${progress}%`,
          logs: milestone > lastMilestone
            ? [...(prev.logs || []), { t: Date.now(), text: `[Upload] Read ${milestone}% of file` }]
            : prev.logs,
        }));
        if (milestone > lastMilestone) lastMilestone = milestone;
      });
      pushLog('[Upload] File read complete — sending to Gemini for transcription...');

      const sourceFooter = `\n\n________________\nSource: Uploaded file (${file.name})\nTranscribed on: ${new Date().toLocaleString()}`;
      const blob = chunksToBlob(chunks, file.type);
      const data = await translateVideoStream(blob, file.type, selectedLanguage);
      pushLog('[Gemini] Transcription received — building result...');
      
      const titlePrefix = `${data.title}\n____________\n\n`;
      setResult({
        ...data,
        originalText: titlePrefix + data.originalText + sourceFooter,
        translatedText: titlePrefix + data.translatedText + sourceFooter,
        videoBlob: blob
      });
      setProgress(prev => ({
        ...prev,
        stage: 'complete',
        percentage: 100,
        message: 'Processing complete',
        logs: [...(prev.logs || []), { t: Date.now(), text: '[Upload] Done.' }],
      }));
      setStatus(AppStatus.SUCCESS);
    } catch (error) {
      console.error(error);
      setProgress(prev => ({
        ...prev,
        logs: [...(prev.logs || []), { t: Date.now(), text: `[Upload] Failed: ${error.message || 'unknown error'}` }],
      }));
      setStatus(AppStatus.ERROR);
      if (error instanceof DownloaderError) {
        setErrorMsg(error);
      } else {
        setErrorMsg(new DownloaderError(error.message || "An error occurred while processing the video with Gemini.", "GEMINI_PROCESS_ERROR"));
      }
    }
  };

  // Choosing a file doesn't start work — the one Transcribe button does.
  const handleFileSelect = (file: File) => {
    setErrorMsg(null);
    setSelectedFile(file);
  };

  const handleTranscribeFile = async () => {
    if (!selectedFile) return;
    setErrorMsg(null);
    await processFile(selectedFile);
  };

  const getPlatformName = (url: string) => {
    try {
      const hostname = new URL(url).hostname.replace('www.', '');
      if (hostname.includes('instagram.com')) return 'Instagram';
      if (hostname.includes('tiktok.com')) return 'TikTok';
      if (hostname.includes('youtube.com') || hostname.includes('youtu.be')) return 'YouTube';
      if (hostname.includes('x.com') || hostname.includes('twitter.com')) return 'X (Twitter)';
      return hostname;
    } catch {
      return 'Link';
    }
  };

  const handleUrlSubmit = async (url: string) => {
    setErrorMsg(null);
    setLastUrl(url);
    const startedAt = Date.now();
    setProgress({
      stage: 'downloading',
      percentage: 0,
      message: 'Starting...',
      startedAt,
      logs: [{ t: startedAt, text: `[Client] Transcribe requested for ${getPlatformName(url)} link → ${selectedLanguage}` }],
    });
    setStatus(AppStatus.DOWNLOADING);

    try {
      // Direct Byte Transfer: No browser download needed!
      const data = await transcribeUrl(url, selectedLanguage, (progressVal, message, log) => {
        setProgress(prev => {
          // Stamp each line on arrival so timestamps show when it happened.
          const newLogs = log ? [...(prev.logs || []), { t: Date.now(), text: log }] : prev.logs;
          
          // If it's a log-only update (progressVal === -1)
          if (progressVal === -1) {
            return { ...prev, logs: newLogs };
          }

          return {
            ...prev,
            stage: progressVal === 100 ? 'processing' : 'downloading',
            percentage: progressVal,
            message: message || (progressVal === 100 ? 'Processing with Gemini...' : 'Downloading...'),
            logs: newLogs
          };
        });
        
        if (progressVal === 100) {
           setStatus(AppStatus.PROCESSING);
        }
      });
      
      const platform = getPlatformName(url);
      const sourceFooter = `\n\n________________\nSource: ${platform} (${url})\nTranscribed on: ${new Date().toLocaleString()}`;

      const titlePrefix = `${data.title}\n____________\n\n`;
      setResult({
        ...data,
        originalText: titlePrefix + data.originalText + sourceFooter,
        translatedText: titlePrefix + data.translatedText + sourceFooter,
        videoUrl: url
      });
      setProgress(prev => ({
        ...prev,
        stage: 'complete',
        percentage: 100,
        message: 'Processing complete',
        logs: [...(prev.logs || []), { t: Date.now(), text: '[Client] Done — result ready below.' }],
      }));
      setStatus(AppStatus.SUCCESS);
    } catch (error: any) {
      console.error(error);
      setProgress(prev => ({
        ...prev,
        logs: [...(prev.logs || []), { t: Date.now(), text: `[Client] Failed: ${error.message || 'unknown error'} — your link is still in the box above.` }],
      }));
      setStatus(AppStatus.ERROR);
      if (error instanceof DownloaderError) {
        setErrorMsg(error);
      } else {
        setErrorMsg(new DownloaderError(error.message || "Failed to process video via byte-transfer.", "BYTE_TRANSFER_ERROR"));
      }
    }
  };

  const handleReset = () => {
    setStatus(AppStatus.IDLE);
    setSelectedFile(null);
    setShowHistory(false);
    setResult(null);
    setErrorMsg(null);
    setProgress({ stage: 'downloading', percentage: 0, message: 'Preparing...' });
  };

  // Error Parsing Logic
  const isManualDownloadNeeded = errorMsg?.message?.includes('MANUAL_DOWNLOAD_REQUIRED|');
  const manualDownloadUrl = isManualDownloadNeeded ? errorMsg?.message?.split('|')[1] : null;
  
  const isResolverError = errorMsg?.message?.includes('RESOLVER_CONNECTION_ERROR') || errorMsg?.message?.includes('Failed to fetch');

  // Friendly error message display
  let displayErrorTitle = "Error";
  let displayErrorText = errorMsg?.message || "An unknown error occurred.";
  let displayErrorDetails: string | undefined = errorMsg?.details;

  if (isManualDownloadNeeded) {
    displayErrorTitle = "Automatic Download Blocked";
    displayErrorText = "The browser blocked the automated download. This is common with Instagram links.";
  } else if (isResolverError) {
    displayErrorTitle = "Connection Failed";
    displayErrorText = "Could not connect to the video resolver service. This is usually caused by AdBlockers, Privacy Extensions, or Network Firewalls.";
  }

  return (
    <div className="min-h-screen bg-slate-50 dark:bg-slate-900 flex flex-col items-center py-4 px-4 sm:py-8 sm:px-6 lg:px-8">
      <div className="w-full max-w-3xl space-y-4">
        <Header isDark={isDark} toggleTheme={toggleTheme} onOpenSettings={() => setIsSettingsOpen(true)} historyActive={showHistory} onToggleHistory={() => { if (status === AppStatus.IDLE || status === AppStatus.ERROR) setShowHistory((v) => !v); }} />

        <div className="bg-white dark:bg-slate-800 p-4 sm:p-6 rounded-2xl shadow-xl border border-slate-100 dark:border-slate-700">
          
          {/* Main card: source first, then intent, then one button.
              History swaps in from the header. */}
          {(status === AppStatus.IDLE || status === AppStatus.ERROR) && (
            showHistory ? (
              <div className="space-y-3">
                <button
                  type="button"
                  onClick={() => setShowHistory(false)}
                  className="flex min-h-11 items-center gap-1 text-[15px] font-semibold text-orange-600 transition-colors hover:text-orange-500 dark:text-orange-400"
                >
                  <svg xmlns="http://www.w3.org/2000/svg" className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
                  </svg>
                  New
                </button>
                <HistoryPanel />
              </div>
            ) : source === 'link' ? (
              <UrlInput
                onUrlSubmit={handleUrlSubmit}
                disabled={false}
                initialUrl={lastUrl}
                onUrlChange={setLastUrl}
                intent={intent}
                onIntentChange={setIntent}
                selectedLanguage={selectedLanguage}
                onLanguageChange={setSelectedLanguage}
                onSwitchToUpload={() => setSource('file')}
              />
            ) : (
              <div className="flex flex-col gap-4">
                <FileUpload
                  onFileSelect={handleFileSelect}
                  file={selectedFile}
                  onClear={() => setSelectedFile(null)}
                  disabled={false}
                />
                <p className="-mt-2 text-center text-sm text-slate-500 dark:text-slate-400">
                  or{' '}
                  <button
                    type="button"
                    onClick={() => setSource('link')}
                    className="min-h-11 font-medium text-orange-600 underline decoration-orange-300 underline-offset-2 transition-colors hover:text-orange-500 dark:text-orange-400"
                  >
                    use a link instead
                  </button>
                </p>
                {/* Files only transcribe — no intent picker here, on purpose. */}
                <div className="flex min-h-11 flex-col justify-center">
                  <LanguageRow value={selectedLanguage} onChange={setSelectedLanguage} />
                  <p className="text-center text-[13px] text-slate-500 dark:text-slate-400">
                    Transcript of your file, saved to History.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={handleTranscribeFile}
                  disabled={!selectedFile}
                  className="flex min-h-11 w-full items-center justify-center gap-2 rounded-2xl bg-orange-600 px-4 py-4 text-[17px] font-extrabold text-white shadow-lg shadow-orange-900/20 transition-all hover:bg-orange-500 active:scale-[0.99] disabled:cursor-not-allowed disabled:bg-slate-300 disabled:text-slate-500 disabled:shadow-none dark:disabled:bg-slate-700 dark:disabled:text-slate-400"
                >
                  <span>Transcribe</span>
                  <svg xmlns="http://www.w3.org/2000/svg" className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M14 5l7 7m0 0l-7 7m7-7H3" />
                  </svg>
                </button>
              </div>
            )
          )}

          {/* Error Message Area */}
          {status === AppStatus.ERROR && (
            <div className="mt-6 space-y-4">
              <div className="p-4 bg-red-50 dark:bg-red-900/20 border border-red-100 dark:border-red-800 rounded-lg flex items-start gap-3 animate-in slide-in-from-top-2">
                 <svg xmlns="http://www.w3.org/2000/svg" className="h-5 w-5 text-red-500 mt-0.5 flex-shrink-0" viewBox="0 0 20 20" fill="currentColor">
                    <path fillRule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zM8.707 7.293a1 1 0 00-1.414 1.414L8.586 10l-1.293 1.293a1 1 0 101.414 1.414L10 11.414l1.293 1.293a1 1 0 001.414-1.414L11.414 10l1.293-1.293a1 1 0 00-1.414-1.414L10 8.586 8.707 7.293z" clipRule="evenodd" />
                  </svg>
                <div className="text-sm text-red-700 dark:text-red-300 w-full">
                  <p className="font-bold text-base mb-1">{displayErrorTitle}</p>
                  <p>{displayErrorText}</p>
                  <p className="mt-2 text-xs text-red-500 dark:text-red-400">Your link is still in the box above — fix or retry without re-pasting. Full log below.</p>
                </div>
              </div>

              {progress.logs && progress.logs.length > 0 && (
                <LogConsole
                  logs={progress.logs}
                  title="yt-dlp Execution Log"
                  defaultExpanded={true}
                  startedAt={progress.startedAt}
                />
              )}

                  
              {/* Scenario 1: We have a URL, but proxies failed */}
              {manualDownloadUrl && (
                <div className="mt-3 p-4 bg-white dark:bg-slate-900 rounded-lg border border-slate-200 dark:border-slate-700 shadow-sm">
                      <p className="mb-3 text-slate-600 dark:text-slate-400 font-medium">
                        Solution: Download the audio manually
                      </p>
                      <a 
                        href={manualDownloadUrl} 
                        target="_blank" 
                        rel="noopener noreferrer"
                        className="inline-flex min-h-11 items-center justify-center w-full sm:w-auto px-4 py-2 border border-transparent text-sm font-medium rounded-md shadow-sm text-white bg-orange-600 hover:bg-orange-700 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-orange-500 transition-colors"
                      >
                        <svg xmlns="http://www.w3.org/2000/svg" className="h-4 w-4 mr-2" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" />
                        </svg>
                        Click to Download Audio
                      </a>
                      <p className="mt-3 text-xs text-slate-500 dark:text-slate-500">
                        Step 2: After downloading, tap "upload a file instead" above and select the file "extracted_audio.mp3".
                      </p>
                </div>
              )}

              {/* Scenario 2: Resolver failed completely */}
              {isResolverError && (
                <div className="mt-3 p-4 bg-white dark:bg-slate-900 rounded-lg border border-slate-200 dark:border-slate-700 shadow-sm">
                      <p className="mb-2 text-slate-600 dark:text-slate-400 font-medium">
                        Solution: Use an external downloader
                      </p>
                      <p className="text-xs text-slate-500 mb-3">
                        Since your network is blocking our resolver, please use a third-party website to download the file first.
                      </p>
                      <ol className="list-decimal list-inside text-xs text-slate-600 dark:text-slate-400 space-y-1 mb-3">
                        <li>Go to a site like <strong>SnapInsta</strong> or <strong>SaveIG</strong>.</li>
                        <li>Paste your Instagram link there and download the video/audio.</li>
                        <li>Come back here and tap "upload a file instead".</li>
                      </ol>
                      {displayErrorDetails && (
                        <p className="mt-3 text-xs text-red-400 dark:text-red-500 font-mono bg-red-900/10 p-2 rounded-md overflow-x-auto">
                          Details: {displayErrorDetails}
                        </p>
                      )}
                </div>
              )}

            </div>
          )}

          {/* Processing State */}
          {(status === AppStatus.PROCESSING || status === AppStatus.DOWNLOADING) && <ProcessingState status={status} progress={progress} />}

          {/* Result State */}
          {status === AppStatus.SUCCESS && result && (
            <div className="space-y-4 animate-in fade-in slide-in-from-bottom-4 duration-700">
              <ResultCard result={result} onReset={handleReset} />
              <LogConsole
                logs={progress.logs || []}
                title="Resolution History"
                defaultExpanded={true}
                startedAt={progress.startedAt}
              />
            </div>
          )}

        </div>
        
        <footer className="text-center text-slate-400 dark:text-slate-500 text-sm">
          <p>Powered by Gemini</p>
          <p className="text-xs mt-1 opacity-75">v{import.meta.env.VITE_APP_VERSION}</p>
        </footer>
      </div>
      <SettingsModal isOpen={isSettingsOpen} onClose={() => setIsSettingsOpen(false)} />
    </div>
  );
};

export default App;