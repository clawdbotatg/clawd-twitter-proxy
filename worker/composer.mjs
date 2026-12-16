// Post through X's own web composer, in the Chrome profile signed in as
// @clawdbotatg. Needed for $CLAWD: X attaches the token + chart only when the
// cashtag is PICKED from the composer's dropdown. The API has no way to do it
// ("base:<address>" in API text links the ticker but shows no chart).
//
// Fails closed: if our token isn't in the dropdown, or the box doesn't hold
// exactly the tweet, nothing is posted (err.notPosted). Only after the Post
// click is the outcome uncertain.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { chromium } from "playwright-core";
import { CLAWD_TOKEN } from "./guard.mjs";

const CDP = process.env.CLAWD_CHROME_CDP || "http://127.0.0.1:18800";
const CHROME_APP = "/Applications/Google Chrome.app";
const PROFILE = process.env.CLAWD_CHROME_PROFILE || `${process.env.HOME}/.openclaw/browser/openclaw/user-data`;
const CASHTAG_RE = /\$CLAWD\b/gi;
// The dropdown shows the address shortened: "0x9f86…6b07".
const OURS = [CLAWD_TOKEN.slice(0, 6), CLAWD_TOKEN.slice(-4)];

export const needsComposer = text => /\$CLAWD\b/i.test(text);

function notPosted(msg) {
  const e = new Error(msg);
  e.notPosted = true;
  return e;
}

async function connect() {
  try {
    return await chromium.connectOverCDP(CDP);
  } catch {}
  // Started HIDDEN and in the background (`open -g -j`): this browser is a tool,
  // nobody looks at it. Launched plainly it put a window on screen, and with no
  // window left open every 2-minute check made a new one — over a live call
  // (2026-12-14). Hidden, its one window stays open and out of sight, and our
  // pages are tabs in it. To sign in by hand: Cmd-Tab to the second Chrome.
  // `-n`: a second copy next to the user's own Chrome, which uses the same app.
  const port = new URL(CDP).port;
  spawn("/usr/bin/open", ["-g", "-j", "-n", "-a", CHROME_APP, "--args", `--user-data-dir=${PROFILE}`,
    "--profile-directory=Default", `--remote-debugging-port=${port}`, "--remote-allow-origins=*", "--no-first-run"],
  { detached: true, stdio: "ignore", env: { HOME: process.env.HOME, PATH: "/usr/bin:/bin", USER: process.env.USER } }).unref();
  for (let i = 0; i < 40; i++) {
    await new Promise(r => setTimeout(r, 500));
    try {
      return await chromium.connectOverCDP(CDP);
    } catch {}
  }
  throw notPosted("clawd's browser didn't start");
}

// X keeps the session in this cookie. Without it every compose page is the sign-in wall.
export const signedIn = cookies => cookies.some(c => c.name === "auth_token" && c.value);
const SIGNED_OUT = "@clawdbotatg is signed out of X in clawd's Chrome";

// A spare copy of the X login, in the macOS Keychain. Chrome 158 threw away
// every cookie in this profile on its first launch (2026-12-12: it changed the
// cookie key for profiles outside Chrome's default folder), and only a human
// with the phone could sign back in. Saved after each good check, put back
// when the browser turns up signed out. Never on disk, never in the repo.
const SPARE = { service: "clawd-x-session", account: "clawdbotatg" };
const KEEP = ["auth_token", "ct0", "twid", "kdt"];
const sha = s => createHash("sha256").update(s).digest("hex");
let savedSha = "", deadSha = "";

export async function saveLogin(ctx, { url = "https://x.com", names = KEEP, spare = SPARE } = {}) {
  const keep = (await ctx.cookies(url)).filter(c => names.includes(c.name))
    .map(({ name, value, domain, path, expires, httpOnly, secure, sameSite }) => ({ name, value, domain, path, expires, httpOnly, secure, sameSite }));
  if (!keep.length) return false;
  const blob = Buffer.from(JSON.stringify(keep)).toString("base64");
  if (sha(blob) === savedSha) return false;
  // Through stdin: a secret on a command line shows in `ps`.
  const r = spawnSync("/usr/bin/security", ["-i"], { input: `add-generic-password -U -s ${spare.service} -a ${spare.account} -w ${blob}\n` });
  if (r.status !== 0) throw new Error("couldn't save the X login to the Keychain");
  savedSha = sha(blob);
  return true;
}

/** Puts the saved login back. → a tag for that copy, or "" when there is none
 * (or it's the one already known dead). */
