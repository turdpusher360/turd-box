'use strict';
/**
 * redact-text.cjs: the 4ge plugin's secret redactor for text a hook stores on
 * disk (the tool ring, the feedback queue, the resource ledger).
 *
 * It applies the same patterns, in the same order, as the Operator Companion
 * reducer (plugins/operator-companion/lib/operator-state.cjs, redactCommand):
 * the local shapes first (PEM bodies, NAME=value assignments, bare JWTs,
 * short Slack tokens), then the canonical catalog. Tests hold the local list
 * (source, flags, replacement) and the canonical list (id, regex) equal to
 * the Companion's, each in order.
 *
 * Redaction is pattern-based: a secret in a shape no pattern knows is kept as
 * typed. A caller that stores a bounded preview uses redactBounded, which
 * reads only whole whitespace-separated runs and redacts before it cuts, so a
 * token across either cut leaves no fragment.
 *
 * Pure CommonJS, no dependencies. redactText never throws: a non-string
 * passes through unchanged. redactBounded can throw from String(value) when
 * a non-string value has no string form (a toString that is not callable,
 * an object with no prototype); every caller calls it inside a try and
 * stores its fixed marker instead.
 */

// PEM private-key blocks (BL-767). The canonical list matches the header line
// only, which left the base64 body on disk. This takes the header, then each
// following line that is an armor header (Proc-Type, DEK-Info, Version,
// Comment), a base64 run or blank, then the END line when present. A line
// break may be real (LF, CRLF or a lone CR) or JSON-escaped (backslash n, with
// an optional backslash r), as a structured tool input is stored. Spaces and
// tabs around a break go with it, so an indented block (a YAML block scalar)
// or a line with trailing whitespace stays in the run. Any other line ends the
// match, so prose on the line after a header mention loses only its first
// word, and a field cut before its END is still redacted to its end. Every
// line starts with a line break and a base64 run holds none, so the match
// time is linear. The line break before END is taken by the loop's blank-line
// case, so the END group's own break is optional: required, END never
// matched. This source exceeds the canonical-list consumers' 200-character cap
// (regex.length <= 200), so a canonical-list copy keeps the narrower form
// without the whitespace and lone-CR cases.
// Built from fragments so this file carries no literal key header.
const PEM_DASHES = '-'.repeat(5);
// One group, so the `?` after it in the END group makes the whole break optional.
const PEM_SEP = String.raw`(?:[ \t]*(?:\r\n?|\n|(?:\\r)?\\n)[ \t]*)`;
const PEM_LINE = String.raw`(?:(?:Proc-Type|DEK-Info|Version|Comment):[^\r\n\\]*|[A-Za-z0-9+/=]+)`;
const PEM_BLOCK_RE = new RegExp(
  PEM_DASHES + 'BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?' + PEM_DASHES
    + '(?:' + PEM_SEP + PEM_LINE + '?)*'
    + '(?:' + PEM_SEP + '?' + PEM_DASHES + 'END [A-Z0-9 ]+' + PEM_DASHES + ')?',
  'g',
);

