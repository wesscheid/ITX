// backend/server.js
const path = require("path");
const os = require("os");
const fs = require("fs");

// Add Deno and Binaries to PATH if they exist (CRITICAL for YouTube on Vercel/Render)
const binPath = path.join(__dirname, "bin");
const localDenoPath = path.join(binPath, "deno", "bin");
const homeDenoPath = path.join(os.homedir(), ".deno", "bin");

// Prioritize our bundled bin directory (for ffmpeg and yt-dlp)
process.env.PATH = `${binPath}${path.delimiter}${process.env.PATH}`;

if (fs.existsSync(localDenoPath)) {
  process.env.PATH = `${localDenoPath}${path.delimiter}${process.env.PATH}`;
  console.log("🦕 Local Deno added to PATH");
} else if (fs.existsSync(homeDenoPath)) {
  process.env.PATH = `${homeDenoPath}${path.delimiter}${process.env.PATH}`;
  console.log("🦕 Home Deno added to PATH");
}

// Load environment variables from .env and .env.local
const envPath = path.join(__dirname, "../.env");
const envLocalPath = path.join(__dirname, "../.env.local");

if (fs.existsSync(envLocalPath)) {
  require("dotenv").config({ path: envLocalPath });
  console.log("📝 Loaded environment from .env.local");
} else if (fs.existsSync(envPath)) {
  require("dotenv").config({ path: envPath });
  console.log("📝 Loaded environment from .env");
}

const express = require("express");
const cors = require("cors");
const { spawn, execFileSync } = require("child_process");
const dns = require("dns").promises;
const net = require("net");
const { GoogleGenAI, Type } = require("@google/genai");
const admin = require("firebase-admin");
const crypto = require("crypto");

const app = express();
const PORT = process.env.PORT || 10000;

// Initialize Firebase
if (process.env.FIREBASE_SERVICE_ACCOUNT) {
  try {
    const rawAccount = process.env.FIREBASE_SERVICE_ACCOUNT.trim();
    // Support both single-line and multi-line JSON
    const serviceAccount = JSON.parse(rawAccount);
    if (!admin.apps.length) {
      admin.initializeApp({
        credential: admin.credential.cert(serviceAccount)
      });
      console.log("🔥 Firebase Admin initialized");
    }
  } catch (e) {
    console.error("❌ Failed to initialize Firebase:", e.message);
  }
} else {
  console.log("⚠️ FIREBASE_SERVICE_ACCOUNT not found, skipping persistence");
}

const db = admin.apps.length > 0 ? admin.firestore() : null;

// Initialize Gemini. Server-only: the key must never reach the browser
// bundle (no VITE_-prefixed reference anywhere in src/ or vite.config).
// VITE_API_KEY is still read here, server-side only, so existing Vercel
// env config keeps working until it is renamed to GEMINI_API_KEY and the
// VITE_ variable is deleted from the Vercel project.
const apiKey = process.env.GEMINI_API_KEY || process.env.API_KEY || process.env.VITE_API_KEY;
if (!apiKey) {
  console.error("❌ CRITICAL: No Gemini API Key found in environment variables!");
} else {
  console.log("✅ Gemini API Key detected");
}

const genAI = new GoogleGenAI({ apiKey });

// ---------- Shared yt-dlp / Gemini-direct helpers (v0.1.30) ----------
const YTDLP_COMMON_ARGS = ["--retries", "10", "--fragment-retries", "10", "--socket-timeout", "30"];
const YTDLP_UA_CHROME = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36";
const YTDLP_UA_IOS = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";

function isYouTubeUrl(u) {
  const s = String(u || "").toLowerCase();
  return s.includes("youtube.com") || s.includes("youtu.be");
}

// One YouTube extractor-args string, shared by resolve/download/transcribe.
// Returns the player_client + PO token args; "" for non-YouTube URLs (yt-dlp
// ignores youtube args on other extractors, so omit them there).
function youtubeExtractorArgs() {
  let args = "youtube:player_client=web,ios";
  const poToken = getPoToken("ios");
  if (poToken) args += `;po_token=ios+${poToken}`;
  return args;
}

const GEMINI_RESULT_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    originalText: { type: Type.STRING },
    translatedText: { type: Type.STRING },
    title: { type: Type.STRING },
  },
  required: ["originalText", "translatedText", "title"],
};

async function transcribeWithGeminiParts(parts, prompt) {
  const response = await genAI.models.generateContent({
    model: "gemini-2.5-flash",
    contents: [{ role: "user", parts: [...parts, { text: prompt }] }],
    config: { responseMimeType: "application/json", responseSchema: GEMINI_RESULT_SCHEMA },
  });
  const rawText = response.text;
  if (!rawText) throw new Error("Gemini returned no text");
  try {
    return JSON.parse(rawText);
  } catch (e) {
    e.rawText = rawText;
    throw e;
  }
}

// YouTube direct-to-Gemini: no yt-dlp, no cookies, no PO token, no download.
// Gemini fetches the video itself. Limits (Google docs): public videos only
// (not private/unlisted), 8h of YouTube video/day, 1 video per request.
async function transcribeYouTubeDirect(url, prompt) {
  return transcribeWithGeminiParts([{ fileData: { fileUri: url } }], prompt);
}

// True when a Gemini direct-YouTube failure is one of the documented
// rejections worth falling back to yt-dlp for (private/unlisted, not public,
// bad/unsupported URL, daily YouTube quota). Other errors (5xx, auth, bad
// API key) are surfaced as-is instead of burning a yt-dlp attempt.
function isGeminiYouTubeRejection(err) {
  const m = String((err && err.message) || err || "").toLowerCase();
  return /400|invalid argument|private|unlisted|not public|only public|permission|forbidden|not found|unavailable|daily|8 hours|quota|429/.test(m);
}

// ---------- Worker failover router (v0.1.30) ----------
// This same server.js runs on Vercel (router), on the TrigKey worker and on
// the Render backup. Only the Vercel instance routes: it tries the TrigKey
// worker first, falls back to its own local yt-dlp path for short jobs, and
// the local path tries the Render worker only if it fails before Gemini
// starts. Workers (ITX_WORKER_MODE=true) never route onwards.
// Env (Vercel only): ITX_WORKER_URL, RENDER_WORKER_URL, WORKER_SHARED_SECRET.
// Env (workers only): ITX_WORKER_MODE=true, WORKER_SHARED_SECRET, GEMINI_API_KEY.
const ITX_WORKER_URL = (process.env.ITX_WORKER_URL || "").replace(/\/$/, "");
const RENDER_WORKER_URL = (process.env.RENDER_WORKER_URL || "").replace(/\/$/, "");
const WORKER_SHARED_SECRET = process.env.WORKER_SHARED_SECRET || "";
const IS_WORKER_MODE = process.env.ITX_WORKER_MODE === "true";
// Friendly host name for verbose logs, so it's clear which instance handled
// a request: Vercel (router), TrigKey (primary worker), Render (backup).
const HOST_LABEL = process.env.ITX_HOST_LABEL || (IS_WORKER_MODE ? "Worker" : process.env.VERCEL ? "Vercel" : "Local");
const WORKER_HEALTH_TIMEOUT_MS = 10000;
let workerHealthCache = { ok: false, at: 0 };

async function checkWorkerHealth(baseUrl) {
  const now = Date.now();
  if (now - workerHealthCache.at < 30000) return workerHealthCache.ok;
  let ok = false;
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), WORKER_HEALTH_TIMEOUT_MS);
    const r = await fetch(`${baseUrl}/api/health`, { signal: ctrl.signal });
    clearTimeout(t);
    ok = r.ok;
  } catch (e) {
    ok = false;
  }
  workerHealthCache = { ok, at: now };
  console.log(`🔍 [${HOST_LABEL}] Worker health check: ${ok ? "ok" : "unreachable"}`);
  return ok;
}

// Proxy one /api/transcribe call to a remote worker, forwarding its NDJSON
// stream to the client. Returns { handled } — handled=true means the remote
// stream finished (result, or an error after Gemini started) and res is
// already ended. handled=false means nothing Gemini-side started (or nothing
// was received): the caller may fail over. Remote 'error' lines are held back
// until we know we will not fail over, so the frontend never sees an error
// for an attempt that is about to be retried elsewhere.
async function tryRemoteTranscribe(baseUrl, label, jobId, url, targetLanguage, res, captionPromise) {
  const headers = { "Content-Type": "application/json", "x-itx-job-id": jobId };
  if (WORKER_SHARED_SECRET) headers["x-itx-worker-secret"] = WORKER_SHARED_SECRET;
  res.write(JSON.stringify({ type: "log", message: `[${HOST_LABEL}] Routing to ${label} worker…` }) + "\n");
  let remote;
  try {
    remote = await fetch(`${baseUrl}/api/transcribe`, {
      method: "POST",
      headers,
      body: JSON.stringify({ url, targetLanguage }),
    });
  } catch (e) {
    console.error(`❌ [${label}] Worker unreachable:`, e.message);
    res.write(JSON.stringify({ type: "log", message: `[${label}] Worker unreachable (${e.message}), trying next option…` }) + "\n");
    return { handled: false };
  }
  if (!remote.ok || !remote.body) {
    console.error(`❌ [${label}] Worker returned HTTP ${remote.status}`);
    res.write(JSON.stringify({ type: "log", message: `[${label}] Worker returned HTTP ${remote.status}, trying next option…` }) + "\n");
    return { handled: false };
  }
  let buf = "";
  let geminiStarted = false;
  let gotResult = false;
  let heldErrorLine = null;
  const handleLine = async (line) => {
    if (!line.trim()) return;
    let msg = null;
    try { msg = JSON.parse(line); } catch { /* forward unparsable lines as-is */ }
    if (msg && msg.type === "error") { heldErrorLine = line; return; }
    if (msg && (msg.type === "status" || msg.type === "result")) geminiStarted = true;
    if (msg && msg.type === "result") {
      gotResult = true;
      // Router-level caption: attach even if the worker predates the
      // caption feature, so the result + history always carry it.
      if (captionPromise && msg.data && !msg.data.caption) {
        const captionMeta = await captionPromise;
        if (captionMeta && captionMeta.caption) {
          msg.data = { ...msg.data, ...captionMeta, sourceUrl: url };
          await saveCaptionToHistory(jobId, captionMeta);
          res.write(JSON.stringify(msg) + "\n");
          return;
        }
      }
    }
    res.write(line + "\n");
  };
  try {
    for await (const chunk of remote.body) {
      buf += Buffer.from(chunk).toString("utf8");
      const lines = buf.split("\n");
      buf = lines.pop() || "";
      for (const line of lines) await handleLine(line);
    }
    if (buf.trim()) await handleLine(buf);
  } catch (e) {
    console.error(`❌ [${label}] Worker stream failed:`, e.message);
    if (geminiStarted) {
      res.write(JSON.stringify({ type: "error", data: { message: `[${label}] Worker stream failed after Gemini started: ${e.message}` } }) + "\n");
      res.end();
      return { handled: true };
    }
    res.write(JSON.stringify({ type: "log", message: `[${label}] Worker stream failed before Gemini started, trying next option…` }) + "\n");
    return { handled: false };
  }
  if (gotResult || geminiStarted) {
    if (heldErrorLine) res.write(heldErrorLine + "\n");
    res.end();
    return { handled: true };
  }
  // Stream ended with no result and Gemini never started: safe to fail over.
  res.write(JSON.stringify({ type: "log", message: `[${label}] Worker finished without a result, trying next option…` }) + "\n");
  return { handled: false };
}

