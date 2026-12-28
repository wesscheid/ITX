#!/usr/bin/env node
/*
 * Export Firestore transcription history to local Markdown + JSON files.
 * TrigKey use:
 *   set ITX_HISTORY_BACKUP_DIR=E:\iCloudDrive\ITX History
 *   node scripts/export-history.cjs
 * Firebase credentials come from FIREBASE_SERVICE_ACCOUNT, or from the
 * worker env file (worker/.env.worker) when the env var is unset.
 */
const fs = require("fs");
const path = require("path");

function loadWorkerEnv() {
  if (process.env.FIREBASE_SERVICE_ACCOUNT) return;
  const candidates = [
    path.join(__dirname, "..", "worker", ".env.worker"),
    path.join(process.cwd(), "worker", ".env.worker"),
  ];
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
      const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
      if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, "");
    }
    return;
  }
}

loadWorkerEnv();
if (!process.env.FIREBASE_SERVICE_ACCOUNT) {
  console.error("FIREBASE_SERVICE_ACCOUNT is not set and worker/.env.worker was not found.");
  process.exit(2);
}

const admin = require("firebase-admin");
if (!admin.apps.length) {
  admin.initializeApp({
    credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)),
  });
}

const outRoot = process.env.ITX_HISTORY_BACKUP_DIR ||
  (process.platform === "win32" ? "E:\\iCloudDrive\\ITX History" : path.join(__dirname, "..", "history-backup"));

function safeName(s) {
  return String(s || "transcription").replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "").slice(0, 80) || "transcription";
}

(async () => {
  const snap = await admin.firestore().collection("transcriptions")
    .orderBy("createdAt", "desc").limit(1000).get();
  let written = 0;
  let skipped = 0;
  for (const doc of snap.docs) {
    const d = doc.data();
    // Skip error entries (pre-v0.1.40 saves); content-bearing docs kept.
    const hasContent = [d.transcript, d.originalText, d.translatedText, d.caption]
      .some((v) => typeof v === "string" && v.trim().length > 0);
    if (!hasContent && (d.status === "error" || d.error)) { skipped += 1; continue; }
    const created = d.createdAt && d.createdAt.toDate ? d.createdAt.toDate() : new Date();
    const month = created.toISOString().slice(0, 7);
    const dir = path.join(outRoot, month);
    fs.mkdirSync(dir, { recursive: true });
    const base = `${created.toISOString().slice(0, 10)}-${safeName(d.title)}-${doc.id}`;
    const record = { id: doc.id, ...d, createdAt: created.toISOString() };
    fs.writeFileSync(path.join(dir, `${base}.json`), JSON.stringify(record, null, 2));
    const md = [
      `# ${d.title || "Untitled transcription"}`,
      "",
      `- Source: ${d.sourceUrl || ""}`,
      `- Platform: ${d.platform || ""}`,
      `- Created: ${created.toISOString()}`,
      `- Host/route: ${d.host || ""} / ${d.route || ""}`,
      `- Status: ${d.status || ""}`,
      d.error ? `- Error: ${d.error}` : "",
      "",
      "## Transcript",
      "",
      d.translatedText || d.transcript || d.originalText || "",
      d.originalText && d.translatedText && d.originalText !== d.translatedText
        ? `\n## Original\n\n${d.originalText}` : "",
      "",
    ].join("\n");
    fs.writeFileSync(path.join(dir, `${base}.md`), md);
    written += 1;
  }
  console.log(`Exported ${written} history item(s) to ${outRoot} (skipped ${skipped} error entr${skipped === 1 ? "y" : "ies"})`);
})().catch((e) => { console.error(e.message); process.exit(1); });
