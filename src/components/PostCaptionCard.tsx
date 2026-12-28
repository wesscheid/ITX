import React, { useState } from 'react';
import { downloadTextFile } from '../utils/fileHelpers';

interface PostCaptionCardProps {
  title?: string;
  caption: string;
  captionAuthor?: string;
  captionDate?: string;
  sourceUrl?: string;
}

// The Post Caption card, shared by the transcription result (ResultCard)
// and the caption-only Get Caption flow (UrlInput, for image-only posts).
const PostCaptionCard: React.FC<PostCaptionCardProps> = ({ title, caption, captionAuthor, captionDate, sourceUrl }) => {
  const [captionCopied, setCaptionCopied] = useState(false);

  const captionNote = () => {
    const lines = [`# ${title || 'Post caption'}`];
    if (captionAuthor) lines.push(`Author: ${captionAuthor}`);
    if (captionDate) lines.push(`Date: ${new Date(captionDate).toLocaleDateString()}`);
    if (sourceUrl) lines.push(`Source: ${sourceUrl}`);
    lines.push('', caption || '');
    return lines.join('\n');
  };

  const handleCopyCaption = async () => {
    try {
      await navigator.clipboard.writeText(captionNote());
      setCaptionCopied(true);
      setTimeout(() => setCaptionCopied(false), 2000);
    } catch (err) {
      console.error('Failed to copy caption', err);
    }
  };

  return (
    <div className="p-6">
      <div className="flex items-center justify-between mb-3">
        <h3 className="text-sm font-bold text-orange-500 dark:text-orange-400 uppercase tracking-wider">
          Post Caption
        </h3>
        <div className="flex gap-2">
          <button
            type="button"
            onClick={handleCopyCaption}
            className="text-xs px-3 min-h-11 rounded-md border border-slate-200 dark:border-slate-600 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors"
          >
            {captionCopied ? 'Copied!' : 'Copy caption'}
          </button>
          <button
            type="button"
            onClick={() => downloadTextFile(captionNote(), `${(title || 'post').replace(/[^a-z0-9]/gi, '_').toLowerCase()}-caption.md`)}
            className="text-xs px-3 min-h-11 rounded-md bg-orange-600 hover:bg-orange-700 text-white transition-colors"
          >
            Download note
          </button>
        </div>
      </div>
      {(captionAuthor || captionDate) && (
        <p className="text-xs text-slate-500 dark:text-slate-400 mb-2">
          {[captionAuthor, captionDate ? new Date(captionDate).toLocaleDateString() : '']
            .filter(Boolean).join(' · ')}
        </p>
      )}
      <div className="bg-orange-50/50 dark:bg-slate-900 rounded-lg p-4 max-h-80 overflow-y-auto custom-scrollbar border border-orange-100 dark:border-slate-800 text-slate-700 dark:text-slate-300 whitespace-pre-wrap leading-relaxed">
        {caption}
      </div>
    </div>
  );
};

export default PostCaptionCard;
