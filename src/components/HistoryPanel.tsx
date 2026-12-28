import React, { useCallback, useEffect, useState } from 'react';
import { downloadTextFile } from '../utils/fileHelpers';

interface HistoryItem {
  id: string;
  title?: string;
  sourceUrl?: string;
  platform?: string;
  createdAt?: string | null;
  host?: string;
  route?: string;
  status?: string;
  targetLanguage?: string;
  originalText?: string;
  translatedText?: string;
  transcript?: string;
  caption?: string;
  captionAuthor?: string;
  captionDate?: string;
  error?: string | null;
  segments?: Array<{ start?: number; end?: number; text?: string }>;
}

const TOKEN_KEY = 'itx-history-token';

function srtTime(seconds: number) {
  const ms = Math.max(0, Math.round(seconds * 1000));
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  const milli = ms % 1000;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(milli).padStart(3, '0')}`;
}

const HistoryPanel: React.FC = () => {
  const [token, setToken] = useState(() => localStorage.getItem(TOKEN_KEY) || '');
  const [items, setItems] = useState<HistoryItem[]>([]);
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<HistoryItem | null>(null);
  const [message, setMessage] = useState('');
  const [loading, setLoading] = useState(false);

  const load = useCallback(async (q = query) => {
    if (!token) { setMessage('Enter your history token to load saved transcriptions.'); return; }
    setLoading(true);
    try {
      const r = await fetch(`/api/history?q=${encodeURIComponent(q)}`, {
        headers: { 'x-itx-history-token': token },
      });
      const data = await r.json();
      if (!r.ok) throw new Error(data.error || `History request failed (${r.status})`);
      localStorage.setItem(TOKEN_KEY, token);
      // Client-side guard mirroring the API filter: error entries
      // (no transcript/caption content) never show in History.
      const visible = (data.items || []).filter((i: HistoryItem) => {
        const hasContent = [i.transcript, i.originalText, i.translatedText, i.caption]
          .some((v) => typeof v === 'string' && v.trim().length > 0);
        return hasContent || (i.status !== 'error' && !i.error);
      });
      setItems(visible);
      setMessage(visible.length ? '' : 'No saved transcriptions yet.');
    } catch (e: any) {
      setMessage(e.message || 'Could not load history.');
    } finally { setLoading(false); }
  }, [query, token]);

  useEffect(() => { if (token) void load(''); }, []); // initial load only

  const remove = async (item: HistoryItem) => {
    if (!window.confirm(`Delete “${item.title || item.id}” from history?`)) return;
    const r = await fetch(`/api/history/${encodeURIComponent(item.id)}`, {
      method: 'DELETE', headers: { 'x-itx-history-token': token },
    });
    if (r.ok) {
      setItems((prev) => prev.filter((i) => i.id !== item.id));
      if (selected?.id === item.id) setSelected(null);
    } else setMessage('Delete failed.');
  };

  const textFor = (item: HistoryItem) => item.translatedText || item.transcript || item.originalText || '';
  const fileBase = (item: HistoryItem) => (item.title || item.id).replace(/[^a-z0-9]/gi, '_').toLowerCase();

  return (
    <div className="space-y-4 text-left">
      <div className="flex flex-col sm:flex-row gap-2">
        <input type="password" value={token} onChange={(e) => setToken(e.target.value)}
          placeholder="History token" autoComplete="current-password"
          className="flex-1 rounded-lg border border-slate-300 dark:border-slate-600 bg-slate-50 dark:bg-slate-700 px-3 py-2 dark:text-white" />
        <button onClick={() => void load()} className="px-4 py-2 rounded-lg bg-orange-600 text-white hover:bg-orange-700">
          {loading ? 'Loading…' : 'Load history'}
        </button>
      </div>
      <input value={query} onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter') void load(); }}
        placeholder="Search title, source, platform, or transcript…"
        className="w-full rounded-lg border border-slate-300 dark:border-slate-600 bg-slate-50 dark:bg-slate-700 px-3 py-2 dark:text-white" />
      {message && <p className="text-sm text-slate-500 dark:text-slate-400">{message}</p>}
      <div className="space-y-2 max-h-96 overflow-y-auto">
        {items.map((item) => (
          <div key={item.id} className="rounded-lg border border-slate-200 dark:border-slate-700 p-3">
            <button className="w-full text-left" onClick={() => setSelected(item)}>
              <span className="font-medium text-slate-800 dark:text-slate-100">{item.title || 'Untitled transcription'}</span>
              <span className="block text-xs text-slate-500 dark:text-slate-400">
                {[item.platform, item.host, item.route, item.status,
                  item.createdAt ? new Date(item.createdAt).toLocaleString() : '']
                  .filter(Boolean).join(' · ')}
              </span>
              {item.sourceUrl && <span className="block text-xs text-orange-600 truncate">{item.sourceUrl}</span>}
            </button>
          </div>
        ))}
      </div>
      {selected && (
        <div className="rounded-lg border border-slate-200 dark:border-slate-700 p-4 space-y-3">
          <h3 className="font-semibold text-slate-800 dark:text-slate-100">{selected.title || 'Transcription'}</h3>
          {selected.error && <p className="text-sm text-red-600">{selected.error}</p>}
          <pre className="whitespace-pre-wrap max-h-80 overflow-y-auto rounded bg-slate-50 dark:bg-slate-900 p-3 text-sm text-slate-700 dark:text-slate-300">
            {textFor(selected) || '(no transcript text)'}
          </pre>
          {selected.caption && (
            <div>
              <h4 className="text-sm font-bold text-orange-500 dark:text-orange-400 uppercase tracking-wider mb-2">
                Post Caption{selected.captionAuthor ? ` — ${selected.captionAuthor}` : ''}
              </h4>
              <pre className="whitespace-pre-wrap max-h-80 overflow-y-auto rounded bg-orange-50/50 dark:bg-slate-900 p-3 text-sm text-slate-700 dark:text-slate-300">
                {selected.caption}
              </pre>
            </div>
          )}
          <div className="flex flex-wrap gap-2">
            <button className="px-3 py-1.5 rounded bg-slate-600 text-white"
              onClick={() => void navigator.clipboard.writeText(textFor(selected))}>Copy</button>
            <button className="px-3 py-1.5 rounded bg-slate-600 text-white"
              onClick={() => downloadTextFile(textFor(selected), `${fileBase(selected)}.txt`)}>Download .txt</button>
            {selected.caption && (
              <button className="px-3 py-1.5 rounded bg-orange-600 text-white"
                onClick={() => downloadTextFile(
                  [`# ${selected.title || 'Post caption'}`,
                   selected.captionAuthor ? `Author: ${selected.captionAuthor}` : '',
                   selected.sourceUrl ? `Source: ${selected.sourceUrl}` : '',
                   '', selected.caption].filter(Boolean).join('\n'),
                  `${fileBase(selected)}-caption.md`)}>Download caption note</button>
            )}
            {!!selected.segments?.length && (
              <button className="px-3 py-1.5 rounded bg-slate-600 text-white" onClick={() => {
                const srt = selected.segments!.map((seg, i) =>
                  `${i + 1}\n${srtTime(seg.start || 0)} --> ${srtTime(seg.end || seg.start || 0)}\n${seg.text || ''}\n`).join('\n');
                downloadTextFile(srt, `${fileBase(selected)}.srt`);
              }}>Download .srt</button>
            )}
            <button className="px-3 py-1.5 rounded bg-red-600 text-white" onClick={() => void remove(selected)}>Delete</button>
          </div>
        </div>
      )}
    </div>
  );
};

export default HistoryPanel;
