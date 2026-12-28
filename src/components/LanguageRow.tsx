import React from 'react';
import { SUPPORTED_LANGUAGES } from '../types';

interface LanguageRowProps {
  value: string;
  onChange: (language: string) => void;
  disabled?: boolean;
}

/** "Transcribe to [English ▾]" — language lives with the Transcribe intent,
 *  the only place it means anything. Shared by link + upload modes. */
const LanguageRow: React.FC<LanguageRowProps> = ({ value, onChange, disabled }) => (
  <div className="flex min-h-11 items-center justify-between gap-3">
    <label htmlFor="language" className="text-[15px] font-medium text-slate-700 dark:text-slate-200">
      Transcribe to
    </label>
    <select
      id="language"
      title="Target Language"
      value={value}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value)}
      className="min-h-11 w-40 shrink-0 rounded-xl border border-slate-300 bg-slate-50 py-2 pl-3 pr-8 text-sm text-slate-700 transition-shadow focus:border-orange-500 focus:outline-none focus:ring-orange-500 disabled:opacity-50 dark:border-slate-600 dark:bg-slate-700 dark:text-white"
    >
      {SUPPORTED_LANGUAGES.map((lang) => (
        <option key={lang.code} value={lang.name}>
          {lang.name}
        </option>
      ))}
    </select>
  </div>
);

export default LanguageRow;
