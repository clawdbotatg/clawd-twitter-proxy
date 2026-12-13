#!/usr/bin/env node
// burn-to-tweet worker — runs on the Mac (claude -p needs the subscription).
// Outbound-only: pulls jobs from the site's API, never listens on a port.
//
//   turn   → clawd (isolated claude -p) replies + drafts
//   image  → reviewer checks the prompt → gpt-image → JPEG back to the site
//   video  → (generated: reviewer checks the prompt → Grok) → re-encode →
//            reviewer sees frames + transcript → mp4 to Blob
//   post   → guard + reviewer on the exact text → post as @clawdbotatg
import "./env.mjs";
import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { runTurn } from "./agent.mjs";
import { guardTweet } from "./guard.mjs";
import { reviewImagePrompt, reviewTweet, reviewUpload, reviewVideo } from "./safety.mjs";
import { generateImage } from "./image.mjs";
import { download, framesFromMp4, generateVideo, prepareVideo, sha256, storeVideo } from "./video.mjs";
import { postTweet, tweetMetrics } from "./twitter.mjs";
import { composerReady } from "./composer.mjs";
import { newClawdTweets, recordInPostedLog, recordXReads, telegram } from "./clawdtwitter.mjs";
import { accountNames, healthy as loginsLeft, reminder, summary as loginSummary, tokenDaysLeft } from "./accounts.mjs";
import { AGENT_DIR, runClaude } from "./claude.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const STATE = join(HERE, "state");
mkdirSync(STATE, { recursive: true });

const API = (process.env.API_BASE || "").replace(/\/$/, "");
const SECRET = process.env.WORKER_SECRET;
const CONCURRENCY = Number(process.env.WORKER_CONCURRENCY || 3);
if (!API || !SECRET) {
  console.error("worker: set API_BASE and WORKER_SECRET in worker/.env");
  process.exit(1);
}

