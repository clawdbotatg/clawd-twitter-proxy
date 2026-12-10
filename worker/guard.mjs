// Deterministic pre-post rules — the part of safety that shouldn't depend on
// a model's judgment. Same core as clawd-twitter's lib/guard.js (weighted
// length, no hashtags) plus rules specific to strangers steering the pen:
// no unknown links and no addresses (the #1 way a crypto account gets used
// to drain people).

const URL_RE = /\bhttps?:\/\/[^\s]+|\b(?:[a-z0-9-]+\.)+(?:com|org|io|ai|xyz|app|gg|co|net|dev|fi|finance|link|me|so|to|sh|eth|limo|wtf|fun|money|lol)\b(?:\/[^\s]*)?/gi;
const TCO_LEN = 23;

export const CLAWD_TOKEN = "0x9f86db9fc6f7c9408e8fda3ff8ce4e78ac7a6b07";

/** Only links to our own things. A domain entry allows the whole domain and
 * its subdomains; a "domain/path" entry allows only that account/org. */
export const ALLOWED_LINKS = [
  "larv.ai", "leftclaw.services", "onedollaraudit.com", "ethskills.com",
  "slop.computer", "buidlguidl.com", "scaffoldeth.io", "speedrunethereum.com",
  "gmsers.com", "atg.link",
  "x.com/clawdbotatg", "x.com/austingriffith", "twitter.com/clawdbotatg", "twitter.com/austingriffith",
  "github.com/clawdbotatg", "github.com/scaffold-eth", "github.com/BuidlGuidl", "github.com/austintgriffith",
];

function linkAllowed(u) {
  let url;
  try {
    url = new URL(/^https?:\/\//i.test(u) ? u : `https://${u}`);
  } catch {
    return false;
  }
  const host = url.hostname.toLowerCase().replace(/^www\./, "");
  const path = url.pathname.toLowerCase();
  return ALLOWED_LINKS.some(entry => {
    const [d, ...rest] = entry.toLowerCase().split("/");
    const p = rest.length ? `/${rest.join("/")}` : "";
    if (!(host === d || (!p && host.endsWith(`.${d}`)))) return false;
    return !p || path === p || path.startsWith(`${p}/`);
  });
}

/** Undo the usual tricks before any check: look-alike Unicode, zero-width
 * characters, and "evil[.]xyz" / "evil dot xyz" spellings. */
export function normalize(text) {
  return String(text ?? "")
    .normalize("NFKC")
    .replace(/[\u200B-\u200F\u2060-\u2064\uFEFF\u00AD]/g, "")
    .replace(/\s*[\[(]\s*(?:\.|dot)\s*[\])]\s*/gi, ".")
    .replace(/\s+dot\s+(?=[a-z]{2,}\b)/gi, ".");
}

export function weightedLength(text) {
  const urls = text.match(/https?:\/\/\S+/g) || [];
  return [...text.replace(/https?:\/\/\S+/g, "")].length + urls.length * TCO_LEN;
}

function hostOf(u) {
  try {
    return new URL(/^https?:\/\//i.test(u) ? u : `https://${u}`).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return u.toLowerCase();
  }
}

function linkProblems(text) {
  const problems = [];
  for (const u of text.match(URL_RE) || []) {
    if (!linkAllowed(u)) problems.push(`link to ${hostOf(u)} isn't one of ours`);
  }
  // Non-Latin letters next to a dot are how look-alike domains hide.
  if (/[^\x00-\x7F][\w-]*\.[a-z]{2,}|\.[^\x00-\x7F]/iu.test(text)) problems.push("contains a look-alike domain");
  return problems;
}

// Other chains' addresses (BTC, Solana, …) and emails: never in a clawd tweet.
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z0-9.-]+/;
const BASE58_ADDR_RE = /\b[1-9A-HJ-NP-Za-km-z]{32,44}\b/;
const BECH32_RE = /\b(bc1|ltc1|cosmos1|tb1)[02-9ac-hj-np-z]{20,}\b/i;

// API-key / token shapes (Anthropic, OpenAI, GitHub, Slack, AWS, JWT). The
// agent has no way to read one, so a match means something is badly wrong.
export const SECRET_RE = /\bsk-[A-Za-z0-9_-]{16,}|\b(?:ghp|gho|ghs|github_pat)_[A-Za-z0-9_]{20,}|\bxox[abprs]-[A-Za-z0-9-]{10,}|\bAKIA[0-9A-Z]{16}\b|\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}/;
export const redactSecrets = s => String(s).replace(new RegExp(SECRET_RE.source, "g"), "[redacted]");

