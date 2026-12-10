// The isolated brain: `claude -p` on the subscription, with nothing to reach.
//
// Every prompt that lands here was written by an anonymous stranger who paid
// CV, so the child gets:
//   - no tools at all (--tools ""), no MCP, no settings files, no plugins
//   - no CLAUDE.md, no auto-memory: its only memory is agent/*.md
//   - a MINIMAL env built from scratch. The worker's own env (Twitter keys,
//     OpenAI key, worker secret) is never inherited, so there is nothing to
//     leak even if a prompt talks it into trying.
//   - an empty scratch dir as cwd, no session persistence
import { spawn } from "child_process";
import { mkdirSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { withAccount, tokenFor } from "./accounts.mjs";
import { telegram } from "./clawdtwitter.mjs";
import { redactSecrets } from "./guard.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
export const AGENT_DIR = join(HERE, "..", "agent");
const SANDBOX = join(HERE, "state", "sandbox");
mkdirSync(SANDBOX, { recursive: true });

export const MODEL = process.env.AGENT_MODEL || "claude-opus-5-5";
const CLAUDE_BIN = process.env.CLAUDE_BIN || "claude";
const TIMEOUT_MS = 4 * 60 * 1000;

export function childEnv(configDir) {
  const env = {
    PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
    HOME: process.env.HOME,
    // Not secrets, but the keychain lookup for the subscription login needs them.
    USER: process.env.USER,
    LOGNAME: process.env.LOGNAME,
    TMPDIR: process.env.TMPDIR,
    LANG: "en_US.UTF-8",
    CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1",
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
    CLAUDE_CODE_DISABLE_ORG_MEMORY: "1",
    CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS: "1",
    CLAUDE_CODE_DISABLE_BUNDLED_SKILLS: "1",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_AUTOUPDATER: "1",
  };
  // Which subscription login to bill (a ~/.clawd-accounts/<name> dir).
  const dir = configDir ?? process.env.AGENT_CLAUDE_CONFIG_DIR;
  if (dir) env.CLAUDE_CONFIG_DIR = dir;
  // A token account's own subscription token: the one credential the child
  // gets, and only because it can't run without it. It has no tools to read it.
  const token = tokenFor(dir);
  if (token) env.CLAUDE_CODE_OAUTH_TOKEN = token;
  return env;
}

export function claudeArgs(systemPromptFile, appendFile, streamJson = false) {
  const extra = appendFile ? ["--append-system-prompt-file", appendFile] : [];
  // Images need a structured message on stdin; text-only prompts stay plain.
  const io = streamJson
    ? ["--input-format", "stream-json", "--output-format", "stream-json", "--verbose"]
    : ["--output-format", "json"];
  return [
    "-p",
    "--model", MODEL,
    "--tools", "",
    "--strict-mcp-config",
    "--setting-sources", "",
    "--no-session-persistence",
    "--exclude-dynamic-system-prompt-sections",
    "--system-prompt-file", systemPromptFile,
    ...io,
    ...extra,
  ];
}

/** Run one prompt against a system-prompt file; resolves to the text result.
 * `images` are base64 JPEGs shown to the model alongside the prompt. */
export function runClaude(systemPromptFile, prompt, appendFile, images = []) {
  return withAccount(
    dir => runClaudeOn(dir, systemPromptFile, prompt, appendFile, images),
    (acct, kind) => telegram(`⚠️ Claude login "${acct}" failed (${kind === "auth" ? "signed out" : kind === "limit" ? "out of quota" : "busy"}). Switched to the next one.`),
  );
}

function runClaudeOn(configDir, systemPromptFile, prompt, appendFile, images) {
  const streamJson = images.length > 0;
  return new Promise((resolve, reject) => {
    const child = spawn(CLAUDE_BIN, claudeArgs(systemPromptFile, appendFile, streamJson), {
      cwd: SANDBOX,
      env: childEnv(configDir),
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "", err = "";
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("claude timed out")); }, TIMEOUT_MS);
    child.stdout.on("data", d => (out += d));
    child.stderr.on("data", d => (err += d));
    child.on("error", e => { clearTimeout(timer); reject(e); });
    // Errors travel to the log, Telegram and the buyer: never with a token in them.
    const fail = msg => reject(new Error(redactSecrets(msg)));
    child.on("close", code => {
      clearTimeout(timer);
      let d;
      try {
        d = streamJson
          ? out.split("\n").filter(Boolean).map(l => JSON.parse(l)).find(e => e.type === "result")
          : JSON.parse(out);
        if (!d) throw new Error("no result");
      } catch {
        return fail(`claude exited ${code}: ${(err || out).slice(0, 300)}`);
      }
      if (d.is_error || typeof d.result !== "string") {
        return fail(`claude error: ${String(d.result || d.subtype || err).slice(0, 300)}`);
      }
      resolve(d.result);
    });
    if (streamJson) {
      const content = [
        ...images.map(data => ({ type: "image", source: { type: "base64", media_type: "image/jpeg", data } })),
        { type: "text", text: prompt },
      ];
      child.stdin.end(JSON.stringify({ type: "user", message: { role: "user", content } }) + "\n");
    } else {
      child.stdin.end(prompt);
    }
  });
}