const log = (...a) => console.log(new Date().toISOString(), ...a);
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function api(path, body) {
  const res = await fetch(`${API}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${SECRET}` },
    body: JSON.stringify(body ?? {}),
  });
  if (!res.ok) throw new Error(`${path} → ${res.status} ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

/** Results must land: a posted tweet the site never hears about would let
 * the buyer post again. Retry for up to ~15 minutes. */
async function report(result) {
  for (let i = 0; ; i++) {
    try {
      return await api("/api/worker/result", result);
    } catch (e) {
      if (i >= 60) { log("GAVE UP reporting", result.type, result.sessionId, e.message); return; }
      await sleep(15_000);
    }
  }
}

// Ledger of posted sessions: a session posts at most once, ever — even if the
// site re-issues the job because our first report was lost.
const LEDGER = join(STATE, "posted.json");
function ledger() {
  try { return existsSync(LEDGER) ? JSON.parse(readFileSync(LEDGER, "utf8")) : {}; } catch { return {}; }
}
function recordPost(sessionId, entry) {
  const l = ledger();
  if (entry === null) delete l[sessionId];
  else l[sessionId] = entry;
  writeFileSync(LEDGER, JSON.stringify(l, null, 2));
}

// Room for the composer's retry (two runs to the Post click) and its timeline
// check after the click, inside the site's 6 min job timeout.
const X_TIMEOUT_MS = 300_000;
// A video adds X's upload + processing (inside the site's 12 min video timeout).
const X_VIDEO_TIMEOUT_MS = 540_000;
function withTimeout(p, ms) {
  return Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`no answer from X in ${ms / 1000}s`)), ms))]);
}

// Austin's stop switch: this file exists → no new purchases and no posts
// (paid sessions can still chat, but can't tweet until it's lifted). The
// approval daemon creates or removes it when he says "stop x.larv.ai" /
// "resume x.larv.ai" on Telegram.
export const PAUSE_FILE = join(STATE, "PAUSED");
const short = w => `${w.slice(0, 6)}…${w.slice(-4)}`;

async function handle({ job, session, imageB64, maxTurns }) {
  const base = { jobId: job.jobId, sessionId: job.sessionId, type: job.type };

  if (job.type === "turn") {
    try {
      const r = await runTurn(session, maxTurns ?? 12);
      log("turn", session.id, r.draft ? `draft ${r.draft.length}c` : "no draft");
      return report({ ...base, ok: true, reply: r.reply, draft: r.draft, imageIdea: r.imageIdea });
    } catch (e) {
      log("turn failed", session.id, e.message);
      return report({ ...base, ok: false, note: "clawd hit a snag — that turn wasn't counted, try again." });
    }
  }

  if (job.type === "image" && session.images[job.n]?.source === "upload") {
    // An upload: already stored; just vet it.
    const img = session.images[job.n];
    try {
      if (!imageB64) throw new Error("upload missing");
      const v = await reviewUpload(imageB64);
      if (!v.allow) {
        telegram(`🛡️ upload blocked for ${short(session.wallet)}: ${v.reason}`);
        return report({ ...base, n: job.n, ok: false, refused: true, note: `image refused: ${v.reason}` });
      }
      log("upload ok", session.id, job.n);
      return report({ ...base, n: job.n, ok: true });
    } catch (e) {
      log("upload check failed", session.id, e.message);
      return report({ ...base, n: job.n, ok: false, note: "couldn't check that image. Try again" });
    }
  }

  if (job.type === "image") {
    const img = session.images[job.n];
    try {
      const v = await reviewImagePrompt(img.prompt, img.withClawd);
      if (!v.allow) {
        telegram(`🛡️ image blocked for ${short(session.wallet)}: ${v.reason}\nprompt: ${img.prompt.slice(0, 200)}`);
        return report({ ...base, n: job.n, ok: false, refused: true, note: `image refused: ${v.reason}` });
      }
      const b64 = await generateImage(img.prompt, img.withClawd);
      log("image", session.id, job.n, `${Math.round(b64.length / 1365)}KB`);
      return report({ ...base, n: job.n, ok: true, b64 });
    } catch (e) {
      log("image failed", session.id, e.message);
      return report({ ...base, n: job.n, ok: false, refused: !!e.refused, note: e.refused ? "image refused by the image model's safety filter" : "image generation failed — try again" });
    }
  }

  if (job.type === "video") {
    const vid = session.images[job.n];
    const generated = vid?.source !== "upload";
    const fail = (note, refused = false) => report({ ...base, n: job.n, ok: false, refused, note });
    try {
      if (!vid) throw new Error("no such video slot");
      let raw;
      if (generated) {
        const v = await reviewImagePrompt(vid.prompt, vid.withClawd, "video");
        if (!v.allow) {
          telegram(`🛡️ video blocked for ${short(session.wallet)}: ${v.reason}\nprompt: ${vid.prompt.slice(0, 200)}`);
          return fail(`video refused: ${v.reason}`, true);
        }
        raw = await generateVideo(vid.prompt, vid.withClawd);
      } else {
        raw = await download(vid.url);
      }
      const p = await prepareVideo(raw);
      const v = await reviewVideo({ frames: p.frames, transcript: p.transcript, prompt: generated ? vid.prompt : null });
      if (!v.allow) {
        telegram(`🛡️ ${generated ? "generated" : "uploaded"} video blocked for ${short(session.wallet)}: ${v.reason}`);
        return fail(`video refused: ${v.reason}`, true);
      }
      const url = await storeVideo(api, session.id, job.n, p.mp4);
      log("video ok", session.id, job.n, `${p.seconds}s ${Math.round(p.mp4.length / 1024)}KB ${p.frames.length} frames`);
      return report({ ...base, n: job.n, ok: true, url, sha256: p.sha256, transcript: p.transcript, seconds: p.seconds });
    } catch (e) {
      log("video failed", session.id, job.n, e.message);
      if (e.refused) return fail("video refused by Grok's safety filter", true);
      return fail(e.userNote || (generated ? "video generation failed. Try again" : "couldn't check that video. Try again"));
    }
  }

  if (job.type === "post") {
    const prior = ledger()[session.id];
    if (prior?.inflight) {
      // An earlier attempt reached X and never came back. It may be live —
      // never risk a second copy; a human checks.
      telegram(`⚠️ session ${session.id.slice(0, 6)}: a post attempt timed out and may be live. Check @clawdbotatg. Not retrying.`);
      return report({ ...base, ok: false, note: "your tweet may already be posting. Check @clawdbotatg before trying again." });
    }
    if (prior) return report({ ...base, ok: true, tweetId: prior.id, url: prior.url, text: prior.text });
    if (existsSync(PAUSE_FILE)) return report({ ...base, ok: false, note: "posting is paused right now. Try again in a bit." });

    const g = guardTweet(session.draft);
    if (!g.ok) return report({ ...base, ok: false, note: `can't post: ${g.problems.join("; ")}` });
    const img = session.attachImage !== null ? session.images[session.attachImage] : null;
    const isVid = img?.kind === "video";
    if (img && !isVid && !imageB64) return report({ ...base, ok: false, note: "couldn't load the attached image — detach it or try again" });
    // The video must be byte-for-byte the one that passed review.
    let mp4 = null;
    if (isVid) {
      try {
        mp4 = await download(img.url);
        if (sha256(mp4) !== img.sha256) throw new Error("hash mismatch");
      } catch (e) {
        log("video load failed", session.id, e.message);
        return report({ ...base, ok: false, note: "couldn't load the attached video. Detach it or try again" });
      }
    }

    let v;
    try {
      const video = isVid ? { frames: await framesFromMp4(mp4), transcript: img.transcript || "", prompt: img.source !== "upload" ? img.prompt : null } : null;
      v = await reviewTweet(g.text, img && !isVid ? imageB64 : null, img && !isVid && img.source !== "upload" ? img.prompt : null, video);
    } catch (e) {
      log("review failed", session.id, e.message);
      return report({ ...base, ok: false, note: "the safety check didn't run — try again" });
    }
    if (!v.allow) {
      log("post BLOCKED", session.id, v.reason);
      telegram(`🛡️ tweet blocked for ${short(session.wallet)}: ${v.reason}\n\n${g.text}`);
      return report({ ...base, ok: false, note: `blocked by the safety check: ${v.reason} — ask clawd for a different take.` });
    }

    // Mark it in flight BEFORE calling X: if we never hear back, no retry
    // (from this session or a re-queued job) can post it twice.
    recordPost(session.id, { inflight: true, at: Date.now() });
    try {
      const t = await withTimeout(postTweet(g.text, img && !isVid ? imageB64 : null, mp4), mp4 ? X_VIDEO_TIMEOUT_MS : X_TIMEOUT_MS);
      recordPost(session.id, { id: t.id, url: t.url, text: g.text, wallet: session.wallet, at: Date.now() });
      log("POSTED", session.id, t.url);
      const dry = process.env.DRY_RUN_POST === "1";
      // No tweet text here: clawd-twitter's fully-tooled agents read this log, and the
      // text was steered by a stranger. Ids and numbers only.
      if (!dry) recordInPostedLog({ id: t.id, url: t.url, wallet: session.wallet, cv: session.pricePaid });
      telegram(`${dry ? "[dry run] " : ""}🦞 ${short(session.wallet)} posted (${Number(session.pricePaid).toLocaleString("en-US")} CV)\n${t.url}`);
      return report({ ...base, ok: true, tweetId: t.id, url: t.url, text: g.text });
    } catch (e) {
      log("post failed", session.id, e.message);
      if (e.notPosted || e.data || typeof e.code === "number") { // X said no / the composer stopped before Post (not ECONNRESET etc.)
        // X answered with an error: nothing posted, safe to try again.
        recordPost(session.id, null);
        // The browser's X login is gone: recheck now, so the desk closes and this
        // session gets its time back when the login returns.
        if (e.signedOut) {
          lastX = 0;
          telegram(`❌ ${short(session.wallet)}'s tweet didn't go out (session ${session.id.slice(0, 6)}, ${Number(session.pricePaid).toLocaleString("en-US")} CV): ${e.message}.`);
          return report({ ...base, ok: false, note: "clawd's X login is down, so your tweet didn't go out. Nothing was posted. Austin has been pinged, and your session gets its time back when it's fixed." });
        }
        // A paid tweet that didn't go out: Austin hears about it (2026-10-01, one
        // failed silently and the session ran out before the buyer retried).
        telegram(`❌ ${short(session.wallet)}'s tweet didn't go out (session ${session.id.slice(0, 6)}, ${Number(session.pricePaid).toLocaleString("en-US")} CV): ${String(e.data?.detail || e.message).slice(0, 200)}. Nothing posted; they can retry until the session ends.`);
        return report({ ...base, ok: false, note: `X rejected the post: ${String(e.data?.detail || e.message).slice(0, 200)}` });
      }
      // Timeout / network: it may have landed. Keep the in-flight mark.
      telegram(`⚠️ session ${session.id.slice(0, 6)}: X didn't answer (${e.message}). The tweet may be live. Check @clawdbotatg.`);
      return report({ ...base, ok: false, note: "X didn't answer. Your tweet may be live. Check @clawdbotatg before trying again." });
    }
  }
}

