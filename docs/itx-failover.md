# ITX failover routing (v0.1.30)

## Routes

### `/api/transcribe` — the only routed endpoint

1. **YouTube → Gemini direct.** `youtube.com` / `youtu.be` URLs are sent to
   Gemini (`gemini-2.5-flash`) as a `fileData` part (`fileUri` = the URL).
   No yt-dlp, no cookies, no PO token, no download. Limits (Google docs):
   public videos only (not private/unlisted), 8h of YouTube video/day,
   1 video per request. On a rejection for one of those reasons, fall back
   to the yt-dlp path below. Other Gemini errors (5xx, auth) surface as-is.
2. **TrigKey worker (primary for yt-dlp).** On Vercel only, the router
   health-checks `ITX_WORKER_URL/api/health` (4s timeout, 30s cache) and,
   if healthy, proxies the NDJSON stream to the worker.
3. **Local Vercel yt-dlp (fallback 2, short jobs).** Same flags everywhere
   now: `--retries 10 --fragment-retries 10 --socket-timeout 30`, YouTube
   `player_client=web,ios` + PO token on resolve/download/transcribe.
   `/api/download` remuxes to mp4 instead of always re-encoding to H.264.
4. **Render worker (fallback 3).** Only if the local download produced
   nothing (or yt-dlp is missing) *and* Gemini has not started. Caveat:
   Render free wakes in ~1 min, and the Vercel function itself caps at
   60s, so a cold Render attempt from Vercel may be cut off by Vercel —
   it is best-effort. A warm Render worker answers fast.

`/api/resolve` and `/api/download` are **not** routed — they stay local on
whichever host serves them (short, single-shot calls). Routing them is a
future step if needed.

## The failover rule

Each transcribe gets a job ID (`itx_<base36 time>_<random>`, sent as
`x-itx-job-id` and as the first NDJSON line, `{type:'job'}`). A job is
**never retried after Gemini has started**: the proxy holds back remote
`error` lines and only forwards them once a `status`/`result` line (Gemini
started) has been seen, or the stream ends. If the remote fails before
that, the router moves to the next option and the frontend only ever sees
progress `log` lines for the failed attempt.

## Env vars

| Where | Var | Value |
|---|---|---|
| Vercel | `ITX_WORKER_URL` | `https://itx-worker.was80.me` (Cloudflare Tunnel URL; empty = no worker routing) |
| Vercel | `RENDER_WORKER_URL` | Render service URL, e.g. `https://itx-worker.onrender.com` (empty = no Render fallback) |
| Vercel | `WORKER_SHARED_SECRET` | Same secret as on the workers (empty = worker calls go without it) |
| Vercel | `ITX_WORKER_MODE` | **Do not set** — Vercel is the router, not a worker |
| TrigKey / Render | `ITX_WORKER_MODE` | `true` |
| TrigKey / Render | `WORKER_SHARED_SECRET` | Same secret as Vercel |
| TrigKey / Render | `GEMINI_API_KEY` | Same key as Vercel |
| TrigKey / Render | `FIREBASE_SERVICE_ACCOUNT` | Same single-line JSON as Vercel (shared cookies doc) |

Worker auth: when `ITX_WORKER_MODE=true` and a secret is set, `/api/*`
(except `/api/health`) requires header `x-itx-worker-secret` or a localhost
caller. If the secret is unset on either side, that side does not enforce /
does not send it — so a mismatch fails closed to the next fallback instead
of failing the job outright.

## Testing

```sh
# Router health (Vercel): expect remoteWorkersConfigured + workerMode:false
curl https://itx.was80.me/api/health
# Worker health (TrigKey, on the box): expect workerMode:true
curl http://localhost:10000/api/health
# Worker health (public, via tunnel): same, over https://itx-worker.was80.me/api/health
# YouTube direct (public video): watch the NDJSON — first lines should be
# job + "Sending YouTube URL direct to Gemini..." with no yt-dlp log lines.
curl -N -X POST https://itx.was80.me/api/transcribe \
  -H 'Content-Type: application/json' \
  -d '{"url":"https://www.youtube.com/watch?v=<public-id>","targetLanguage":"English"}'
# Non-YouTube: first lines should show the worker being tried (or the local
# downloader, if ITX_WORKER_URL is unset).
```

## Transcription history (v0.1.31)

Completed transcriptions are written to Firestore `transcriptions/{jobId}`
(source URL, title, platform, host/route, model, status, original/translated
text). The host that completes the job writes the record, so Vercel-direct,
Vercel-local, TrigKey, and Render completions all land in the same history.
Final failures are logged with `status:"error"`.

History reads/deletes (`GET/DELETE /api/history[/:id]`) require header
`x-itx-history-token` matching `ITX_HISTORY_TOKEN`; without Firebase or the
token they return 503. Set `FIREBASE_SERVICE_ACCOUNT` and
`ITX_HISTORY_TOKEN` on Vercel and on workers. The History tab stores the
token in browser localStorage only.

TrigKey backup mirror: `node scripts/export-history.cjs` exports Firestore
history to `ITX_HISTORY_BACKUP_DIR` (default `E:\iCloudDrive\ITX History` on
Windows) as Markdown + JSON, one pair per transcription under `YYYY-MM/`.