// Simple in-memory cache for metadata
const metadataCache = new Map();
const CACHE_TTL = 10 * 60 * 1000; // 10 minutes

// ---------- Security helpers (v0.1.35) ----------
// Private / reserved / loopback IP check for SSRF defense. Covers IPv4
// special ranges and the IPv6 loopback/ULA/link-local/documentation ranges,
// plus IPv4-mapped IPv6.
function isPrivateIp(ip) {
  if (!ip) return true;
  let addr = String(ip).trim().toLowerCase();
  if (addr.startsWith("::ffff:")) addr = addr.slice(7);
  if (net.isIPv4(addr)) {
    const [a, b] = addr.split(".").map(Number);
    return (
      a === 0 || a === 10 || a === 127 ||
      (a === 100 && b >= 64 && b <= 127) || // CGNAT 100.64/10
      (a === 169 && b === 254) || // link-local / cloud metadata
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 0) || (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19)) || // benchmarking
      (a === 198 && b === 51) || (a === 203 && b === 0) || // TEST-NET
      a >= 224 // multicast + reserved
    );
  }
  if (net.isIPv6(addr)) {
    return (
      addr === "::" || addr === "::1" ||
      addr.startsWith("fc") || addr.startsWith("fd") || // unique-local fc00::/7 (approx)
      addr.startsWith("fe8") || addr.startsWith("fe9") ||
      addr.startsWith("fea") || addr.startsWith("feb") || // link-local fe80::/10
      addr.startsWith("2001:db8") // documentation
    );
  }
  return true; // unparseable: fail closed
}

// Synchronous URL validation: http(s) only, no credentials, no leading-dash
// option injection, no localhost/internal hostnames, no private IP literals.
function validatePublicHttpUrl(input) {
  const raw = String(input || "").trim();
  if (!raw || raw.length > 4096 || /[\s\u0000-\u001f\u007f]/.test(raw)) {
    return { ok: false, error: "Invalid URL" };
  }
  let u;
  try { u = new URL(raw); } catch { return { ok: false, error: "Invalid URL" }; }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    return { ok: false, error: "Only http(s) URLs are supported" };
  }
  if (u.username || u.password) return { ok: false, error: "URLs with credentials are not supported" };
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host || host === "localhost" || host.endsWith(".localhost") ||
      host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".home.arpa")) {
    return { ok: false, error: "Local/internal URLs are not supported" };
  }
  if (net.isIP(host) && isPrivateIp(host)) {
    return { ok: false, error: "Private/local IP URLs are not supported" };
  }
  return { ok: true, url: u.toString() };
}

// Async layer: reject hostnames that resolve to private addresses.
// DNS lookup failure is allowed through (yt-dlp will fail on its own);
// a private answer is a hard reject. Residual: yt-dlp following a public
// host's redirect to a private target cannot be fully prevented here.
async function assertPublicUrl(input) {
  const v = validatePublicHttpUrl(input);
  if (!v.ok) return v;
  const host = new URL(v.url).hostname.replace(/^\[|\]$/g, "");
  if (!net.isIP(host)) {
    try {
      const records = await dns.lookup(host, { all: true });
      if (records.some((r) => isPrivateIp(r.address))) {
        return { ok: false, error: "URL resolves to a private/local address" };
      }
    } catch { /* unresolvable here: let the downloader report it */ }
  }
  return v;
}

// CORS: only Wesley's origins + local dev. No-Origin requests (curl,
// server-to-server worker routing) pass; browsers from other origins
// simply get no Access-Control-Allow-Origin.
const CORS_ORIGINS = new Set([
  "https://itx.was80.me",
  "https://was80.me",
  "http://localhost:3000", "http://localhost:5173", "http://localhost:10000",
  "http://127.0.0.1:3000", "http://127.0.0.1:5173", "http://127.0.0.1:10000",
  ...(process.env.ITX_CORS_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean),
]);
app.use(cors({
  origin(origin, cb) {
    if (!origin || CORS_ORIGINS.has(origin)) return cb(null, true);
    return cb(null, false);
  },
}));

// 5 MB JSON ceiling: the largest legitimate body is a base64 upload
// (3 MiB file ≈ 4 MiB base64) or a cookie export. Vercel functions cap
// request bodies at ~4.5 MB regardless.
app.use(express.json({ limit: "5mb" }));

// Simple in-memory rate limit for expensive endpoints (per IP, per bucket).
// Skipped in worker mode: the worker already requires the shared secret and
// its caller is the Vercel router's shared egress IP.
const rateBuckets = new Map();
function rateLimit(bucket, max, windowMs) {
  return (req, res, next) => {
    if (IS_WORKER_MODE) return next();
    const ip = String(req.get("x-forwarded-for") || req.ip || "unknown").split(",")[0].trim();
    const key = `${bucket}:${ip}`;
    const now = Date.now();
    let entry = rateBuckets.get(key);
    if (!entry || now - entry.start >= windowMs) {
      entry = { start: now, count: 0 };
      rateBuckets.set(key, entry);
    }
    entry.count += 1;
    if (rateBuckets.size > 10000) rateBuckets.clear(); // crude memory bound
    if (entry.count > max) {
      return res.status(429).json({ error: "Too many requests — wait a few minutes and try again." });
    }
    return next();
  };
}

// Top-level Logger for Vercel troubleshooting (never logs bodies/secrets)
app.use((req, res, next) => {
  if (req.path !== '/api/health') {
    console.log(`📡 [${req.method}] ${req.path} - Content-Length: ${req.get("content-length") || 0}`);
  }
  next();
});

