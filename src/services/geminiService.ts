import { ProcessingResult } from "../types";
import { DownloaderError } from "./videoDownloaderService";

// Upload transcription runs server-side (v0.1.35). The browser previously
// called Gemini directly with a bundled API key, shipping the key to every
// visitor; now the file goes to /api/transcribe-upload and the server key
// never leaves the server.
export const translateVideo = async (
  base64Data: string,
  mimeType: string,
  targetLanguage: string
): Promise<ProcessingResult> => {
  const response = await fetch('/api/transcribe-upload', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ base64Data, mimeType, targetLanguage }),
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok || !payload?.data) {
    throw new DownloaderError(
      payload?.error || `Upload transcription failed (HTTP ${response.status})`,
      'UPLOAD_TRANSCRIBE_ERROR'
    );
  }
  return {
    title: payload.data.title,
    originalText: payload.data.originalText,
    translatedText: payload.data.translatedText,
    language: targetLanguage,
  };
};

export const translateVideoStream = async (
  file: File | Blob,
  mimeType: string,
  targetLanguage: string
): Promise<ProcessingResult> => {
  const base64Data = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve((reader.result as string).split(',')[1] || '');
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
  return translateVideo(base64Data, mimeType, targetLanguage);
};

/**
 * NEW: Calls the backend to handle the full byte-transfer pipeline.
 * Uses NDJSON streaming to provide real-time progress updates.
 */
export const transcribeUrl = async (
  url: string,
  targetLanguage: string,
  onProgress?: (progress: number, message: string, log?: string) => void
): Promise<ProcessingResult> => {
  const response = await fetch('/api/transcribe', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ url, targetLanguage }),
  });

  if (!response.ok) {
    try {
      const error = await response.json();
      throw new DownloaderError(error.error || 'Failed to transcribe video', error.code || 'HTTP_ERROR', error.details);
    } catch (e) {
      if (e instanceof DownloaderError) throw e;
      throw new DownloaderError(`Server error: ${response.status} ${response.statusText}`, 'HTTP_ERROR');
    }
  }

  if (!response.body) {
    throw new DownloaderError('No response body received', 'EMPTY_RESPONSE');
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let finalResult: ProcessingResult | null = null;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true });
    
    // Process full lines (NDJSON)
    const lines = buffer.split('\n');
    // Keep the last partial line in the buffer
    buffer = lines.pop() || '';

    for (const line of lines) {
      if (!line.trim()) continue;
      
      try {
        const msg = JSON.parse(line);
        
        switch (msg.type) {
          case 'log':
            if (onProgress) {
              onProgress(-1, '', msg.message);
            }
            break;

          case 'progress':
            if (onProgress) {
              onProgress(msg.value, 'Downloading media...');
            }
            break;
            
          case 'status':
            if (onProgress) {
              // Usually 100% when status is sent
              onProgress(100, msg.message);
            }
            break;
            
          case 'result':
            finalResult = {
              ...msg.data,
              language: targetLanguage
            };
            break;
            
          case 'error':
            throw new DownloaderError(
              msg.data?.message || msg.data?.error || 'Unknown server error',
              'RESOLVER_CONNECTION_ERROR',
              msg.data?.details || msg.data?.message
            );
        }
      } catch (e) {
        if (e instanceof SyntaxError) {
           console.warn('Failed to parse stream line:', line);
           continue;
        }
        throw e;
      }
    }
  }

  if (!finalResult) {
    throw new Error('Stream ended without a result');
  }

  return finalResult;
};