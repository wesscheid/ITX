/** What the user wants from a link — the one mode choice on the main page. */
export type Intent = 'transcribe' | 'caption' | 'download';

export enum AppStatus {
  IDLE = 'IDLE',
  DOWNLOADING = 'DOWNLOADING',
  PROCESSING = 'PROCESSING',
  SUCCESS = 'SUCCESS',
  ERROR = 'ERROR'
}

export interface ProcessingResult {
  title: string;
  originalText: string;
  translatedText: string;
  language: string;
  sourceUrl?: string;
  caption?: string;
  captionAuthor?: string;
  captionDate?: string;
  videoUrl?: string;
  videoBlob?: Blob;
}

export interface LanguageOption {
  code: string;
  name: string;
}

export interface LogEntry {
  /** Epoch ms when the line arrived (stamped on receipt, not at render). */
  t: number;
  text: string;
}

export interface ProcessingProgress {
  stage: 'downloading' | 'processing' | 'transcribing' | 'complete';
  percentage: number;
  message: string;
  logs?: LogEntry[];
  /** Epoch ms when the current job started; drives elapsed readouts. */
  startedAt?: number;
}

export interface FileValidationResult {
  isValid: boolean;
  error?: string;
}

export const SUPPORTED_LANGUAGES: LanguageOption[] = [
  { code: 'en', name: 'English' },
  { code: 'es', name: 'Spanish' },
  { code: 'fr', name: 'French' },
  { code: 'de', name: 'German' },
  { code: 'it', name: 'Italian' },
  { code: 'pt', name: 'Portuguese' },
  { code: 'zh', name: 'Chinese (Simplified)' },
  { code: 'ja', name: 'Japanese' },
  { code: 'ko', name: 'Korean' },
  { code: 'ru', name: 'Russian' },
  { code: 'ar', name: 'Arabic' },
  { code: 'hi', name: 'Hindi' },
];