// Worker auth (workers only): when ITX_WORKER_MODE=true and a
// WORKER_SHARED_SECRET is set, /api/* except /api/health requires the shared
// secret (header x-itx-worker-secret) or a localhost caller. The Vercel
// router never sets ITX_WORKER_MODE, so its public API is unaffected.
// The secret is never logged.
app.use((req, res, next) => {
  if (!IS_WORKER_MODE || !process.env.WORKER_SHARED_SECRET) return next();
  if (req.path === "/api/health") return next();
  if (!req.path.startsWith("/api/")) return next();
  if (req.get("x-itx-worker-secret") === process.env.WORKER_SHARED_SECRET) return next();
  const remote = req.ip || (req.socket && req.socket.remoteAddress) || "";
  if (remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1") return next();
  return res.status(401).json({ error: "Unauthorized worker request" });
});

// ---------- Firestore Helpers ----------
async function getCookiesFromFirestore(platform) {
  if (!db) return null;
  try {
    const doc = await db.collection("settings").doc("cookies").get();
    if (doc.exists) {
      const data = doc.data();
      return data[platform] || null;
    }
  } catch (e) {
    console.error(`Error fetching ${platform} cookies from Firestore:`, e.message);
  }
  return null;
}

async function saveCookiesToFirestore(platform, cookies) {
  if (!db) return false;
  try {
    await db.collection("settings").doc("cookies").set({
      [platform]: cookies,
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });
    return true;
  } catch (e) {
    console.error(`Error saving ${platform} cookies to Firestore:`, e.message);
    return false;
  }
}


// ---------- Transcription history (Firestore canonical store) ----------
const HISTORY_TOKEN = process.env.ITX_HISTORY_TOKEN || "";

function platformFromUrl(url) {
  try {
    const host = new URL(url).hostname.replace(/^www\./, "").toLowerCase();
    if (host.includes("youtube.com") || host.includes("youtu.be")) return "YouTube";
    if (host.includes("instagram.com")) return "Instagram";
    if (host.includes("tiktok.com")) return "TikTok";
    if (host.includes("x.com") || host.includes("twitter.com")) return "X (Twitter)";
    if (host.includes("facebook.com")) return "Facebook";
    return host;
  } catch { return "Link"; }
}

// Error entries don't belong in history (Wesley, Dec 28 2026): failures
// still show in the verbose log, but only successes/captions persist.
// Content-bearing docs are never treated as errors, even if an error
// string rode along.
function isErrorHistoryEntry(entry) {
  if (!entry) return false;
  const hasContent = [entry.transcript, entry.originalText, entry.translatedText, entry.caption]
    .some((v) => typeof v === "string" && v.trim().length > 0);
  if (hasContent) return false;
  return entry.status === "error" || Boolean(entry.error);
}

async function saveHistory(entry) {
  if (!db || isErrorHistoryEntry(entry)) return false;
  try {
    const id = entry.id || `itx_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    await db.collection("transcriptions").doc(id).set({
      sourceUrl: entry.sourceUrl || "",
      title: entry.title || "Untitled transcription",
      platform: entry.platform || platformFromUrl(entry.sourceUrl),
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      host: HOST_LABEL,
      route: entry.route || "",
      model: entry.model || "gemini-2.5-flash",
      durationSeconds: entry.durationSeconds ?? null,
      status: entry.status || "complete",
      targetLanguage: entry.targetLanguage || "English",
      caption: entry.caption ? String(entry.caption).slice(0, 20000) : "",
      captionAuthor: entry.captionAuthor || "",
      captionDate: entry.captionDate || "",
      originalText: entry.originalText || "",
      translatedText: entry.translatedText || "",
      transcript: entry.translatedText || entry.originalText || "",
      segments: Array.isArray(entry.segments) ? entry.segments.slice(0, 2000) : [],
      error: entry.error ? String(entry.error).slice(0, 2000) : null,
    }, { merge: true });
    return true;
  } catch (e) {
    console.error("History save failed:", e.message);
    return false;
  }
}

// Partial history update: attach caption fields without clobbering the
// worker-saved record (used when the Vercel router fetched the caption
// for a job a remote worker transcribed).
async function saveCaptionToHistory(id, meta) {
  if (!db || !meta || !meta.caption) return false;
  try {
    await db.collection("transcriptions").doc(id).set({
      caption: String(meta.caption).slice(0, 20000),
      captionAuthor: meta.captionAuthor || "",
      captionDate: meta.captionDate || "",
    }, { merge: true });
    return true;
  } catch (e) {
    console.error("Caption history save failed:", e.message);
    return false;
  }
}

// Owner-token auth, shared by History and Settings (cookie updates).
// Same token Wesley already uses in the History tab (x-itx-history-token).
function requireOwnerAuth(req, res, next) {
  if (!HISTORY_TOKEN) {
    return res.status(503).json({ error: "Owner token is not configured on this host" });
  }
  const supplied = String(req.get("x-itx-history-token") || "");
  const a = Buffer.from(supplied);
  const b = Buffer.from(HISTORY_TOKEN);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return res.status(401).json({ error: "Unauthorized — enter your owner/history token in Settings" });
  }
  return next();
}

function requireHistoryAuth(req, res, next) {
  if (!db || !HISTORY_TOKEN) {
    return res.status(503).json({ error: "History is not configured on this host" });
  }
  return requireOwnerAuth(req, res, next);
}

function serializeHistoryDoc(doc) {
  const d = doc.data() || {};
  return {
    id: doc.id,
    ...d,
    createdAt: d.createdAt && d.createdAt.toDate ? d.createdAt.toDate().toISOString() : d.createdAt || null,
  };
}

app.get("/api/history", requireHistoryAuth, async (req, res) => {
  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit || "100", 10) || 100, 1), 200);
    const q = String(req.query.q || "").trim().toLowerCase();
    const snap = await db.collection("transcriptions").orderBy("createdAt", "desc").limit(200).get();
    // Filter out error entries saved before v0.1.40 (docs stay in
    // Firestore, just never shown; new errors aren't saved at all).
    let items = snap.docs.map(serializeHistoryDoc).filter((i) => !isErrorHistoryEntry(i));
    if (q) {
      items = items.filter((i) => [i.title, i.sourceUrl, i.platform, i.transcript, i.originalText, i.caption, i.captionAuthor]
        .join(" ").toLowerCase().includes(q));
    }
    res.json({ items: items.slice(0, limit) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/history/:id", requireHistoryAuth, async (req, res) => {
  try {
    const doc = await db.collection("transcriptions").doc(req.params.id).get();
    if (!doc.exists) return res.status(404).json({ error: "History item not found" });
    res.json({ item: serializeHistoryDoc(doc) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.delete("/api/history/:id", requireHistoryAuth, async (req, res) => {
  try {
    await db.collection("transcriptions").doc(req.params.id).delete();
    res.json({ status: "deleted", id: req.params.id });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ---------- yt-dlp & ffmpeg PATH ----------
const isWin = process.platform === "win32";
const isVercel = !!process.env.VERCEL;
let YTDLP_PATH = path.join(__dirname, "bin", isWin ? "yt-dlp.exe" : "yt-dlp");
let FFMPEG_PATH = path.join(__dirname, "bin", isWin ? "ffmpeg.exe" : "ffmpeg");

// Vercel Serverless Hack: Copy binaries to /tmp to ensure execution permissions
if (isVercel && !isWin) {
  const tmpYtDlp = path.join("/tmp", "yt-dlp");
  const tmpFfmpeg = path.join("/tmp", "ffmpeg");
  
  try {
    if (fs.existsSync(YTDLP_PATH)) {
      let shouldCopy = true;
      if (fs.existsSync(tmpYtDlp)) {
        try {
          const srcStat = fs.statSync(YTDLP_PATH);
          const dstStat = fs.statSync(tmpYtDlp);
          if (srcStat.size === dstStat.size && srcStat.mtimeMs === dstStat.mtimeMs) {
            shouldCopy = false;
          }
        } catch (e) {}
      }
      if (shouldCopy) {
        console.log("📦 Vercel: Copying latest yt-dlp to /tmp...");
        fs.copyFileSync(YTDLP_PATH, tmpYtDlp);
        fs.chmodSync(tmpYtDlp, "755");
      }
    }
    if (fs.existsSync(FFMPEG_PATH)) {
      let shouldCopy = true;
      if (fs.existsSync(tmpFfmpeg)) {
        try {
          const srcStat = fs.statSync(FFMPEG_PATH);
          const dstStat = fs.statSync(tmpFfmpeg);
          if (srcStat.size === dstStat.size && srcStat.mtimeMs === dstStat.mtimeMs) {
            shouldCopy = false;
          }
        } catch (e) {}
      }
      if (shouldCopy) {
        console.log("📦 Vercel: Copying latest ffmpeg to /tmp...");
        fs.copyFileSync(FFMPEG_PATH, tmpFfmpeg);
        fs.chmodSync(tmpFfmpeg, "755");
      }
    }
    
    if (fs.existsSync(tmpYtDlp)) YTDLP_PATH = tmpYtDlp;
    if (fs.existsSync(tmpFfmpeg)) FFMPEG_PATH = tmpFfmpeg;
    
    // Add /tmp to PATH so yt-dlp can find ffmpeg
    process.env.PATH = `/tmp:${process.env.PATH}`;
  } catch (e) {
    console.error("❌ Vercel binary prep failed:", e.message);
  }
}

// ---------- Health ----------
// Cache the yt-dlp version: spawning `yt-dlp --version` (Python startup)
// takes seconds on the TrigKey and made /api/health slower than the
// router's health-check timeout, causing spurious "worker unreachable".
let cachedYtDlpVersion = null;
function getYtDlpVersion() {
  if (cachedYtDlpVersion === null) {
    try {
      cachedYtDlpVersion = execFileSync(YTDLP_PATH, ["--version"], { timeout: 15000 })
        .toString()
        .trim();
    } catch (e) {
      cachedYtDlpVersion = `Error: ${e.message}`;
    }
  }
  return cachedYtDlpVersion;
}

app.get("/api/health", (req, res) => {
  // Trimmed on purpose (v0.1.35): status/version only. No paths, bin
  // listings, env details — and no ?update=true self-update trigger;
  // yt-dlp updates ship with deploys / worker image rebuilds.
  const exists = fs.existsSync(YTDLP_PATH);
  res.json({
    status: "ok",
    ts: Date.now(),
    version: require("../package.json").version,
    ytDlpAvailable: exists,
    ytDlpVersion: exists ? getYtDlpVersion() : "missing",
    workerMode: IS_WORKER_MODE,
    hostLabel: HOST_LABEL,
    remoteWorkersConfigured: Boolean(ITX_WORKER_URL || RENDER_WORKER_URL),
    historyConfigured: Boolean(db && HISTORY_TOKEN),
  });
});

// ---------- Helpers ----------
function safeFileName(base, ext) {
  const s = String(base || "download")
    .replace(/[^a-z0-9_\-]/gi, "_")
    .slice(0, 40);
  return `${s}_${Date.now()}${ext}`;
}

/**
 * Get PO Token for YouTube clients.
 * Prioritizes environment variables.
 */
function getPoToken(client = "ios") {
  if (client === "ios" && process.env.YOUTUBE_PO_TOKEN_IOS) {
    return process.env.YOUTUBE_PO_TOKEN_IOS;
  }
  if (client === "web" && process.env.YOUTUBE_PO_TOKEN_WEB) {
    return process.env.YOUTUBE_PO_TOKEN_WEB;
  }
  // Generic fallback if user just provided one
  return process.env.YOUTUBE_PO_TOKEN || null;
}

// ---------- Cookies Helper ----------
async function getCookiesPath(targetUrl) {
  let rawCookies = null;
  const secretPath = "/etc/secrets/cookies.txt"; // Generic render secret
  
  // 1. Try Firestore First (Persistent)
  if (targetUrl && db) {
    const lowerUrl = targetUrl.toLowerCase();
    let platform = null;
    if (lowerUrl.includes("x.com") || lowerUrl.includes("twitter.com")) platform = "twitter";
    else if (lowerUrl.includes("instagram.com")) platform = "instagram";
    else if (lowerUrl.includes("youtube.com") || lowerUrl.includes("youtu.be")) platform = "youtube";
    else if (lowerUrl.includes("facebook.com") || lowerUrl.includes("fb.watch") || lowerUrl.includes("fb.gg")) platform = "facebook";

    if (platform) {
      console.log(`🔍 Checking Firestore for ${platform} cookies...`);
      rawCookies = await getCookiesFromFirestore(platform);
      if (rawCookies) console.log(`✅ Found ${platform} cookies in Firestore`);
    }
  }

  // 2. Fallback to Local/Env if not in Firestore
  if (!rawCookies && targetUrl) {
    const lowerUrl = targetUrl.toLowerCase();
    
    // X / Twitter
    if (lowerUrl.includes("x.com") || lowerUrl.includes("twitter.com")) {
      const xPath = path.join(__dirname, "../cookies_twitter.txt");
      const xTmpPath = path.join(os.tmpdir(), "cookies_twitter.txt");

      if (fs.existsSync(xTmpPath)) {
        console.log("✅ Found updated cookie file: /tmp/cookies_twitter.txt");
        rawCookies = fs.readFileSync(xTmpPath, "utf8");
      } else if (fs.existsSync(xPath)) {
        console.log("✅ Found bundled cookie file: cookies_twitter.txt");
        rawCookies = fs.readFileSync(xPath, "utf8");
      } else if (process.env.TWITTER_COOKIES) {
        console.log("✅ Using TWITTER_COOKIES env var");
        rawCookies = process.env.TWITTER_COOKIES;
      }
    }
    
    // Instagram
    else if (lowerUrl.includes("instagram.com")) {
      const igPath = path.join(__dirname, "../cookies_instagram.txt");
      const igTmpPath = path.join(os.tmpdir(), "cookies_instagram.txt");
      
      // Prioritize /tmp (user updates) over bundled files
      if (fs.existsSync(igTmpPath)) {
        console.log("✅ Found updated cookie file: /tmp/cookies_instagram.txt");
        rawCookies = fs.readFileSync(igTmpPath, "utf8");
      } else if (fs.existsSync(igPath)) {
        console.log("✅ Found bundled cookie file: cookies_instagram.txt");
        rawCookies = fs.readFileSync(igPath, "utf8");
      } else if (process.env.IG_COOKIES) {
        console.log("✅ Using IG_COOKIES env var");
        rawCookies = process.env.IG_COOKIES;
      }
    }
    
    // YouTube
    else if (lowerUrl.includes("youtube.com") || lowerUrl.includes("youtu.be")) {
      const ytPath = path.join(__dirname, "../cookies_youtube.txt");
      const ytTmpPath = path.join(os.tmpdir(), "cookies_youtube.txt");
      
      // Prioritize /tmp (user updates) over bundled files
      if (fs.existsSync(ytTmpPath)) {
        console.log("✅ Found updated cookie file: /tmp/cookies_youtube.txt");
        rawCookies = fs.readFileSync(ytTmpPath, "utf8");
      } else if (fs.existsSync(ytPath)) {
        console.log("✅ Found bundled cookie file: cookies_youtube.txt");
        rawCookies = fs.readFileSync(ytPath, "utf8");
      } else if (process.env.YOUTUBE_COOKIES) {
        console.log("✅ Using YOUTUBE_COOKIES env var");
        rawCookies = process.env.YOUTUBE_COOKIES;
      }
    }
    
    // Facebook
    else if (lowerUrl.includes("facebook.com") || lowerUrl.includes("fb.watch") || lowerUrl.includes("fb.gg")) {
      const fbPath = path.join(__dirname, "../cookies_facebook.txt");
      const fbTmpPath = path.join(os.tmpdir(), "cookies_facebook.txt");
      
      // Prioritize /tmp (user updates) over bundled files
      if (fs.existsSync(fbTmpPath)) {
        console.log("✅ Found updated cookie file: /tmp/cookies_facebook.txt");
        rawCookies = fs.readFileSync(fbTmpPath, "utf8");
      } else if (fs.existsSync(fbPath)) {
        console.log("✅ Found bundled cookie file: cookies_facebook.txt");
        rawCookies = fs.readFileSync(fbPath, "utf8");
      } else if (process.env.FB_COOKIES) {
        console.log("✅ Using FB_COOKIES env var");
        rawCookies = process.env.FB_COOKIES;
      }
    }
  }

  // Fallbacks if no specific cookie found yet
  if (!rawCookies) {
    // 1. Check Generic Render Secret
    if (fs.existsSync(secretPath)) {
      console.log("✅ Found Render Secret File (Generic)");
      try {
        rawCookies = fs.readFileSync(secretPath, "utf8");
      } catch (e) {
        console.error("❌ Error reading secret file:", e);
      }
    }

    // 2. Generic cookies.txt/.env in root
    if (!rawCookies) {
      const rootCookiesTxt = path.join(__dirname, "../cookies.txt");
      const rootCookiesEnv = path.join(__dirname, "../cookies.env");
      if (fs.existsSync(rootCookiesTxt)) {
        console.log("✅ Using root cookies.txt");
        rawCookies = fs.readFileSync(rootCookiesTxt, "utf8");
      } else if (fs.existsSync(rootCookiesEnv)) {
        console.log("✅ Using root cookies.env");
        rawCookies = fs.readFileSync(rootCookiesEnv, "utf8");
      }
    }
  }

  if (!rawCookies) {
    console.log("ℹ️ No cookies found for this request");
    return null;
  }

  try {
    const trimmed = rawCookies.trim();

    // A. Check if already in Netscape format
    if (trimmed.startsWith("# Netscape") || trimmed.includes("\tTRUE\t")) {
      const tempPath = path.join(os.tmpdir(), `cookies_${Date.now()}.txt`);
      // Ensure header exists
      const content = trimmed.startsWith("# Netscape") 
        ? trimmed 
        : "# Netscape HTTP Cookie File\n" + trimmed;
      fs.writeFileSync(tempPath, content + "\n");
      return tempPath;
    }

    // B. Handle JSON format
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      console.log("🔄 Detecting JSON cookies, converting...");
      try {
        // Handle files with multiple JSON arrays/objects (e.g. concatenated exports)
        // We find all top-level arrays [] or objects {}
        const jsonBlocks = [];
        let depth = 0;
        let start = -1;
        let inString = false;

        for (let i = 0; i < trimmed.length; i++) {
          const char = trimmed[i];
          if (char === '"' && trimmed[i - 1] !== "\\") inString = !inString;
          if (inString) continue;

          if (char === "[" || char === "{") {
            if (depth === 0) start = i;
            depth++;
          } else if (char === "]" || char === "}") {
            depth--;
            if (depth === 0 && start !== -1) {
              jsonBlocks.push(trimmed.slice(start, i + 1));
              start = -1;
            }
          }
        }

        const allCookies = [];
        for (const block of jsonBlocks) {
          try {
            let parsed = JSON.parse(block);
            if (!Array.isArray(parsed) && parsed.cookies) parsed = parsed.cookies;
            if (Array.isArray(parsed)) {
              allCookies.push(...parsed);
            } else if (typeof parsed === "object" && parsed !== null) {
              allCookies.push(parsed);
            }
          } catch (e) {
            console.warn("Failed to parse a JSON block, skipping...");
          }
        }

        if (allCookies.length > 0) {
          const netscapeLines = allCookies.map((c) => {
            const domain = c.domain || c.host || "";
            const httpOnly = c.httpOnly === true;
            const prefix = httpOnly ? "#HttpOnly_" : "";
            
            // yt-dlp/curl prefer leading dots for domains that aren't specific to one host
            let outDomain = domain;
            if (outDomain && !outDomain.startsWith(".") && outDomain.includes(".") && !httpOnly) {
              outDomain = "." + outDomain;
            }

            const flag = "TRUE";
            const pathv = c.path || "/";
            const secure = c.secure ? "TRUE" : "FALSE";
            const expires = c.expirationDate ? Math.floor(Number(c.expirationDate)) : 0;
            const name = c.name || "";
            const value = c.value || "";
            return `${prefix}${outDomain}\t${flag}\t${pathv}\t${secure}\t${expires}\t${name}\t${value}`;
          });

          const finalCookies = "# Netscape HTTP Cookie File\n" + netscapeLines.join("\n") + "\n";
          const tempPath = path.join(os.tmpdir(), `cookies_${Date.now()}.txt`);
          fs.writeFileSync(tempPath, finalCookies);
          console.log(`✅ Successfully converted ${allCookies.length} JSON cookies to Netscape format`);
          return tempPath;
        }
      } catch (jsonErr) {
        console.warn("Failed to parse JSON blocks, falling back to cleaning logic:", jsonErr.message);
      }
    }

    // C. Fallback: Process & Clean messy/pasted Netscape format
    const lines = trimmed.split("\n");
    const cleanedLines = [];

    lines.forEach((line) => {
      // Remove common copy-paste artifacts
      let l = line.replace(/^[│|]?\s*\d+\s+/, "").replace(/[│|]\s*$/, "").trim();
      if (!l) return;

      // In a real Netscape file, lines start with #, a dot, or a domain name
      // If it looks like a continuation (no tabs and doesn't look like a domain), we might append, 
      // but it's safer to just treat every line as a new line if it has enough parts.
      if (l.split(/\s+/).length >= 7 || l.startsWith("#") || l.startsWith(".")) {
        cleanedLines.push(l);
      } else if (cleanedLines.length > 0) {
        cleanedLines[cleanedLines.length - 1] += l;
      }
    });

    const finalLines = cleanedLines.map((l) => {
      if (l.startsWith("# ")) return l;
      if (!l.includes("\t")) {
        const parts = l.split(/\s+/);
        if (parts.length >= 7) {
          return parts.slice(0, 6).join("\t") + "\t" + parts.slice(6).join(" ");
        }
      }
      return l;
    });

    const header = "# Netscape HTTP Cookie File";
    const cleanCookies = header + "\n" + finalLines.join("\n") + "\n";
    const tempPath = path.join(os.tmpdir(), `cookies_${Date.now()}.txt`);
    fs.writeFileSync(tempPath, cleanCookies);

    return tempPath;
  } catch (e) {
    console.error("Failed to process cookies:", e);
    return null;
  }
}

// ======================================================
//  GENERIC DOWNLOADER
// ======================================================


// ---------- Post caption (yt-dlp description metadata) ----------
// Creators often put the main point in the post caption (Facebook /
// Instagram / TikTok / YouTube description). yt-dlp's -J metadata carries
// it as `description`; fetch it alongside transcription so the result and
// history include a readable caption note. Never throws: caption is a
// bonus, transcription must not fail because metadata did.
const captionCache = new Map(); // url -> { at, promise }

// Extract caption fields from yt-dlp -J metadata. Image-only / carousel
// posts may carry the description on a playlist entry rather than the
// top-level object, so fall back to the first entry that has one.
function captionMetaFromYtDlpData(data) {
  if (!data || typeof data !== "object") return {};
  const entries = Array.isArray(data.entries) ? data.entries.filter(Boolean) : [];
  const withCaption = entries.find((e) => String(e.description || "").trim());
  const src = String(data.description || "").trim() ? data : (withCaption || data);
  let captionDate = "";
  const ts = src.timestamp || data.timestamp;
  const uploadDate = src.upload_date || data.upload_date || "";
  if (ts) captionDate = new Date(ts * 1000).toISOString();
  else if (/^\d{8}$/.test(uploadDate)) {
    captionDate = `${uploadDate.slice(0, 4)}-${uploadDate.slice(4, 6)}-${uploadDate.slice(6, 8)}`;
  }
  return {
    caption: String(src.description || "").trim().slice(0, 20000),
    captionAuthor: src.uploader || src.channel || data.uploader || data.channel || "",
    captionDate,
    captionTitle: data.title || src.title || "",
  };
}

async function resolveShareUrl(url) {
  if (!/facebook\.com\/share\//i.test(url)) return url;
  try {
    // Manual redirect walk so every hop is validated (no bounce to a
    // private/local target).
    let current = url;
    for (let hop = 0; hop < 5; hop++) {
      const check = await assertPublicUrl(current);
      if (!check.ok) return url;
      const r = await fetch(check.url, {
        redirect: "manual",
        headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36" },
      });
      const location = r.headers.get("location");
      if (r.status >= 300 && r.status < 400 && location) {
        current = new URL(location, check.url).toString();
        continue;
      }
      return check.url;
    }
    return current;
  } catch { return url; }
}


// ---------- Caption fallback: page HTML / OpenGraph ----------
// yt-dlp has no extractor for some image-only posts at all (e.g. Facebook
// photo.php returns "Unsupported URL"), so metadata extraction alone can
// never return their caption. Fall back to fetching the post page itself
// (redirect-validated, size-capped, stored platform cookies when present)
// and parsing og:/twitter: meta tags plus embedded message JSON.
function decodeHtmlEntities(str) {
  return String(str || "")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

function parseCaptionFromHtml(html, opts = {}) {
  if (!html || typeof html !== "string") return {};
  const meta = {};
  for (const tag of html.match(/<meta\b[^>]*>/gi) || []) {
    const key = (tag.match(/(?:property|name)\s*=\s*"([^"]+)"/i) || [])[1];
    const content = (tag.match(/content\s*=\s*"([^"]*)"/i) || [])[1];
    if (key && content !== undefined && !(key.toLowerCase() in meta)) {
      meta[key.toLowerCase()] = decodeHtmlEntities(content).trim();
    }
  }
  const loginWall = /log into facebook|log in to facebook|see posts, photos and more|log in to instagram/i;
  let caption = meta["og:description"] || meta["twitter:description"] || meta["description"] || "";
  if (loginWall.test(caption)) caption = "";

  // Embedded Comet/Relay JSON carries the full post text as message.text;
  // prefer it when it is longer than the (often truncated) og:description.
  let jsonCaption = "";
  for (const m of html.matchAll(/"message":\{"text":"((?:\\.|[^"\\])*)"/g)) {
    try {
      const text = JSON.parse(`"${m[1]}"`).trim();
      if (text.length > jsonCaption.length && !loginWall.test(text)) jsonCaption = text;
    } catch { /* skip malformed */ }
  }
  if (jsonCaption.length > caption.length) caption = jsonCaption;

  // og:description is often truncated with "...". The full text usually
  // sits in embedded JSON under some "text" key; find the longest value
  // that starts the same way as the truncated caption.
  if (caption && /(\.\.\.|\u2026)$/.test(caption.trim())) {
    const prefix = caption.trim().replace(/(\.\.\.|\u2026)$/, "").slice(0, 60);
    for (const m of html.matchAll(/"text":"((?:\\.|[^"\\])*)"/g)) {
      try {
        const text = JSON.parse(`"${m[1]}"`).trim();
        if (text.length > caption.length && text.startsWith(prefix.slice(0, 40))) caption = text;
      } catch { /* skip malformed */ }
    }
  }

  let captionAuthor = meta["article:author"] || meta["author"] || "";
  if (!captionAuthor) {
    const actor = html.match(/"actors":\[\{[^\]]*?"name":"((?:\\.|[^"\\])*)"/);
    if (actor) { try { captionAuthor = JSON.parse(`"${actor[1]}"`); } catch { /* ignore */ } }
  }
  let captionDate = meta["article:published_time"] || "";
  if (!captionDate) {
    const ct = html.match(/"creation_time":(\d{10})/);
    if (ct) captionDate = new Date(parseInt(ct[1], 10) * 1000).toISOString();
  }
  let title = meta["og:title"] || meta["twitter:title"] || "";
  if (!title) {
    const t = html.match(/<title[^>]*>([^<]*)<\/title>/i);
    if (t) title = decodeHtmlEntities(t[1]).replace(/\s*[|\-]\s*Facebook\s*$/i, "").trim();
  }
  if (/^(facebook|instagram|tiktok|youtube|x|twitter)$/i.test(title)) title = "";
  // Facebook photo posts: og:title / page title is the author/page name.
  if (opts.titleIsAuthor && !captionAuthor && title && !loginWall.test(title) && title.length <= 120) captionAuthor = title;
  if (!caption) return {};
  return {
    caption: caption.slice(0, 20000),
    captionAuthor: loginWall.test(captionAuthor) ? "" : captionAuthor,
    captionDate,
    captionTitle: loginWall.test(title) ? "" : title,
  };
}

// Build a Cookie header from a Netscape cookie file, only cookies whose
// domain matches the target host. Values are never logged.
function cookieHeaderForHost(cookiePath, host) {
  try {
    if (!cookiePath || !fs.existsSync(cookiePath)) return "";
    const pairs = [];
    for (const line of fs.readFileSync(cookiePath, "utf8").split(/\r?\n/)) {
      if (!line || (line.startsWith("#") && !line.startsWith("#HttpOnly_"))) continue;
      const parts = line.replace(/^#HttpOnly_/, "").split("\t");
      if (parts.length < 7) continue;
      const domain = parts[0].replace(/^\./, "").toLowerCase();
      if (host === domain || host.endsWith(`.${domain}`)) pairs.push(`${parts[5]}=${parts[6]}`);
      if (pairs.length >= 60) break;
    }
    return pairs.join("; ").slice(0, 8192);
  } catch { return ""; }
}

async function fetchCaptionMetaFromHtml(startUrl, cookiePath) {
  const isFacebook = /(^|\.)facebook\.com$/i.test(new URL(startUrl).hostname);
  const userAgents = isFacebook
    ? ["facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)", YTDLP_UA_CHROME, "Twitterbot/1.0"]
    : [YTDLP_UA_CHROME, "Twitterbot/1.0"];
  const startUrls = [startUrl];
  if (isFacebook) {
    // mbasic/m render the full post text in plain HTML more often than www.
    for (const host of ["mbasic.facebook.com", "m.facebook.com"]) {
      try { const u = new URL(startUrl); u.hostname = host; startUrls.push(u.toString()); } catch { /* ignore */ }
    }
  }
  let best = {};
  for (const candidate of startUrls) {
    for (const ua of userAgents) {
      // A full (untruncated) caption with author+date needs no more tries.
      if (best.caption && !/(\.\.\.|\u2026)$/.test(best.caption.trim()) && best.captionAuthor && best.captionDate) return best;
      try {
        let current = candidate;
        for (let hop = 0; hop < 5; hop++) {
          const check = await assertPublicUrl(current);
          if (!check.ok) break;
          const host = new URL(check.url).hostname.toLowerCase();
          const headers = { "User-Agent": ua, "Accept-Language": "en-US,en;q=0.9", Accept: "text/html" };
          const cookie = cookieHeaderForHost(cookiePath, host);
          if (cookie) headers.Cookie = cookie;
          const ctrl = new AbortController();
          const timer = setTimeout(() => ctrl.abort(), 20000);
          let r;
          try {
            r = await fetch(check.url, { redirect: "manual", headers, signal: ctrl.signal });
          } finally { clearTimeout(timer); }
          const location = r.headers.get("location");
          if (r.status >= 300 && r.status < 400 && location) {
            current = new URL(location, check.url).toString();
            continue;
          }
          if (!r.ok) break;
          const html = (await r.text()).slice(0, 3 * 1024 * 1024);
          const meta = parseCaptionFromHtml(html, { titleIsAuthor: isFacebook });
          if (meta.caption) {
            best = {
              caption: meta.caption.length > (best.caption || "").length ? meta.caption : best.caption,
              captionAuthor: best.captionAuthor || meta.captionAuthor || "",
              captionDate: best.captionDate || meta.captionDate || "",
              captionTitle: best.captionTitle || meta.captionTitle || "",
            };
          }
          break;
        }
      } catch (e) {
        console.log("Caption HTML fallback unavailable:", e.message);
      }
    }
  }
  return best;
}

function fetchCaptionMeta(rawUrl) {
  const cached = captionCache.get(rawUrl);
  if (cached && Date.now() - cached.at < CACHE_TTL) return cached.promise;
  const promise = (async () => {
    try {
      const check = await assertPublicUrl(rawUrl);
      if (!check.ok) return {};
      const url = await resolveShareUrl(check.url);
      const cookiePath = await getCookiesPath(url);
      if (!fs.existsSync(YTDLP_PATH)) return await fetchCaptionMetaFromHtml(url, cookiePath);
      // --ignore-no-formats-error: image-only posts have no video formats;
      // without it yt-dlp errors out ("No video formats found") before
      // returning the description metadata we actually want.
      const args = [...YTDLP_COMMON_ARGS, "--no-playlist", "--skip-download", "--ignore-no-formats-error"];
      if (isYouTubeUrl(url)) args.push("--extractor-args", youtubeExtractorArgs());
      if (cookiePath) args.unshift("--cookies", cookiePath);
      args.push("-J", "--", url);
      const stdout = await new Promise((resolve) => {
        const child = spawn(YTDLP_PATH, args);
        let out = "";
        const timer = setTimeout(() => { try { child.kill(); } catch {} resolve(""); }, 45000);
        child.stdout.on("data", (d) => { out += d.toString(); });
        child.on("error", () => { clearTimeout(timer); resolve(""); });
        child.on("close", () => { clearTimeout(timer); resolve(out); });
      });
      const meta = stdout.trim() ? captionMetaFromYtDlpData(JSON.parse(stdout)) : {};
      if (meta.caption) return meta;
      // Image-only posts yt-dlp cannot extract (e.g. Facebook photo.php):
      // fall back to the page's own meta/embedded caption.
      const htmlMeta = await fetchCaptionMetaFromHtml(url, cookiePath);
      return htmlMeta.caption ? htmlMeta : meta;
    } catch (e) {
      console.log("Caption metadata unavailable:", e.message);
      return {};
    }
  })();
  captionCache.set(rawUrl, { at: Date.now(), promise });
  return promise;
}

// ---------- RESOLVE METADATA (Preview) ----------
// Spawn with an args array only — never a shell string (v0.1.35: the old
// exec() template let $(...) in a URL run as shell commands).
function runYtDlpCapture(args, timeoutMs, maxBytes) {
  return new Promise((resolve) => {
    const child = spawn(YTDLP_PATH, args);
    let out = "", err = "", settled = false;
    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout: out, stderr: err });
    };
    const timer = setTimeout(() => { try { child.kill(); } catch {} finish(-1); }, timeoutMs);
    child.stdout.on("data", (d) => {
      out += d.toString();
      if (out.length > maxBytes) { try { child.kill(); } catch {} finish(-1); }
    });
    child.stderr.on("data", (d) => { if (err.length < 65536) err += d.toString(); });
    child.on("error", (e) => { err += e.message; finish(-1); });
    child.on("close", finish);
  });
}

app.get("/api/resolve", rateLimit("resolve", 120, 10 * 60 * 1000), async (req, res) => {
  try {
    const check = await assertPublicUrl(req.query.url);
    if (!check.ok) return res.status(400).json({ error: check.error });
    const cleanUrl = check.url;

    // Caption-only mode (Get Caption button): no video required, so skip
    // the direct-URL/format paths entirely and return just the post
    // caption. Works for image-only posts. Saves to History through the
    // same saveHistory() the transcription flow uses.
    if (req.query.captionOnly === "1" || req.query.captionOnly === "true") {
      const captionMeta = await fetchCaptionMeta(cleanUrl);
      if (!captionMeta.caption) {
        return res.status(404).json({
          error: "No caption found for this post. It may have no caption, be private, or the platform may be blocking metadata access.",
        });
      }
      const title = captionMeta.captionTitle || "Post caption";
      const historySaved = await saveHistory({
        sourceUrl: cleanUrl,
        title,
        route: "caption-only",
        caption: captionMeta.caption,
        captionAuthor: captionMeta.captionAuthor || "",
        captionDate: captionMeta.captionDate || "",
      });
      return res.json({
        type: "caption",
        title,
        caption: captionMeta.caption,
        captionAuthor: captionMeta.captionAuthor || "",
        captionDate: captionMeta.captionDate || "",
        sourceUrl: cleanUrl,
        historySaved,
      });
    }

    if (!fs.existsSync(YTDLP_PATH)) {
      return res.status(503).json({ error: "yt-dlp not installed" });
    }

    const cached = metadataCache.get(cleanUrl);
    if (cached && Date.now() - cached.timestamp < CACHE_TTL) {
      console.log('Serving from cache for', cleanUrl);
      return res.json(cached.data);
    }

    const cookiePath = await getCookiesPath(cleanUrl);
    const captionPromise = fetchCaptionMeta(cleanUrl);
    const baseArgs = [...YTDLP_COMMON_ARGS];
    if (cookiePath) baseArgs.unshift("--cookies", cookiePath);
    if (isYouTubeUrl(cleanUrl)) baseArgs.push("--extractor-args", youtubeExtractorArgs());

    // 1. Try to get direct URL first (faster for some sites)
    const fast = await runYtDlpCapture([
      ...baseArgs,
      "--user-agent", YTDLP_UA_IOS,
      "--get-url", "-f", "best[height<=720][vcodec!='none'][acodec!='none']/best",
      "--", cleanUrl,
    ], 30000, 10 * 1024 * 1024);

    if (fast.code === 0 && fast.stdout.trim()) {
      const captionMeta = await captionPromise;
      const data = {
        type: "video",
        can_preview: true,
        preview_url: fast.stdout.trim().split("\n")[0].trim(),
        download_url: `/api/download?url=${encodeURIComponent(cleanUrl)}`,
        title: captionMeta.captionTitle || "Video Media",
        username: captionMeta.captionAuthor || "unknown",
        caption: captionMeta.caption || "",
        captionAuthor: captionMeta.captionAuthor || "",
        captionDate: captionMeta.captionDate || ""
      };
      metadataCache.set(cleanUrl, { data, timestamp: Date.now() });
      return res.json(data);
    }

    // 2. Fallback to full JSON metadata extraction (-J)
    const meta = await runYtDlpCapture([
      ...baseArgs,
      "--user-agent", YTDLP_UA_CHROME,
      "--ignore-no-formats-error",
      "-J", "--", cleanUrl,
    ], 45000, 50 * 1024 * 1024);

    if (meta.code !== 0 || !meta.stdout.trim()) {
      // No video formats (e.g. image-only post) is not a dead end if the
      // caption metadata came back — return that instead of a 500.
      const captionMeta = await captionPromise;
      if (captionMeta.caption) {
        return res.json({
          type: "caption",
          can_preview: false,
          preview_url: null,
          title: captionMeta.captionTitle || "Post caption",
          username: captionMeta.captionAuthor || "unknown",
          caption: captionMeta.caption,
          captionAuthor: captionMeta.captionAuthor || "",
          captionDate: captionMeta.captionDate || "",
          sourceUrl: cleanUrl,
        });
      }
      const errorMsg = meta.stderr || fast.stderr || "yt-dlp metadata extraction failed";
      console.error("Metadata error:", errorMsg);
      return res.status(500).json({ error: "Failed to resolve video", details: errorMsg.slice(0, 4000) });
    }

    try {
      const data = JSON.parse(meta.stdout);
      let previewUrl = data.url;
      if (!previewUrl && data.formats) {
        const best = data.formats.filter(f => f.vcodec !== 'none' && f.acodec !== 'none').pop();
        if (best) previewUrl = best.url;
      }

      const responseData = {
        type: "video",
        can_preview: !!previewUrl,
        preview_url: previewUrl || data.thumbnail || null,
        download_url: `/api/download?url=${encodeURIComponent(cleanUrl)}`,
        username: data.uploader || data.channel || "unknown",
        title: data.title || "Video Media",
        is_youtube: data.extractor_key === 'Youtube',
        duration: data.duration,
        ...(() => { const m = captionMetaFromYtDlpData(data); return {
          caption: m.caption || "",
          captionAuthor: m.captionAuthor || "",
          captionDate: m.captionDate || "",
        }; })()
      };

      metadataCache.set(cleanUrl, { data: responseData, timestamp: Date.now() });
      return res.json(responseData);
    } catch (e) {
      return res.status(500).json({ error: "Failed to parse video metadata" });
    }
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
});

// ---------- DOWNLOAD CONTENT ----------
app.get("/api/download", rateLimit("download", 60, 10 * 60 * 1000), async (req, res) => {
  try {
    const { title } = req.query;
    const check = await assertPublicUrl(req.query.url);
    if (!check.ok) return res.status(400).json({ error: check.error });
    const url = check.url;

    if (!fs.existsSync(YTDLP_PATH)) {
      return res.status(503).json({ error: "yt-dlp not available" });
    }

    const baseName = title ? title.toString() : "video";
    const filename = safeFileName(baseName, ".mp4");

    // Download to a real file in the temp dir, never to stdout ("-o -").
    // HLS sources (e.g. X Spaces) make yt-dlp's native downloader write
    // fragment temp files next to the destination; with stdout as the
    // destination those land in the process working directory, which is
    // read-only on Vercel (Errno 30, "--FragN.part"). Merge/recode
    // post-processing also requires a real file.
    const downloadStamp = Date.now();
    const downloadTemplate = path.join(os.tmpdir(), `download_${downloadStamp}.%(ext)s`);
    const findDownloadedFile = () => {
      try {
        const name = fs.readdirSync(os.tmpdir()).find(n =>
          n.startsWith(`download_${downloadStamp}.`) &&
          !n.endsWith(".part") && !n.endsWith(".ytdl"));
        return name ? path.join(os.tmpdir(), name) : null;
      } catch { return null; }
    };
    const cleanupDownload = () => {
      try {
        fs.readdirSync(os.tmpdir())
          .filter(n => n.startsWith(`download_${downloadStamp}`))
          .forEach(n => { try { fs.unlinkSync(path.join(os.tmpdir(), n)); } catch {} });
      } catch {}
    };

    const cookiePath = await getCookiesPath(url);
    // Unified flags (v0.1.30) + YouTube extractor args (player_client + PO
    // token), which /api/download previously had none of.
    const ytExtractorArgs = isYouTubeUrl(url) ? youtubeExtractorArgs() : null;
    const args = [
      "--user-agent",
      YTDLP_UA_CHROME,
      ...YTDLP_COMMON_ARGS,
      "-f",
      "best[height<=720][ext=mp4]/best[ext=mp4]/best[height<=720]/best",
      "--merge-output-format",
      "mp4",
      // Remux only (v0.1.30): previously --recode-video always re-encoded to
      // H.264/AAC, which is slow and often blew the Vercel 60s cap. Remux is
      // a container copy — fast and lossless. If a source codec truly cannot
      // live in mp4, yt-dlp errors and the failure surfaces with details.
      "--remux-video",
      "mp4",
      "-o",
      downloadTemplate,
      "--",
      url
    ];
    if (ytExtractorArgs) args.splice(args.indexOf("-o"), 0, "--extractor-args", ytExtractorArgs);

    if (cookiePath) {
      args.unshift("--cookies", cookiePath);
    }

    const child = spawn(YTDLP_PATH, args);
    let stderrData = "";
    child.stderr.on("data", (d) => { stderrData += d.toString(); });

    child.on("error", (e) => {
      cleanupDownload();
      if (!res.headersSent) res.status(500).json({ error: e.message });
    });

    child.on("close", (code) => {
      const downloadedPath = findDownloadedFile();
      if (code !== 0 || !downloadedPath || fs.statSync(downloadedPath).size === 0) {
        console.error("❌ Download failed. stderr:", stderrData);
        cleanupDownload();
        if (!res.headersSent) res.status(500).json({ error: "Download failed", details: stderrData });
        return;
      }
      res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
      res.setHeader("Content-Type", "video/mp4");
      res.setHeader("Content-Length", fs.statSync(downloadedPath).size);
      const readStream = fs.createReadStream(downloadedPath);
      readStream.on("error", () => { cleanupDownload(); if (!res.headersSent) res.status(500).end(); });
      res.on("finish", cleanupDownload);
      res.on("close", cleanupDownload);
      readStream.pipe(res);
    });
  } catch (e) {
    if (!res.headersSent) res.status(500).json({ error: e.message });
  }
});

// ---------- TRANSCRIBE & TRANSLATE (Streaming Progress) ----------
app.post("/api/transcribe", rateLimit("transcribe", 60, 10 * 60 * 1000), async (req, res) => {
  try {
    const check = await assertPublicUrl(req.body && req.body.url);
    if (!check.ok) return res.status(400).json({ error: check.error });
    const url = check.url;
    const targetLanguage = String((req.body && req.body.targetLanguage) || "English").replace(/[\r\n]+/g, " ").slice(0, 50);
    // One ID per job, so a failover is traceable end-to-end in logs on the
    // router and on the worker. Only used for routing/logging, never for
    // dedupe — a job is never retried after Gemini has started.
    const jobId = `itx_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

    res.setHeader('Content-Type', 'application/x-ndjson');
    res.setHeader('Transfer-Encoding', 'chunked');
    const route = isYouTubeUrl(url) ? 'gemini-direct' : 'yt-dlp';
    res.write(JSON.stringify({ type: 'job', jobId, route, host: HOST_LABEL }) + '\n');
    res.write(JSON.stringify({ type: 'log', message: `[${HOST_LABEL}] Handling request (route: ${route}, job ${jobId})` }) + '\n');

    const prompt = `
      You are an expert transcriptionist and translator.
      Analyze the provided media file and follow these instructions strictly:
      1. Transcription: Transcribe the spoken audio accurately in its original language. 
      2. Translation: Translate the transcription into ${targetLanguage || 'English'}.
      3. Title: Create a concise title.
      
      Format with double line breaks for readability.
      Output MUST be a valid JSON object with keys: originalText, translatedText, title.
    `;

    // 1) YouTube goes direct to Gemini (same Google umbrella, no yt-dlp).
    // Public videos only; private/unlisted/over-quota falls back to yt-dlp.
    if (isYouTubeUrl(url)) {
      try {
        res.write(JSON.stringify({ type: 'status', message: `[${HOST_LABEL}] Sending YouTube URL direct to Gemini...` }) + '\n');
        const [directData, captionMeta] = await Promise.all([
          transcribeYouTubeDirect(url, prompt),
          fetchCaptionMeta(url),
        ]);
        const resultData = { ...directData, ...captionMeta, sourceUrl: url };
        await saveHistory({ id: jobId, sourceUrl: url, route: 'gemini-direct', targetLanguage, ...resultData });
        res.write(JSON.stringify({ type: 'log', message: `[${HOST_LABEL}] Completed via gemini-direct` }) + '\n');
        res.write(JSON.stringify({ type: 'result', data: resultData }) + '\n');
        return res.end();
      } catch (directErr) {
        if (!isGeminiYouTubeRejection(directErr)) {
          console.error("❌ Gemini direct YouTube failed (not a fallback case):", directErr.message);
          // Errors are not saved to history (log only).
          res.write(JSON.stringify({ type: 'error', data: { message: directErr.message || "Gemini direct YouTube failed" } }) + '\n');
          return res.end();
        }
        console.log(`ℹ️ [${jobId}] Gemini direct YouTube rejected (${directErr.message}), falling back to yt-dlp…`);
        res.write(JSON.stringify({ type: 'log', message: `[${HOST_LABEL}] Gemini direct YouTube unavailable (${directErr.message}), falling back to downloader…` }) + '\n');
      }
    }

    // 2) yt-dlp path (all non-YouTube, plus YouTube fallback). On Vercel,
    // try the TrigKey worker first (health-checked, 4s). tryRemoteTranscribe
    // only hands over while Gemini has not started; if it handled the job,
    // res is already ended and we return here.
    if (isVercel && !IS_WORKER_MODE && ITX_WORKER_URL) {
      const healthy = await checkWorkerHealth(ITX_WORKER_URL);
      if (healthy) {
        const routed = await tryRemoteTranscribe(ITX_WORKER_URL, 'TrigKey', jobId, url, targetLanguage, res, fetchCaptionMeta(url));
        if (routed.handled) return;
      } else {
        res.write(JSON.stringify({ type: 'log', message: `[${HOST_LABEL}] TrigKey worker unreachable, using local downloader…` }) + '\n');
      }
    }

    // 3) Local yt-dlp path.
    console.log("Fetching bytes for platform:", url);
    if (!fs.existsSync(YTDLP_PATH)) {
      if (isVercel && !IS_WORKER_MODE && RENDER_WORKER_URL) {
        res.write(JSON.stringify({ type: 'log', message: `[${HOST_LABEL}] yt-dlp not found locally, trying Render backup…` }) + '\n');
        const routed = await tryRemoteTranscribe(RENDER_WORKER_URL, 'Render', jobId, url, targetLanguage, res, fetchCaptionMeta(url));
        if (routed.handled) return;
      }
      res.write(JSON.stringify({ type: 'error', data: { message: "yt-dlp binary not found on server" } }) + '\n');
      return res.end();
    }

    res.write(JSON.stringify({ type: 'log', message: `[${HOST_LABEL}] Handling locally with yt-dlp…` }) + '\n');
    const captionPromise = fetchCaptionMeta(url);
    const cookiePath = await getCookiesPath(url);

    // YouTube fallback keeps player_client + PO token; other sites get no
    // youtube extractor args (previously they got them anyway, harmlessly).
    const ytExtractorArgs = isYouTubeUrl(url) ? youtubeExtractorArgs() : null;

    // Download to a real file in the temp dir, never to stdout ("-o -").
    // HLS sources (e.g. X Spaces) make yt-dlp's native downloader write
    // fragment temp files next to the destination; with stdout as the
    // destination those land in the process working directory, which is
    // read-only on Vercel (Errno 30, "--FragN.part"), so every fragment
    // fails and the result is an empty file.
    const audioStamp = Date.now();
    const tempAudioTemplate = path.join(os.tmpdir(), `audio_${audioStamp}.%(ext)s`);
    let tempAudioPath = null;
    const findDownloadedAudio = () => {
      try {
        const name = fs.readdirSync(os.tmpdir()).find(n =>
          n.startsWith(`audio_${audioStamp}.`) &&
          !n.endsWith(".part") && !n.endsWith(".ytdl"));
        return name ? path.join(os.tmpdir(), name) : null;
      } catch { return null; }
    };
    const cleanupAudio = () => {
      try {
        fs.readdirSync(os.tmpdir())
          .filter(n => n.startsWith(`audio_${audioStamp}`))
          .forEach(n => { try { fs.unlinkSync(path.join(os.tmpdir(), n)); } catch {} });
      } catch {}
    };

    const ytDlpArgs = [
      "-f", "ba[ext=m4a]/ba[ext=aac]/ba/bestaudio/best",
      "--no-playlist",
      ...YTDLP_COMMON_ARGS,
      "-o", tempAudioTemplate,
      "--",
      url
    ];
    if (ytExtractorArgs) ytDlpArgs.splice(ytDlpArgs.indexOf("-o"), 0, "--extractor-args", ytExtractorArgs);

    if (cookiePath) ytDlpArgs.unshift("--cookies", cookiePath);

    const child = spawn(YTDLP_PATH, ytDlpArgs);
    let stderrData = "";

    child.on("error", (err) => {
      cleanupAudio();
      console.error("yt-dlp spawn error:", err);
      res.write(JSON.stringify({ type: 'error', data: { message: `Failed to start video downloader: ${err.message}` } }) + '\n');
      res.end();
    });

    child.stderr.on("data", (data) => {
      const text = data.toString();
      stderrData += text;
      text.split('\n').forEach(line => {
        if (line.trim()) res.write(JSON.stringify({ type: 'log', message: line.trim() }) + '\n');
      });
    });

    child.on("close", async (code) => {
      try {
        tempAudioPath = findDownloadedAudio();
        let stats = null;
        try { stats = tempAudioPath ? fs.statSync(tempAudioPath) : null; } catch { stats = null; }
        if (!tempAudioPath || !stats || stats.size === 0) {
          console.error("❌ Failed to fetch media bytes. stderr:", stderrData);
          cleanupAudio();
          // Last resort, before Gemini has started: the Render backup.
          // (Only reached when the local download produced nothing.)
          if (isVercel && !IS_WORKER_MODE && RENDER_WORKER_URL) {
            res.write(JSON.stringify({ type: 'log', message: `[${HOST_LABEL}] Local download failed, trying Render backup (may take ~1 min to wake)…` }) + '\n');
            const routed = await tryRemoteTranscribe(RENDER_WORKER_URL, 'Render', jobId, url, targetLanguage, res, fetchCaptionMeta(url));
            if (routed.handled) return;
          }
          // Errors are not saved to history (log only).
          res.write(JSON.stringify({ type: 'error', data: { error: "Failed to fetch media bytes", details: stderrData } }) + '\n');
          return res.end();
        }
        console.log(`📦 Media bytes fetched: ${stats.size} bytes (Exit Code: ${code})`);

        res.write(JSON.stringify({ type: 'status', message: `[${HOST_LABEL}] Processing with Gemini...` }) + '\n');
        console.log("🤖 Sending to Gemini Flash 1.5...");

        const audioBase64 = fs.readFileSync(tempAudioPath, { encoding: 'base64' });
        const audioMimeByExt = { ".m4a": "audio/mp4", ".mp4": "audio/mp4", ".aac": "audio/aac", ".mp3": "audio/mpeg", ".opus": "audio/ogg", ".webm": "audio/webm", ".wav": "audio/wav" };
        const audioMimeType = audioMimeByExt[path.extname(tempAudioPath).toLowerCase()] || "audio/mp4";

        const geminiData = await transcribeWithGeminiParts(
          [{ inlineData: { data: audioBase64, mimeType: audioMimeType } }],
          prompt
        );
        const captionMeta = await captionPromise;
        const resultData = { ...geminiData, ...captionMeta, sourceUrl: url };

        // Clean up temp file immediately after sending to Gemini
        cleanupAudio();

        console.log("✅ Gemini response received");
        await saveHistory({ id: jobId, sourceUrl: url, route: 'yt-dlp', targetLanguage, ...resultData });
        res.write(JSON.stringify({ type: 'log', message: `[${HOST_LABEL}] Completed via yt-dlp` }) + '\n');
        res.write(JSON.stringify({ type: 'result', data: resultData }) + '\n');
        res.end();
      } catch (geminiErr) {
        console.error("❌ Gemini Processing Error:", geminiErr);
        // Errors are not saved to history (log only).
        cleanupAudio();
        if (geminiErr.rawText) {
          res.write(JSON.stringify({ type: 'error', data: { message: "AI returned invalid JSON formatting", details: geminiErr.rawText } }) + '\n');
        } else {
          res.write(JSON.stringify({ type: 'error', data: { message: geminiErr.message || "Gemini processing failed" } }) + '\n');
        }
        res.end();
      }
    });
  } catch (error) {
    res.write(JSON.stringify({ type: 'error', data: { message: error.message } }) + '\n');
    res.end();
  }
});


