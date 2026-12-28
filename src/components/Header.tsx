import React from 'react';

interface HeaderProps {
  isDark: boolean;
  toggleTheme: () => void;
  onOpenSettings: () => void;
  /** History is a library, not an input mode — it lives in the header. */
  historyActive: boolean;
  onToggleHistory: () => void;
}

const Header: React.FC<HeaderProps> = ({ isDark, toggleTheme, onOpenSettings, historyActive, onToggleHistory }) => {
  return (
    <header className="flex items-center gap-3">
      <img src="/itx_logo.png" alt="InstaTranscribe Logo" className="h-10 w-auto shrink-0 object-contain" />
      <div className="min-w-0 flex-1">
        <h1 className="truncate text-xl font-extrabold leading-tight sm:text-2xl text-slate-900 dark:text-white">
          <span className="sm:hidden">ITX</span><span className="hidden sm:inline">Insta<span className="text-orange-500">Transcribe</span></span>
        </h1>
        <p className="hidden truncate text-sm text-slate-500 dark:text-slate-400 sm:block">
          Links or files → transcript.
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-1">
        <button
          onClick={onToggleHistory}
          aria-pressed={historyActive}
          className={`flex min-h-11 items-center rounded-full px-3.5 text-sm font-semibold transition-colors ${
            historyActive
              ? 'bg-orange-600 text-white'
              : 'text-slate-500 hover:bg-slate-100 hover:text-orange-600 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-orange-400'
          }`}
        >
          History
        </button>
        <button
          onClick={onOpenSettings}
          className="flex h-11 w-11 items-center justify-center rounded-full text-slate-400 transition-colors hover:bg-slate-100 hover:text-orange-500 dark:hover:bg-slate-800"
          aria-label="Open Settings"
        >
          <svg xmlns="http://www.w3.org/2000/svg" className="h-6 w-6" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37a1.724 1.724 0 002.572-1.065z" />
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
          </svg>
        </button>
        <button
          onClick={toggleTheme}
          className="flex h-11 w-11 items-center justify-center rounded-full text-slate-400 transition-colors hover:bg-slate-100 hover:text-orange-500 dark:hover:bg-slate-800"
          aria-label="Toggle Dark Mode"
        >
          {isDark ? (
            <svg xmlns="http://www.w3.org/2000/svg" className="h-6 w-6" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 3v1m0 16v1m9-9h-1M4 12H3m15.364 6.364l-.707-.707M6.343 6.343l-.707-.707m12.728 0l-.707.707M6.343 17.657l-.707.707M16 12a4 4 0 11-8 0 4 4 0 018 0z" />
            </svg>
          ) : (
            <svg xmlns="http://www.w3.org/2000/svg" className="h-6 w-6" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M20.354 15.354A9 9 0 018.646 3.646 9.003 9.003 0 0012 21a9.003 9.003 0 008.354-5.646z" />
            </svg>
          )}
        </button>
      </div>
    </header>
  );
};

export default Header;