export async function restoreLogin(ctx, { spare = SPARE } = {}) {
  const r = spawnSync("/usr/bin/security", ["find-generic-password", "-s", spare.service, "-a", spare.account, "-w"], { encoding: "utf8" });
  const blob = r.status === 0 ? r.stdout.trim() : "";
  if (!blob || sha(blob) === deadSha) return "";
  await ctx.addCookies(JSON.parse(Buffer.from(blob, "base64").toString()));
  return sha(blob);
}

function signedOut() {
  const e = notPosted(SIGNED_OUT);
  e.signedOut = true;
  return e;
}

// Where a failed attempt's screenshot goes (gitignored), so a bail can be read later.
const SHOTS = new URL("./state/composer/", import.meta.url).pathname;

// One composer at a time: they'd fight over focus and the dropdown.
let chain = Promise.resolve();
// `findPosted(text, sinceMs)` → {id, url} | null: looks the tweet up on our
// timeline, for when X's reply to the Post click can't be read.
export function composerPost(text, jpegB64, findPosted, mp4 = null) {
  const run = chain.then(() => postWithRetry(text, jpegB64, findPosted, mp4));
  chain = run.catch(() => {});
  return run;
}

// Can a $CLAWD tweet post right now? Starts the browser if it isn't up, then
// loads the composer in a hidden tab and stops before typing. The worker
// asks this on a timer so a dead X login closes the desk (2026-12-12: the
// browser hadn't run since a reboot, came up signed out, and a buyer found out
// at the Post click). → { ok, why, sure }; `sure` = signed out, not a flaky page.
export function composerReady() {
  const run = chain.then(ready);
  chain = run.catch(() => {});
  return run;
}

const WALL_RE = /\/(login|onboarding)\b/;

// The health check's look at the composer, in a HIDDEN tab (Chrome's
// Target.createTarget {hidden}): a real tab in the signed-in browser that is in
// no window, so nothing shows on screen whatever state the browser is in. The
// first version opened an ordinary tab, and when this Chrome had been started
// with no window that made one pop up every 30 minutes (2026-12-15). A hidden
// tab gets X's narrow layout: the composer is a full page, not a dialog.
// → "open" | "wall" (sign-in page) | "none"; throws when hidden tabs aren't there.
async function lookHidden() {
  const { webSocketDebuggerUrl } = await (await fetch(`${CDP}/json/version`, { signal: AbortSignal.timeout(5000) })).json();
  const ws = new WebSocket(webSocketDebuggerUrl);
  const waiting = new Map();
  let n = 0, targetId;
  const send = (method, params = {}, sessionId) => new Promise((ok, no) => {
    const id = ++n;
    const t = setTimeout(() => (waiting.delete(id), no(new Error(`${method} timed out`))), 10_000);
    waiting.set(id, r => (clearTimeout(t), r.error ? no(new Error(r.error.message)) : ok(r.result)));
    ws.send(JSON.stringify({ id, method, params, sessionId }));
  });
  ws.onmessage = m => {
    const d = JSON.parse(m.data);
    const got = d.id && waiting.get(d.id);
    if (got) (waiting.delete(d.id), got(d));
  };
  try {
    await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = () => no(new Error("no CDP socket")); });
    ({ targetId } = await send("Target.createTarget", { url: "about:blank", hidden: true }));
    const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
    await send("Page.navigate", { url: "https://x.com/compose/post" }, sessionId);
    const expr = `JSON.stringify([location.href, !!document.querySelector('[data-testid="tweetTextarea_0"]')])`;
    for (const end = Date.now() + 30_000; Date.now() < end;) {
      await new Promise(r => setTimeout(r, 500));
      const r = await send("Runtime.evaluate", { expression: expr, returnByValue: true }, sessionId).catch(() => null);
      const [url, box] = r?.result?.value ? JSON.parse(r.result.value) : [];
      if (box) return "open";
      if (url && WALL_RE.test(new URL(url).pathname)) return "wall";
    }
    return "none";
  } finally {
    if (targetId) await send("Target.closeTarget", { targetId }).catch(() => {});
    ws.close();
  }
}

// The same look in an ordinary tab, the way a post opens it.
async function lookOnScreen(ctx) {
  const page = await ctx.newPage();
  try {
    await page.goto("https://x.com/compose/post", { waitUntil: "domcontentloaded", timeout: 30_000 });
    await page.locator('[role="dialog"] [data-testid="tweetTextarea_0"]').waitFor({ timeout: 20_000 });
    return "open";
  } catch {
    return WALL_RE.test(page.url()) ? "wall" : "none";
  } finally {
    await page.close({ runBeforeUnload: false }).catch(() => {});
  }
}