// ---------- UPLOAD TRANSCRIPTION (server-side, v0.1.35) ----------
// Previously the browser called Gemini directly with a bundled API key —
// i.e. the key shipped to every visitor. Uploads now go through the
// server key like the URL path. Honest size cap: Vercel functions reject
// request bodies over ~4.5 MB and base64 inflates by 4/3, so 3 MiB of
// file is the real ceiling here (the old "50MB" claim never worked past
// Gemini's inline limit anyway). Larger media: use the Paste Link tab.
const MAX_UPLOAD_BYTES = 3 * 1024 * 1024;
const UPLOAD_MIME_TYPES = new Set([
  "video/mp4", "video/mpeg", "video/quicktime", "video/webm", "video/x-msvideo",
  "video/x-flv", "video/x-ms-wmv", "video/3gpp",
  "audio/mpeg", "audio/mp3", "audio/wav", "audio/x-wav", "audio/aac",
  "audio/ogg", "audio/flac", "audio/mp4", "audio/x-m4a", "audio/aiff", "audio/x-aiff",
]);

app.post("/api/transcribe-upload", rateLimit("upload", 60, 10 * 60 * 1000), async (req, res) => {
  try {
    const { base64Data, mimeType } = req.body || {};
    const targetLanguage = String((req.body && req.body.targetLanguage) || "English").replace(/[\r\n]+/g, " ").slice(0, 50);
    if (typeof base64Data !== "string" || !base64Data) {
      return res.status(400).json({ error: "Missing file data" });
    }
    if (!UPLOAD_MIME_TYPES.has(String(mimeType || "").toLowerCase())) {
      return res.status(400).json({ error: "Unsupported file type. Please upload a video or audio file (MP4, MOV, WebM, MP3, WAV, M4A…)." });
    }
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64Data)) {
      return res.status(400).json({ error: "File data was not valid base64" });
    }
    const approxBytes = Math.floor(base64Data.length * 3 / 4);
    if (approxBytes > MAX_UPLOAD_BYTES) {
      return res.status(413).json({ error: "File is over the 3MB upload limit. Trim/compress it, or use the Paste Link tab for larger media." });
    }
    if (!apiKey) return res.status(503).json({ error: "Gemini API key is not configured on the server" });

    const prompt = `
      You are an expert transcriptionist and translator.
      Analyze the provided media file and follow these instructions strictly:
      1. Transcription: Transcribe the spoken audio accurately in its original language.
      2. Translation: Translate the transcription into ${targetLanguage}. Ensure the translation is natural and maintains the original tone.
      3. Title: Create a concise, descriptive title (max 5-7 words).
      Format "originalText" and "translatedText" as readable paragraphs separated by double line breaks; never a single block of text.
      If there is no speech, describe the audio/visual content in "originalText" and translate that description.
      Output MUST be a valid JSON object with keys: originalText, translatedText, title.
    `;
    const data = await transcribeWithGeminiParts(
      [{ inlineData: { data: base64Data, mimeType: String(mimeType).toLowerCase() } }],
      prompt
    );
    return res.json({ data });
  } catch (e) {
    console.error("Upload transcription failed:", e.message);
    return res.status(500).json({ error: e.message || "Upload transcription failed" });
  }
});