// One poller feeds a bounded pool. Idle it polls every IDLE_POLL_MS; while
// the site reports someone mid-session ("hot") it polls every second.
const IDLE_POLL_MS = Number(process.env.IDLE_POLL_MS || 20_000);
let running = 0;

// clawd tweeted outside this site → restart the auction (checked every loop; a
// file stat is free).
async function watchClawdTweets() {
  const fresh = newClawdTweets();
  if (!fresh.length) return;
  const at = Math.max(...fresh.map(t => t.at));
  try {
    await api("/api/worker/reset", { at });
    log("price reset: clawd tweeted", fresh.map(t => `${t.kind} ${t.url}`).join(", "));
  } catch (e) {
    log("price reset failed", e.message);
  }
}

// Graceful restart: on SIGTERM stop claiming, let in-flight jobs finish
// (launchd's ExitTimeOut gives us 5 minutes), then exit. A kill mid-job used
// to strand a paying user's turn until the 6-minute timeout.
let stopping = false;
process.on("SIGTERM", async () => {
  if (stopping) return;
  stopping = true;
  log(`SIGTERM: finishing ${running} job(s), then exiting`);
  while (running > 0) await sleep(500);
  log("drained, exiting");
  process.exit(0);
});

// Creator scores: every 5 minutes, read engagement for paid tweets that are
// due (the site decides when: lib/score.ts nextCheckAt) and hand it back.
const SCORE_EVERY_MS = 5 * 60 * 1000;
let lastScore = 0;
async function scoreTweets() {
  if (Date.now() - lastScore < SCORE_EVERY_MS) return;
  lastScore = Date.now();
  try {
    let { due } = await api("/api/worker/scores", {});
    if (!due.length || process.env.DRY_RUN_POST === "1") return;
    const { metrics, read } = await tweetMetrics(due);
    recordXReads(read);
    await api("/api/worker/scores", { results: metrics });
    log(`scored ${due.length} tweet(s)`);
  } catch (e) {
    log("scoring failed", e.message);
  }
}