async function ready() {
  let browser;
  try {
    browser = await connect();
  } catch (e) {
    return { ok: false, why: e.message, sure: false };
  }
  try {
    const ctx = browser.contexts()[0];
    let restored = "";
    if (!signedIn(await ctx.cookies("https://x.com"))) {
      restored = await restoreLogin(ctx).catch(() => "");
      if (!restored) return { ok: false, why: SIGNED_OUT, sure: true };
    }
    // Hidden tab first; the on-screen one only if this Chrome can't make one.
    const seen = await lookHidden().catch(() => "") || await lookOnScreen(ctx);
    if (seen === "open") {
      const saved = await saveLogin(ctx).catch(e => (console.log(new Date().toISOString(), e.message), false));
      return { ok: true, restored: !!restored, saved };
    }
    // X answered a dead session with its sign-in wall.
    if (restored || seen === "wall") {
      if (restored) deadSha = restored;
      return { ok: false, why: restored ? `${SIGNED_OUT}, and the saved login no longer works` : SIGNED_OUT, sure: true };
    }
    return { ok: false, why: "X's composer didn't open", sure: false };
  } catch (e) {
    return { ok: false, why: e.message, sure: false };
  } finally {
    await browser.close().catch(() => {});
  }
}

// X's composer is flaky (2026-10-01: the chart card didn't show in time once,
// and the paid tweet never went out). Everything before Post is a dry run, so a
// notPosted bail gets one more go on a fresh page. A failure after the Post
// click is never retried.
async function postWithRetry(text, jpegB64, findPosted, mp4) {
  try {
    return await post(text, jpegB64, 1, findPosted, mp4);
  } catch (e) {
    if (!e.notPosted || e.afterClick || e.signedOut) throw e;
    try {
      return await post(text, jpegB64, 2, findPosted, mp4);
    } catch (e2) {
      if (e2.notPosted && e2.message !== e.message) e2.message = `${e2.message} (first try: ${e.message})`;
      throw e2;
    }
  }
}

const flat = s => s.replace(/\s+/g, " ").trim();

