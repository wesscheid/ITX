// Security regression tests (v0.1.35): owner-token auth on cookie updates,
// URL validation / shell-injection rejection, trimmed health, CORS,
// upload validation. Run: npm test
process.env.ITX_HISTORY_TOKEN = "test-owner-token";
process.env.GEMINI_API_KEY = "test-key-not-real";
delete process.env.FIREBASE_SERVICE_ACCOUNT;
delete process.env.ITX_WORKER_MODE;

const { test, before, after } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const app = require("./server.js");
const { validatePublicHttpUrl, isPrivateIp, captionMetaFromYtDlpData, parseCaptionFromHtml, isErrorHistoryEntry } = app;

let server;
let base;
before(async () => {
  await new Promise((resolve) => {
    server = app.listen(0, "127.0.0.1", resolve);
  });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server && server.close());

test("validatePublicHttpUrl rejects injection and private targets", () => {
  for (const bad of [
    "$(touch /tmp/pwn)",
    "-oProxyCommand=touch /tmp/pwn",
    "--exec=touch /tmp/pwn",
    "file:///etc/passwd",
    "http://localhost:10000/api/health",
    "http://127.0.0.1/admin",
    "http://10.0.0.5/",
    "http://172.16.1.1/",
    "http://192.168.1.1/",
    "http://169.254.169.254/latest/meta-data/",
    "http://[::1]/",
    "https://user:pass@example.com/video",
    "not a url",
    "",
  ]) {
    assert.strictEqual(validatePublicHttpUrl(bad).ok, false, `should reject: ${bad}`);
  }
  assert.strictEqual(validatePublicHttpUrl("https://www.youtube.com/watch?v=abc").ok, true);
  assert.strictEqual(validatePublicHttpUrl("https://www.instagram.com/reel/xyz/").ok, true);
});

test("isPrivateIp covers special ranges", () => {
  for (const ip of ["127.0.0.1", "10.1.2.3", "100.64.0.1", "169.254.169.254", "::1", "fd00::1", "fe80::1", "::ffff:192.168.0.1"]) {
    assert.strictEqual(isPrivateIp(ip), true, ip);
  }
  for (const ip of ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111"]) {
    assert.strictEqual(isPrivateIp(ip), false, ip);
  }
});

test("POST /api/cookies requires the owner token", async () => {
  const noToken = await fetch(`${base}/api/cookies`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ platform: "youtube", cookies: "x" }),
  });
  assert.strictEqual(noToken.status, 401);

  const wrongToken = await fetch(`${base}/api/cookies`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-itx-history-token": "nope" },
    body: JSON.stringify({ platform: "youtube", cookies: "x" }),
  });
  assert.strictEqual(wrongToken.status, 401);

  // Correct token passes auth (400 = reached validation, no file written).
  const withToken = await fetch(`${base}/api/cookies`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-itx-history-token": "test-owner-token" },
    body: JSON.stringify({ platform: "bogus", cookies: "x" }),
  });
  assert.strictEqual(withToken.status, 400);
});

test("resolve rejects shell-injection URL without executing it", async () => {
  const marker = path.join(os.tmpdir(), `itx-pwn-${Date.now()}`);
  const evil = `https://example.com/$(touch%20${marker})`;
  const r = await fetch(`${base}/api/resolve?url=${encodeURIComponent(evil)}`);
  // Either validation rejects it or yt-dlp (absent here) 503s — in no case
  // may the shell substitution run.
  assert.ok([400, 500, 503].includes(r.status), `unexpected status ${r.status}`);
  assert.strictEqual(fs.existsSync(marker), false);

  const dash = await fetch(`${base}/api/resolve?url=${encodeURIComponent("--exec=touch /tmp/pwn")}`);
  assert.strictEqual(dash.status, 400);
});

test("health is trimmed and has no update trigger", async () => {
  const r = await fetch(`${base}/api/health?update=true`);
  assert.strictEqual(r.status, 200);
  const body = await r.json();
  assert.strictEqual(body.status, "ok");
  assert.ok(body.version);
  for (const leaked of ["ytDlpPath", "binContents", "cwd", "dirname", "updateLog", "apiKeyConfigured", "firebase", "env"]) {
    assert.strictEqual(leaked in body, false, `health leaks ${leaked}`);
  }
});

test("CORS only reflects allowed origins", async () => {
  const evil = await fetch(`${base}/api/health`, { headers: { Origin: "https://evil.example" } });
  assert.strictEqual(evil.headers.get("access-control-allow-origin"), null);
  const good = await fetch(`${base}/api/health`, { headers: { Origin: "https://itx.was80.me" } });
  assert.strictEqual(good.headers.get("access-control-allow-origin"), "https://itx.was80.me");
});