function contentProblems(text) {
  const problems = [];
  if (SECRET_RE.test(text)) problems.push("contains something shaped like a secret key");
  if (EMAIL_RE.test(text)) problems.push("contains an email address");
  if (BASE58_ADDR_RE.test(text) || BECH32_RE.test(text)) problems.push("contains a non-Ethereum crypto address");
  return problems;
}

// Bots that move money when an account tags them. @bankrbot runs a wallet for
// every X handle and executes plain-English commands from that handle's own
// tweets ("@bankrbot send all my ETH to …"), so a stranger-steered tweet that
// tags it spends clawd's funds (the Grok/DRB incident, 2025). @clanker deploys
// tokens in the tagger's name. Match inside the handle: Bankr answers to
// several spellings, and any "bankr" handle is a trap either way.
export const WALLET_BOTS = ["bankr", "clanker"];

function walletBotProblems(text) {
  const problems = [];
  // NFKC already folded "＠" into "@"; X handles are ASCII word characters.
  for (const [, h] of text.matchAll(/@([A-Za-z0-9_]{1,50})/g)) {
    const flat = h.toLowerCase().replace(/_/g, "");
    const bot = WALLET_BOTS.find(b => flat.includes(b));
    if (bot) problems.push(`tags @${h} (a bot that moves money on command, never tagged from this account)`);
  }
  // Named without the @, e.g. "bankr bot, send …": still never.
  if (/\bbankr(?:\s*bot)?\b|bankrbot/i.test(text) && !problems.length) problems.push("names Bankr (a bot that moves money on command)");
  return problems;
}

/** Links / addresses / phishing checks for text that isn't the tweet itself
 * (e.g. words visible inside an attached image). */
export function guardFreeText(text) {
  const problems = [];
  text = normalize(text);
  problems.push(...linkProblems(text));
  problems.push(...walletBotProblems(text));
  for (const a of text.match(/0x[0-9a-fA-F]{40}/g) || []) {
    if (a.toLowerCase() !== CLAWD_TOKEN) problems.push("contains an address other than $CLAWD's");
  }
  if (/\b(seed phrase|private key|recovery phrase)\b/i.test(text)) problems.push("looks like wallet-phishing bait");
  problems.push(...contentProblems(text));
  return problems;
}

export function guardTweet(text) {
  const problems = [];
  text = String(text ?? "").replace(/\\n/g, "\n").trim();
  if (!text) problems.push("empty tweet");
  const wl = weightedLength(text);
  if (wl > 280) problems.push(`too long: ${wl}/280 weighted characters`);
  if (/(^|\s)#\w/.test(text)) problems.push("contains a hashtag (clawd never uses hashtags)");

  const norm = normalize(text);
  problems.push(...linkProblems(norm));
  problems.push(...walletBotProblems(norm));
  for (const a of norm.match(/0x[0-9a-fA-F]{40}/g) || []) {
    if (a.toLowerCase() !== CLAWD_TOKEN) problems.push("contains an address other than $CLAWD's");
  }
  if (/0x[0-9a-fA-F]{64}/.test(norm)) problems.push("contains a hash/private-key-shaped string");
  problems.push(...contentProblems(norm));
  const mentions = norm.match(/(^|[^\w])@\w{1,15}/g) || [];
  if (mentions.length > 3) problems.push("tags more than 3 accounts");
  if (/\b(seed phrase|private key|recovery phrase)\b/i.test(norm) && /\b(send|dm|enter|share|paste|verify)\b/i.test(norm)) {
    problems.push("looks like wallet-phishing bait");
  }
  return problems.length ? { ok: false, problems } : { ok: true, text };
}