// Claude health. A tiny test call every 10 minutes (every 2 while down), so a
// dead login is found here — not by someone who just burned CV. While no
// login works the worker reports unhealthy and the site stops selling; when
// Claude comes back, live sessions get the lost minutes back.
let claudeOk = true, downSince = 0, lastProbe = 0;
// One ping per outage let a five-week outage go unseen (11-02 to 12-09), so a
// standing outage says so again every day until it's fixed.
const stillDown = reminder(24 * 60 * 60 * 1000);

// Year-long tokens die as quietly as logins did. From 30 days out, say so weekly.
const tokenCheck = reminder(24 * 60 * 60 * 1000), tokenNag = reminder(7 * 24 * 60 * 60 * 1000);
function checkTokens() {
  if (!tokenCheck.due()) return;
  const soon = tokenDaysLeft(join(STATE, "tokens.json")).filter(t => t.daysLeft <= 30);
  if (!soon.length || !tokenNag.due()) return;
  const list = soon.map(t => `${t.name}: ${t.daysLeft > 0 ? `about ${t.daysLeft} days left` : "may already be expired"}`).join("\n");
  log("TOKENS EXPIRING", list.replace(/\n/g, ", "));
  telegram(`⏳ Claude tokens for x.larv.ai expire soon. Make new ones with \`claude setup-token\` and replace them in the harness env file.\n${list}`);
}

async function probeClaude() {
  const every = claudeOk ? 10 * 60 * 1000 : 2 * 60 * 1000;
  if (Date.now() - lastProbe < every || running > 0) return;
  lastProbe = Date.now();
  let ok = false;
  try {
    ok = /ok/i.test(await runClaude(join(AGENT_DIR, "PING.md"), "health check"));
  } catch (e) {
    log("claude probe failed", e.message);
  }
  ok = ok && loginsLeft();
  if (!ok && !claudeOk && stillDown.due()) {
    const days = Math.max(1, Math.round((Date.now() - downSince) / 86400000));
    log("CLAUDE STILL DOWN", days, "day(s)");
    telegram(`🔴 still down: no Claude login has worked for ${days} day(s). x.larv.ai is not selling sessions.\n${loginSummary()}`);
  }
  if (ok === claudeOk) return;
  claudeOk = ok;
  if (!ok) {
    downSince = Date.now();
    stillDown.reset();
    log("CLAUDE DOWN", loginSummary());
    telegram(`🔴 no Claude login works. x.larv.ai stopped selling sessions.\n${loginSummary()}`);
  } else {
    const lost = Date.now() - downSince;
    log("claude back after", Math.round(lost / 1000), "s");
    try {
      const { extended } = await api("/api/worker/extend", { ms: Math.min(lost, MAX_EXTEND_MS) });
      telegram(`🟢 Claude is back (down ${Math.round(lost / 60000)} min). x.larv.ai is selling again; ${extended} live session(s) got the time back.`);
    } catch (e) {
      log("extend failed", e.message);
    }
  }
}