test("upload endpoint validates type and size before Gemini", async () => {
  const badType = await fetch(`${base}/api/transcribe-upload`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ base64Data: "aGVsbG8=", mimeType: "application/x-msdownload", targetLanguage: "English" }),
  });
  assert.strictEqual(badType.status, 400);

  const oversize = await fetch(`${base}/api/transcribe-upload`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      base64Data: Buffer.alloc(3 * 1024 * 1024 + 1024).toString("base64"),
      mimeType: "audio/mpeg",
      targetLanguage: "English",
    }),
  });
  assert.strictEqual(oversize.status, 413);
  const body = await oversize.json();
  assert.match(body.error, /3MB/);
});

test("history still requires auth", async () => {
  const r = await fetch(`${base}/api/history`);
  assert.ok([401, 503].includes(r.status)); // 503 when Firestore unconfigured (tests)
});


// Caption-only (v0.1.36): image-only posts have no video formats; the
// caption must still be extracted from yt-dlp metadata, including when
// the description lives on a carousel/playlist entry.
test("captionMetaFromYtDlpData handles image-only and entry metadata", () => {
  const plain = captionMetaFromYtDlpData({
    title: "Photo post", description: "  hello caption  ",
    uploader: "Mental health with Omoye", timestamp: 1766649960, formats: [],
  });
  assert.strictEqual(plain.caption, "hello caption");
  assert.strictEqual(plain.captionAuthor, "Mental health with Omoye");
  assert.ok(plain.captionDate.startsWith("2025-") || plain.captionDate.startsWith("2026-"));

  const carousel = captionMetaFromYtDlpData({
    title: "Carousel", description: "", uploader: "Author A",
    entries: [{ description: "" }, { description: "entry caption", upload_date: "20261225" }],
  });
  assert.strictEqual(carousel.caption, "entry caption");
  assert.strictEqual(carousel.captionAuthor, "Author A");
  assert.strictEqual(carousel.captionDate, "2026-12-25");

  assert.deepStrictEqual(captionMetaFromYtDlpData(null), {});
  assert.strictEqual(captionMetaFromYtDlpData({ title: "x" }).caption, "");
});

test("captionOnly resolve still validates the URL", async () => {
  const dash = await fetch(`${base}/api/resolve?captionOnly=1&url=${encodeURIComponent("--exec=touch /tmp/pwn")}`);
  assert.strictEqual(dash.status, 400);
  const priv = await fetch(`${base}/api/resolve?captionOnly=1&url=${encodeURIComponent("http://127.0.0.1/admin")}`);
  assert.strictEqual(priv.status, 400);
});


test("parseCaptionFromHtml extracts og caption and rejects login walls", () => {
  const og = parseCaptionFromHtml(
    '<meta property="og:title" content="Mental health with Omoye">' +
    '<meta property="og:description" content="10 WAYS TO TELL &amp; more">' +
    '<meta property="article:published_time" content="2026-12-25T08:26:00.000Z">'
  );
  assert.strictEqual(og.caption, "10 WAYS TO TELL & more");
  assert.strictEqual(og.captionTitle, "Mental health with Omoye");
  assert.strictEqual(og.captionDate, "2026-12-25T08:26:00.000Z");

  const embedded = parseCaptionFromHtml(
    '<meta property="og:description" content="short">' +
    '<script>{"message":{"text":"the full long caption\\nwith lines"},"actors":[{"name":"Author B"}],"creation_time":1766649960}</script>'
  );
  assert.strictEqual(embedded.caption, "the full long caption\nwith lines");
  assert.strictEqual(embedded.captionAuthor, "Author B");
  assert.ok(embedded.captionDate);

  assert.deepStrictEqual(parseCaptionFromHtml(
    '<meta property="og:description" content="Log into Facebook to start sharing">'
  ), {});
  assert.deepStrictEqual(parseCaptionFromHtml("<html></html>"), {});
});

test("isErrorHistoryEntry filters errors, keeps successes and captions", () => {
  // Error saves (pre-v0.1.40 shape) are filtered / never saved.
  assert.strictEqual(isErrorHistoryEntry({ status: "error", error: "boom" }), true);
  assert.strictEqual(isErrorHistoryEntry({ error: "Failed to fetch media bytes" }), true);
  assert.strictEqual(isErrorHistoryEntry({ status: "error", transcript: "  " }), true);
  // Successes and caption-only entries keep saving/showing.
  assert.strictEqual(isErrorHistoryEntry({ status: "complete", originalText: "hello" }), false);
  assert.strictEqual(isErrorHistoryEntry({ route: "caption-only", caption: "post text" }), false);
  assert.strictEqual(isErrorHistoryEntry({ translatedText: "hola" }), false);
  // Content-bearing doc with a stray error string is not an error entry.
  assert.strictEqual(isErrorHistoryEntry({ status: "error", error: "x", caption: "kept" }), false);
  assert.strictEqual(isErrorHistoryEntry({}), false);
  assert.strictEqual(isErrorHistoryEntry(null), false);
});