// Patterns that look like a leaked credential. Redact the matched token only,
// not the whole command — the command shape is useful for the operator.
// These local shapes run first. They are looser than the canonical list below
// (PEM bodies, env NAME=value assignments, bare JWTs, xoxr- and shorter
// tokens, which no canonical pattern covers) and keep the variable name
// visible. The PEM entry must stay first: an earlier pattern that matches
// inside a body line (the assignment one, on a line ending in a KEY= run)
// breaks the line run and leaves the lines after it (BL-767).
// The assignment value is a run of pieces: a double-quoted piece, a
// single-quoted piece, a backslash with the character after it, or one bare
// character. So text glued onto a quote, an escaped space and the shell
// splice '\'' stay in one value. A double-quoted piece reads a backslash and
// the character after it as one unit, so an escaped quote does not end it. A
// double quote may carry a backslash before it (escaped text) and may be
// unterminated; such a value runs to the next unescaped quote or the end of
// the line (fail closed). Inside single quotes a backslash means nothing. The
// value group ends the pattern, so a match never backtracks into it, and the
// lookahead form keeps the name part linear on long identifier runs. The
// entry after it covers the quoted JSON form "NAME": "value", whose value is
// the same double-quoted piece. Its name may also hold dots and hyphens
// ("x-api-key", "db.password"), so such a keyword name loses its value too
// (fail closed); a space still ends the name.
const LOCAL_SECRET_PATTERNS = [
  { re: PEM_BLOCK_RE, replacement: '[REDACTED]' },
  { re: /\b(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, replacement: '[REDACTED]' },
  { re: /\b(?:AKIA[0-9A-Z]{16})\b/g, replacement: '[REDACTED]' },
  { re: /\b(?:xox[abprs]-[A-Za-z0-9-]{10,})\b/g, replacement: '[REDACTED]' },
  { re: /\b(Authorization\s*:\s*Bearer\s+)[^\s"'`]+/gi, replacement: '$1[REDACTED]' },
  { re: /\b(?=[A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|API_KEY|KEY))([A-Z0-9_]+\s*=\s*)(?:\\?"(?:[^"\\\n]|\\[^\n])*"?|'[^'\n]*'?|\\[^\n]|[^\s"'`])+/gi, replacement: '$1[REDACTED]' },
  { re: /(\\?"(?=[A-Z0-9_.-]*(?:TOKEN|SECRET|PASSWORD|API_KEY|KEY))[A-Z0-9_.-]+\\?"\s*:\s*)\\?"(?:[^"\\\n]|\\[^\n])*"?/gi, replacement: '$1[REDACTED]' },
  // A JWT, tried once per run of its characters: from \b, every "eyJ" after a
  // hyphen starts a scan to the run's end, and a long run costs its square.
  { re: /(?<![A-Za-z0-9_-])(?=(?:[A-Za-z0-9_-]*-)?eyJ[A-Za-z0-9_-]{10})[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, replacement: '[REDACTED]' },
  // Vendor and header shapes. The name and flag entries start at a fixed
  // word or at whitespace, so a long run is never rescanned. A value that starts
  // with a quote is read in pieces of that same quote: another kind mostly closes
  // a string around it, and would carry the match into the next value. So the other
  // kind counts only when it closes with no space inside, as in 'a'"'"'b'. A bare one is the run up to
  // whitespace and takes a closing quote with it: read as an opening quote, it
  // would carry the match into the next value and leave that one half stored.
  { re: /\b(?:gh[usr]_[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9_-]{20,}|npm_[A-Za-z0-9]{30,}|hf_[A-Za-z0-9]{30,}|AIza[A-Za-z0-9_-]{35}|[rs]k_(?:test|live)_[A-Za-z0-9]{16,}|whsec_[A-Za-z0-9+/=]{24,}|xoxe-[A-Za-z0-9-]{10,})/g, replacement: '[REDACTED]' },
  { re: /\b(Authorization\s*:\s*(?:Basic|Token|ApiKey)\s+)[^\s"'`]+/gi, replacement: '$1[REDACTED]' },
  { re: /((?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key)[ \t]*:[ \t]+)(?:\\?"(?:[^"\\\n]|\\[^\n])*"?(?:\\?"(?:[^"\\\n]|\\[^\n])*"?|'[^'\s]*'|\\[^\n]|[^\s"'`])*|'[^'\n]*'?(?:'[^'\n]*'?|"[^"\s\\]*"|\\[^\n]|[^\s"'`])*|(?:\\[^\n]|\S)+)/gi, replacement: '$1[REDACTED]' },
  { re: /((?:^|\s)--(?:[a-z0-9]{1,20}-){0,4}(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key)[ \t]+)(?:\\?"(?:[^"\\\n]|\\[^\n])*"?(?:\\?"(?:[^"\\\n]|\\[^\n])*"?|'[^'\s]*'|\\[^\n]|[^\s"'`])*|'[^'\n]*'?(?:'[^'\n]*'?|"[^"\s\\]*"|\\[^\n]|[^\s"'`])*|(?:\\[^\n]|\S)+)/gi, replacement: '$1[REDACTED]' },
  { re: /((?:^|\s)(?:-u|--user)(?:[ \t]+|=))(?!\d+:\d+(?:\s|$))(?:"[^\s:"\/]{1,64}:(?:[^"\\\n]|\\[^\n])*"?|'[^\s:'\/]{1,64}:[^'\n]*'?|[^\s:"'\/]{1,64}:[^\s"'`]+)/g, replacement: '$1[REDACTED]' },
  { re: /\b((?:Set-)?Cookie[ \t]*:[ \t]*)(?:(?:"[^"\r\n]*"?|'[^'\r\n]*'?)(?:[ \t]*;(?:(?!Cookie[ \t]*:)(?:=[ \t]*"[^"\r\n]*"|[^\r\n"'`]))*)?|(?:(?!Cookie[ \t]*:)(?:=[ \t]*"[^"\r\n]*"|[^\r\n"'`]))+)/gi, replacement: '$1[REDACTED]' },
  { re: /([?&]sig=)[^\s&"'`]+/gi, replacement: '$1[REDACTED]' },
  { re: /(:\/\/)[^\s:/?#@]{20,}@/g, replacement: '$1[REDACTED]@' },
];

// The local list as plain data, in order, so a test can hold it equal to the
// Operator Companion copy by source, flags and replacement.
const LOCAL_SECRET_PATTERN_LIST = Object.freeze(LOCAL_SECRET_PATTERNS.map(pattern => Object.freeze({
  source: pattern.re.source,
  flags: pattern.re.flags,
  replacement: pattern.replacement,
})));

// Copy of lib/aisle/data/secret-patterns.json patterns[].{id, regex}
// (version 1.0.1), equal in value, applied after the local shapes. It is
// inlined, not required: this plugin runs from its install cache, where
// lib/aisle does not exist. Compiled with 'g' only, as
// scripts/transcript-sanitizer.cjs compiles the JSON. The two Azure prefixes
// are built from fragments, so this file holds no literal connection-string
// prefix. The copy must stay equal to the JSON and to the Operator Companion
// copy in plugins/operator-companion/lib/operator-state.cjs;
// lib/__tests__/redact-text.test.js checks both.
const CANONICAL_SECRET_PATTERNS = Object.freeze([
  { id: 'openai-key', regex: 'sk-[a-zA-Z0-9]{20,}' },
  { id: 'openai-proj', regex: 'sk-proj-[a-zA-Z0-9_-]{20,}' },
  { id: 'anthropic-key', regex: 'sk-ant-[a-zA-Z0-9-]{20,}' },
  { id: 'github-pat', regex: 'ghp_[a-zA-Z0-9]{36,}' },
  { id: 'github-finegrained', regex: 'github_pat_[a-zA-Z0-9_]{20,}' },
  { id: 'github-oauth', regex: 'gho_[a-zA-Z0-9]{36}' },
  { id: 'aws-akia', regex: 'AKIA[A-Z0-9]{16}' },
  { id: 'slack-token', regex: 'xox[bpsa]-[a-zA-Z0-9-]+' },
  { id: 'private-key', regex: '-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----' },
  { id: 'bearer-jwt', regex: 'Bearer\\s+ey[a-zA-Z0-9._-]{20,}' },
  { id: 'bearer-any', regex: 'Bearer\\s+[A-Za-z0-9\\-._~+/]{20,}=*' },
  { id: 'discord-token', regex: '[a-zA-Z0-9]{24}\\.[a-zA-Z0-9]{6}\\.[a-zA-Z0-9_-]{27,}' },
  { id: 'azure-storage', regex: 'DefaultEndpoints' + 'Protocol=https;' + 'AccountName=' },
  { id: 'azure-key', regex: 'AccountKey=[a-zA-Z0-9+/]{80,}==' },
  { id: 'azure-sas', regex: 'SharedAccess' + 'Signature=sv=' },
  { id: 'stripe-live', regex: 'sk_live_[a-zA-Z0-9]{24,}' },
  { id: 'cred-in-url', regex: '://[^\\s:/?#]+:[^\\s@/?#]+@' },
  { id: 'session-hex', regex: 'session_[a-f0-9]{32,}' },
  { id: 'gcp-service-account', regex: '"type"\\s*:\\s*"service_account"[\\s\\S]{0,64}"private_key"\\s*:' },
  { id: 'supabase-key', regex: '(anon|service_role)\\s*(key|=|:)\\s*["\']?eyJ[a-zA-Z0-9._-]{20,}' },
  { id: 'cloudflare-api-token', regex: 'CLOUDFLARE[_.]?(API[_.]?TOKEN|API[_.]?KEY|ACCESS[_.]?SECRET)\\s*[=:]\\s*["\']?[a-zA-Z0-9_-]{37,}' },
  { id: 'db-connection-string', regex: '(postgres|mysql|mongodb(\\+srv)?|redis|mariadb)://[^\\s:/?#]+:[^\\s@/?#]+@' },
].map(pattern => Object.freeze(pattern)));

const SECRET_PATTERNS = [
  ...LOCAL_SECRET_PATTERNS,
  ...CANONICAL_SECRET_PATTERNS.map(pattern => ({ re: new RegExp(pattern.regex, 'g'), replacement: '[REDACTED]' })),
];

// The text redactBounded reads before it cuts: the first REDACT_WINDOW
// characters of a longer text, cut back to the last whitespace at or before
// the window's end, so every run of non-whitespace it keeps is whole. A token
// or a credential URL across the window's end is dropped whole, whatever
// punctuation it holds, and a window with no whitespace keeps nothing. A
// match that spans whitespace still ends inside the window: a PEM block the
// window cuts is redacted to its end, and an assignment value or a quoted
// value runs to the window's end. Text past the window is dropped unread,
// which bounds the cost on a large tool output.
const REDACT_WINDOW = 8192;

// Whitespace as the patterns' own \s class reads it. No token class in the
// patterns above holds a \s character, so a cut at \s never splits a run a
// pattern reads as one token. Where a pattern spans whitespace (a PEM block,
// a quoted value, `NAME = value`, `Bearer value`), a cut inside that
// whitespace leaves the value either redacted to the window's end or wholly
// past the cut.
const SPACE_RE = /\s/;

function redactText(text) {
  if (!text || typeof text !== 'string') return text;
  let out = text;
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern.re, pattern.replacement);
  }
  return out;
}

// The first `size` characters of a longer text, cut back to the last
// whitespace at or before index `size`. A run the window's end splits is
// dropped whole: its head can be a token or a credential URL too short or too
// incomplete for any pattern to match (a URL cut before its `@`), and a span
// before it that collapses under redaction would slide it into the kept
// excerpt. No whitespace keeps nothing. One backward scan of single
// characters, so the cost stays linear even when the window is one run.
function windowOf(text, size) {
  if (text.length <= size) return text;
  let end = size;
  while (end >= 0 && !SPACE_RE.test(text.charAt(end))) end--;
  return end > 0 ? text.slice(0, end) : '';
}

// Redact, then cut to `max` characters. Returns a string, or throws from the
// string conversion of a non-string value (see the header). Redaction
// runs on the window before the cut, so a token across the cut leaves no
// fragment; a bound larger than the window reads a window past the bound.
function redactBounded(value, max) {
  if (value === null || value === undefined) return '';
  const text = typeof value === 'string' ? value : String(value);
  const limit = Number.isInteger(max) && max >= 0 ? max : 0;
  const size = limit > REDACT_WINDOW ? limit + REDACT_WINDOW : REDACT_WINDOW;
  return redactText(windowOf(text, size)).slice(0, limit);
}

module.exports = {
  redactText,
  redactBounded,
  REDACT_WINDOW,
  LOCAL_SECRET_PATTERN_LIST,
  CANONICAL_SECRET_PATTERNS,
};