// X health. $CLAWD tweets post through a Chrome window signed in as
// @clawdbotatg (composer.mjs). Nothing else keeps that browser running or
// signed in, so check it here: at start (which also launches it after a
// reboot), every 30 minutes, every 2 while down. Down = the desk stops
// selling, same as a dead Claude. A signed-out browser counts at once; a page
// that didn't load has to fail twice in a row. Each good check saves the login
// to the Keychain; a signed-out browser gets that copy back before we give up.
const X_DOWN = join(STATE, "x-down.json"); // outage start, kept across restarts
let xOk = true, xDownSince = 0, xFails = 0, lastX = 0;
try { xDownSince = JSON.parse(readFileSync(X_DOWN, "utf8")).since; xOk = false; } catch {}
const xStillDown = reminder(24 * 60 * 60 * 1000);
const X_FIX = "Sign in to x.com as @clawdbotatg in clawd's Chrome on the Mac (the window on port 18800). The worker notices within 2 minutes.";

async function probeX() {
  const every = xOk && !xFails ? 30 * 60 * 1000 : 2 * 60 * 1000;
  if (Date.now() - lastX < every) return;
  lastX = Date.now();
  const r = await composerReady().catch(e => ({ ok: false, why: e.message, sure: false }));
  xFails = r.ok ? 0 : xFails + 1;
  const ok = r.ok || (xOk && !r.sure && xFails < 2);
  if (!r.ok) log("x probe failed", r.why);
  if (r.saved) log("x login saved to the Keychain");
  if (r.restored) {
    log("X LOGIN RESTORED from the Keychain");
    telegram("🔁 clawd's Chrome lost its X login. The worker put the saved one back and the composer opens again.");
  }
  if (!ok && !xOk && xStillDown.due()) {
    const days = Math.max(1, Math.round((Date.now() - xDownSince) / 86400000));
    log("X STILL DOWN", days, "day(s)");
    telegram(`🔴 still down: clawd's X login hasn't worked for ${days} day(s) (${r.why}). x.larv.ai is not selling sessions.\n${X_FIX}`);
  }
  if (ok === xOk) return;
  xOk = ok;
  if (!ok) {
    xDownSince = Date.now();
    writeFileSync(X_DOWN, JSON.stringify({ since: xDownSince }));
    xStillDown.reset();
    log("X DOWN", r.why);
    telegram(`🔴 ${r.why}. $CLAWD tweets can't post, so x.larv.ai stopped selling sessions.\n${X_FIX}`);
  } else {
    const lost = Date.now() - xDownSince;
    rmSync(X_DOWN, { force: true });
    log("x back after", Math.round(lost / 1000), "s");
    try {
      const { extended } = await api("/api/worker/extend", { ms: Math.min(lost, MAX_EXTEND_MS) });
      telegram(`🟢 clawd's X login is back (down ${Math.round(lost / 60000)} min). x.larv.ai is selling again; ${extended} live session(s) got the time back.`);
    } catch (e) {
      log("extend failed", e.message);
    }
  }
}
// The site refuses a longer give-back (app/api/worker/extend).
const MAX_EXTEND_MS = 7 * 24 * 60 * 60 * 1000;

async function poll() {
  newClawdTweets(); // prime the offset: start at the end of the log
  for (;;) {
    if (stopping) { await sleep(1000); continue; }
    await watchClawdTweets();
    await scoreTweets();
    await probeClaude();
    await probeX();
    checkTokens();
    if (running >= CONCURRENCY) { await sleep(500); continue; }
    let claimed;
    try {
      claimed = await api("/api/worker/claim", { paused: existsSync(PAUSE_FILE), healthy: claudeOk && loginsLeft() && xOk });
    } catch (e) {
      log("claim failed", e.message);
      await sleep(10_000);
      continue;
    }
    for (const e of claimed.events || []) telegram(e);
    if (!claimed.job) { await sleep(claimed.hot ? 1000 : IDLE_POLL_MS); continue; }
    running++;
    handle(claimed)
      .catch(e => log("job crashed", claimed.job.type, e.message))
      .finally(() => { running--; });
  }
}

log(`worker up → ${API} (${CONCURRENCY} at a time) · Claude logins: ${accountNames().join(", ") || "default"}`);
poll();