// ---------- COOKIE UPDATE ENDPOINT ----------
// Owner-only: previously anyone could overwrite the stored platform
// cookies. Requires the same token as the History tab.
app.post("/api/cookies", requireOwnerAuth, rateLimit("cookies", 30, 10 * 60 * 1000), async (req, res) => {
  try {
    const { platform, cookies } = req.body || {};

    if (!platform || !cookies) {
      return res.status(400).json({ error: "Missing platform or cookies" });
    }
    if (!["youtube", "instagram", "twitter", "facebook"].includes(platform)) {
      return res.status(400).json({ error: "Unsupported platform" });
    }
    if (typeof cookies !== "string" || cookies.length > 2 * 1024 * 1024) {
      return res.status(400).json({ error: "Cookies payload missing or too large" });
    }

    // 1. Save to Firestore (Primary Persistent Store)
    let firestoreSaved = false;
    try {
      firestoreSaved = await saveCookiesToFirestore(platform, cookies);
      if (firestoreSaved) console.log(`✅ ${platform} cookies persisted to Firestore`);
    } catch (fsErr) {
      console.error("Firestore save error:", fsErr.message);
    }

    // 2. Fallback: Save to Local File
    let filePath;
    if (platform === "youtube") filePath = path.join(__dirname, "../cookies_youtube.txt");
    else if (platform === "instagram") filePath = path.join(__dirname, "../cookies_instagram.txt");
    else if (platform === "twitter") filePath = path.join(__dirname, "../cookies_twitter.txt");
    else filePath = path.join(__dirname, "../cookies_facebook.txt");

    try {
      fs.writeFileSync(filePath, cookies.trim() + "\n");
      res.json({ 
        status: "success", 
        message: `${platform} cookies updated ${firestoreSaved ? "persistently (Firestore)" : "locally"}` 
      });
    } catch (error) {
      try {
        const tmpPath = path.join(os.tmpdir(), path.basename(filePath));
        fs.writeFileSync(tmpPath, cookies.trim() + "\n");
        res.json({ 
          status: "success", 
          message: `${platform} cookies updated ${firestoreSaved ? "persistently (Firestore)" : "(Temporary Session Only)"}` 
        });
      } catch (tmpError) {
        res.status(firestoreSaved ? 200 : 500).json({ 
          status: firestoreSaved ? "success" : "error",
          message: firestoreSaved ? "Saved to Firestore but failed local cache" : "Failed to save cookies",
          details: tmpError.message,
          firestoreSuccess: firestoreSaved
        });
      }
    }
  } catch (globalErr) {
    console.error("CRITICAL ERROR in /api/cookies:", globalErr);
    res.status(500).json({ error: "Internal Server Error", details: globalErr.message });
  }
});

