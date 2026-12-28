import React, { useCallback, useState } from 'react';

interface FileUploadProps {
  /** Choosing a file no longer starts work — the one Transcribe button does. */
  onFileSelect: (file: File) => void;
  file: File | null;
  onClear: () => void;
  disabled: boolean;
}

const FileUpload: React.FC<FileUploadProps> = ({ onFileSelect, file, onClear, disabled }) => {
  const [isDragging, setIsDragging] = useState(false);

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    if (!disabled) setIsDragging(true);
  }, [disabled]);

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
  }, []);

  const handleDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
    if (disabled) return;

    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      const file = e.dataTransfer.files[0];
      // Accept video OR audio files (since manual download might give .mp3)
      if (file.type.startsWith('video/') || file.type.startsWith('audio/')) {
        onFileSelect(file);
      } else {
        alert("Please upload a valid video or audio file.");
      }
    }
  }, [disabled, onFileSelect]);

  const handleFileInput = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files.length > 0) {
      onFileSelect(e.target.files[0]);
    }
  }, [onFileSelect]);

  return (
    <div
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      className={`
        relative border-2 border-dashed rounded-xl p-8 text-center transition-all duration-300 ease-in-out
        ${isDragging 
          ? 'border-orange-500 bg-orange-50 dark:bg-slate-700 scale-[1.02]' 
          : 'border-slate-300 dark:border-slate-600 hover:border-orange-400 dark:hover:border-orange-400 bg-white dark:bg-slate-800'
        }
        ${disabled ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer'}
      `}
    >
      <input
        type="file"
        accept="video/*,audio/*"
        onChange={handleFileInput}
        onClick={(e) => { (e.target as HTMLInputElement).value = ''; }}
        disabled={disabled}
        className="absolute inset-0 w-full h-full opacity-0 cursor-pointer disabled:cursor-not-allowed"
      />
      
      {file ? (
        <div className="flex flex-col items-center justify-center space-y-2">
          <p className="max-w-full truncate text-base font-semibold text-slate-700 dark:text-slate-200">{file.name}</p>
          <p className="text-sm text-slate-400 dark:text-slate-500">
            {(file.size / (1024 * 1024)).toFixed(2)} MB — tap to choose a different file
          </p>
          <button
            type="button"
            onClick={(e) => { e.preventDefault(); onClear(); }}
            disabled={disabled}
            className="relative z-10 flex min-h-11 items-center rounded-full px-4 text-sm font-semibold text-red-500 transition-colors hover:bg-red-50 disabled:opacity-50 dark:hover:bg-red-900/20"
          >
            Remove file
          </button>
        </div>
      ) : (
      <div className="flex flex-col items-center justify-center space-y-3">
        <div className={`p-4 rounded-full ${isDragging ? 'bg-orange-100 dark:bg-slate-600' : 'bg-slate-100 dark:bg-slate-700'} transition-colors`}>
          <svg xmlns="http://www.w3.org/2000/svg" className="h-8 w-8 text-orange-600 dark:text-orange-400" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M7 16a4 4 0 01-.88-7.903A5 5 0 1115.9 6L16 6a5 5 0 011 9.9M15 13l-3-3m0 0l-3 3m3-3v12" />
          </svg>
        </div>
        <div>
          <p className="text-lg font-medium text-slate-700 dark:text-slate-200">
            {isDragging ? 'Drop file here' : 'Click or drag file to upload'}
          </p>
          <p className="text-sm text-slate-400 dark:text-slate-500 mt-1">
            Supports MP4, MOV, MP3, WAV (Max 3MB — larger media via a link)
          </p>
        </div>
      </div>
      )}
    </div>
  );
};

export default FileUpload;