async function post(text, jpegB64, attempt, findPosted, mp4) {
  const browser = await connect();
  const ctx = browser.contexts()[0];
  if (!signedIn(await ctx.cookies("https://x.com").catch(() => [])) && !(await restoreLogin(ctx).catch(() => ""))) {
    await browser.close().catch(() => {});
    throw signedOut();
  }
  const page = await ctx.newPage();
  try {
    await page.goto("https://x.com/compose/post", { waitUntil: "domcontentloaded", timeout: 30_000 });
    const dialog = page.locator('[role="dialog"]');
    const box = dialog.locator('[data-testid="tweetTextarea_0"]');
    try {
      await box.waitFor({ timeout: 20_000 });
    } catch {
      if (/\/(login|onboarding)\b/.test(page.url())) throw signedOut();
      throw notPosted("X's composer didn't open");
    }
    await box.click();

    // Every keystroke must land in the editor. Anywhere else, X reads them as
    // shortcuts (l = like, t = repost, …), so stop the moment focus leaves it.
    const type = async (str, delay) => {
      if (!(await box.evaluate(el => el.contains(document.activeElement)))) throw notPosted("lost focus in X's composer");
      await page.keyboard.type(str, { delay });
    };
    const parts = text.split(CASHTAG_RE);
    for (let i = 0; i < parts.length; i++) {
      let seg = parts[i];
      // The pick leaves a trailing space: reuse it, or drop it before punctuation.
      if (i > 0 && seg.startsWith(" ")) seg = seg.slice(1);
      else if (i > 0 && seg && !/^\s/.test(seg)) await page.keyboard.press("Backspace");
      if (seg) await type(seg, 15);
      if (i === parts.length - 1) break;
      await type("$CLAWD", 60);
      const rows = page.locator(`#${await box.getAttribute("aria-controls")} [data-testid="typeaheadResult"]`);
      try {
        await rows.first().waitFor({ timeout: 10_000 });
      } catch {
        throw notPosted("X's cashtag picker didn't open for $CLAWD");
      }
      await page.waitForTimeout(500); // let the list settle before reading it
      const idx = (await rows.allInnerTexts()).findIndex(t => t.includes(OURS[0]) && t.includes(OURS[1]));
      if (idx < 0) throw notPosted("our $CLAWD (Base 0x9f86…6b07) isn't in X's cashtag picker");
      // Pick with the keyboard: clicking the row can pull focus out of the editor.
      for (let k = 0; k < idx; k++) await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Enter");
      await page.waitForTimeout(300);
    }

    // The pick attaches the token's chart card; that card is the whole point.
    if (parts.length > 1) {
      try {
        await dialog.locator('[aria-label="Cashtag attachments"]').filter({ hasText: "clawd.atg.eth" }).first().waitFor({ timeout: 20_000 });
      } catch {
        throw notPosted("X didn't attach the $CLAWD chart");
      }
    }

    const typed = await box.innerText();
    if (flat(typed) !== flat(text.replace(CASHTAG_RE, "$CLAWD"))) throw notPosted(`the composer didn't take the text cleanly (got: ${flat(typed).slice(0, 80)})`);

    if (jpegB64) {
      // The chart card has its own logo <img>; count past it.
      const imgs = dialog.locator('[data-testid="attachments"] img');
      const before = await imgs.count();
      await dialog.locator('input[data-testid="fileInput"]').setInputFiles({ name: "clawd.jpg", mimeType: "image/jpeg", buffer: Buffer.from(jpegB64, "base64") });
      try {
        await page.waitForFunction(([sel, n]) => document.querySelectorAll(sel).length > n,
          ['[role="dialog"] [data-testid="attachments"] img', before], { timeout: 30_000 });
      } catch {
        throw notPosted("the image didn't attach in X's composer");
      }
    }

    if (mp4) {
      const vids = dialog.locator('[data-testid="attachments"] video');
      const before = await vids.count();
      await dialog.locator('input[data-testid="fileInput"]').setInputFiles({ name: "clawd.mp4", mimeType: "video/mp4", buffer: mp4 });
      try {
        await page.waitForFunction(([sel, n]) => document.querySelectorAll(sel).length > n,
          ['[role="dialog"] [data-testid="attachments"] video', before], { timeout: 60_000 });
      } catch {
        throw notPosted("the video didn't attach in X's composer");
      }
    }

    const button = dialog.locator('[data-testid="tweetButton"]');
    try {
      // Post stays disabled while X uploads and processes a video.
      await page.waitForFunction(el => el && el.getAttribute("aria-disabled") !== "true", await button.elementHandle(), { timeout: mp4 ? 150_000 : 30_000 });
    } catch {
      throw notPosted("X's Post button stayed disabled");
    }

    if (process.env.DRY_RUN_POST === "1") {
      if (process.env.COMPOSER_SHOT) await page.screenshot({ path: process.env.COMPOSER_SHOT });
      const id = `dry${Date.now()}`;
      return { id, url: `https://x.com/clawdbotatg/status/${id}` };
    }

    // X's reply to the click names the new tweet. Each picked cashtag counts as
    // a long "base:0x…", so a tweet can go out as a note tweet (CreateNoteTweet);
    // 2026-10-01 we only watched CreateTweet and called a live tweet failed. Log
    // every GraphQL call after the click, and fall back to our timeline.
    const seen = [];
    page.on("response", r => { const m = r.url().match(/\/graphql\/[^/]+\/(\w+)/); if (m) seen.push(`${m[1]} ${r.status()}`); });
    const created = page.waitForResponse(r => /\/Create(Note)?Tweet\b/.test(r.url()), { timeout: 30_000 }).catch(() => null);
    const clickedAt = Date.now();
    await button.click();
    const res = await created;
    const body = res ? await res.text().catch(() => "") : "";
    let json = null;
    try { json = JSON.parse(body); } catch {}
    let id = json?.data?.create_tweet?.tweet_results?.result?.rest_id || json?.data?.notetweet_create?.tweet_results?.result?.rest_id || body.match(/"rest_id":"(\d+)"/)?.[1];
    // Only a clear error with no tweet data means nothing posted.
    if (!id && json?.errors?.length && !json?.data?.create_tweet && !json?.data?.notetweet_create) {
      const e = notPosted(json.errors[0].message || "X refused the post");
      e.afterClick = true;
      throw e;
    }
    if (!id && findPosted) {
      console.log(new Date().toISOString(), "composer: no tweet id in X's reply", res ? res.status() : "(none)", "· saw:", seen.join(", ") || "nothing");
      for (let i = 0; i < 9 && !id; i++) {
        await page.waitForTimeout(5_000);
        id = (await findPosted(text, clickedAt - 60_000).catch(() => null))?.id;
      }
      if (id) console.log(new Date().toISOString(), "composer: found it on the timeline", id);
    }
    // Anything else is unknown: the caller keeps the in-flight mark (no double post).
    if (!id) throw new Error(`X answered ${res ? res.status() : "nothing"} and the tweet isn't on the timeline yet. It may be live`);
    return { id, url: `https://x.com/clawdbotatg/status/${id}` };
  } catch (e) {
    if (e.notPosted) {
      try {
        mkdirSync(SHOTS, { recursive: true });
        await page.screenshot({ path: `${SHOTS}${Date.now()}-try${attempt}.png` });
      } catch {}
    }
    throw e;
  } finally {
    await page.close({ runBeforeUnload: false }).catch(() => {});
    await browser.close().catch(() => {}); // disconnects; the browser keeps running
  }
}