// ---------- Start server ----------
// Global Error Handler
app.use((err, req, res, next) => {
  if (err && err.type === "entity.too.large") {
    return res.status(413).json({ error: "Request too large. Uploads are capped at 3MB — trim/compress the file or use the Paste Link tab." });
  }
  console.error("💥 Uncaught Backend Error:", err);
  if (!res.headersSent) {
    res.status(500).json({ 
      error: err.message, 
      stack: process.env.NODE_ENV === 'development' ? err.stack : undefined 
    });
  }
});

// Serve Frontend (Must be last)
const distPath = path.join(__dirname, "../dist");
app.use(express.static(distPath));

app.use((req, res) => {
  res.sendFile(path.join(distPath, "index.html"));
});

if (require.main === module) {
  // Add Deno to PATH if it exists (for Render)
  const denoPath = path.join(os.homedir(), ".deno", "bin");
  if (fs.existsSync(denoPath)) {
    process.env.PATH = `${denoPath}${path.delimiter}${process.env.PATH}`;
    console.log("🦕 Deno added to PATH for yt-dlp");
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`✅ Universal Downloader Backend: http://localhost:${PORT}`);
    console.log(`🔗 Health: http://localhost:${PORT}/health`);
  });
}

module.exports = app;
module.exports.validatePublicHttpUrl = validatePublicHttpUrl;
module.exports.isPrivateIp = isPrivateIp;
module.exports.MAX_UPLOAD_BYTES = MAX_UPLOAD_BYTES;
module.exports.captionMetaFromYtDlpData = captionMetaFromYtDlpData;
module.exports.parseCaptionFromHtml = parseCaptionFromHtml;
module.exports.isErrorHistoryEntry = isErrorHistoryEntry;