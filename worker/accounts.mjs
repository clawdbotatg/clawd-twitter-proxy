// Which Claude subscription pays for clawd, and what to do when one dies.
//
// AGENT_CLAUDE_CONFIG_DIRS lists login dirs in order of preference. A call
// uses the first one that isn't cooling down; a login that's signed out or
// out of quota cools down and the call moves on to the next — the buyer never
// sees it. When none is usable, the worker reports itself unhealthy and the
// site stops selling sessions.
//
// A login is either a signed-in dir (dies ~30 days after each sign-in) or a
// TOKEN ACCOUNT: a one-year setup-token the harness keeps as
// CLAUDE_TOKEN_<NAME> in its .clawd-harness.env. We read that file where it
// lives (never copy the token here); a dir with a token doesn't need a sign-in.
import { createHash } from "crypto";
import { readFileSync, writeFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";

const DIRS = (process.env.AGENT_CLAUDE_CONFIG_DIRS || process.env.AGENT_CLAUDE_CONFIG_DIR || "")
  .split(",").map(s => s.trim()).filter(Boolean)
  .map(d => (d.includes("/") ? d : join(homedir(), ".clawd-accounts", d)));

// `down` = we already told Austin this login failed; stays set through every
// cool-down retry until a call on it succeeds, so one outage is one ping.
const state = new Map(DIRS.map(d => [d, { coolUntil: 0, reason: "", down: false }]));
const name = d => d.split("/").pop();

/** The setup-token for a login dir, or undefined for a plain signed-in dir.
 * Read fresh each call so a rotated token is picked up without a restart. */
export function tokenFor(dir) {
  if (!dir) return undefined;
  const key = "CLAUDE_TOKEN_" + name(dir).toUpperCase().replace(/[^A-Z0-9]+/g, "_");
  const file = process.env.HARNESS_ENV_FILE || join(homedir(), "clawd-harness", ".clawd-harness.env");
  let text;
  try { text = readFileSync(file, "utf8"); } catch { return undefined; }
  for (const line of text.split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && m[1] === key) return m[2].replace(/^(["'])(.*)\1$/, "$2") || undefined;
  }
  return undefined;
}

/** What an error means for the login that produced it. */
export function classify(message) {
  const m = String(message).toLowerCase();
  if (/not logged in|\/login|oauth|authenticat|unauthori|401|session expired/.test(m)) return { kind: "auth", coolMs: 30 * 60 * 1000 };
  if (/usage limit|limit reached|rate limit|429|quota|resets? at|credit balance/.test(m)) return { kind: "limit", coolMs: 60 * 60 * 1000 };
  if (/overloaded|529|503|timed out/.test(m)) return { kind: "busy", coolMs: 2 * 60 * 1000 };
  return null; // not the login's fault — don't switch
}

export function usable() {
  const now = Date.now();
  return DIRS.filter(d => state.get(d).coolUntil <= now);
}

export function healthy() {
  return DIRS.length === 0 || usable().length > 0;
}

export function cool(dir, kind, coolMs, detail) {
  const s = state.get(dir);
  if (!s) return;
  s.coolUntil = Date.now() + coolMs;
  s.reason = `${kind}: ${String(detail).slice(0, 120)}`;
}

export function summary() {
  const now = Date.now();
  return DIRS.map(d => {
    const s = state.get(d);
    return s.coolUntil > now ? `${name(d)} ✗ (${s.reason})` : `${name(d)} ✓`;
  }).join(", ");
}

/** Run fn(configDir) on the first usable login, falling through to the next
 * when a login fails for login reasons. onSwitch(name, kind) reports a switch,
 * once per outage — retries of a login that's still dead stay quiet. */
export async function withAccount(fn, onSwitch) {
  if (DIRS.length === 0) return fn(undefined);
  let lastErr;
  for (const dir of usable()) {
    try {
      const r = await fn(dir);
      state.get(dir).down = false;
      return r;
    } catch (e) {
      const c = classify(e.message);
      if (!c) throw e;
      cool(dir, c.kind, c.coolMs, e.message);
      const s = state.get(dir);
      if (!s.down) onSwitch?.(name(dir), c.kind);
      s.down = true;
      lastErr = e;
    }
  }
  throw lastErr || new Error("no Claude login is usable right now");
}

export const accountNames = () => DIRS.map(name);

/** A "say it again" timer: due(now) is true at most once per `everyMs`.
 * reset() starts the wait over (call it when the first alert goes out). */
export function reminder(everyMs) {
  let last = 0;
  return { due(now = Date.now()) { if (now - last < everyMs) return false; last = now; return true; }, reset(now = Date.now()) { last = now; } };
}

// Setup-tokens last a year and carry no readable expiry, so we remember when
// we first saw each one (by a short hash, never the token) and count from
// there. Tokens already in place when this shipped could be as old as the day
// token accounts were introduced, so they count from then: early, never late.
const TOKEN_LIFE_DAYS = 365;
const OLDEST_TOKEN = Date.parse("2026-10-06T00:00:00Z");
const DAY = 24 * 60 * 60 * 1000;

/** Days left on each token login: [{ name, daysLeft }]. `stateFile` keeps the
 * first-seen dates; a replaced token starts a fresh year. */
export function tokenDaysLeft(stateFile, now = Date.now()) {
  let seen, first = false;
  try { seen = JSON.parse(readFileSync(stateFile, "utf8")); } catch { seen = {}; first = true; }
  const out = [];
  let changed = false;
  for (const dir of DIRS) {
    const token = tokenFor(dir);
    if (!token) continue;
    const fp = createHash("sha256").update(token).digest("hex").slice(0, 12);
    if (seen[name(dir)]?.fp !== fp) {
      seen[name(dir)] = { fp, since: first ? Math.min(OLDEST_TOKEN, now) : now };
      changed = true;
    }
    out.push({ name: name(dir), daysLeft: Math.floor((seen[name(dir)].since + TOKEN_LIFE_DAYS * DAY - now) / DAY) });
  }
  if (changed) try { writeFileSync(stateFile, JSON.stringify(seen, null, 2)); } catch {}
  return out;
}
