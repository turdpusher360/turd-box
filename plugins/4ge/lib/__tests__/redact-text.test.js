// plugins/4ge/lib/__tests__/redact-text.test.js
//
// The 4ge plugin's secret redactor for text hooks store on disk.
// It must redact exactly as the Operator Companion reducer does, keep the
// canonical catalog equal to lib/aisle/data/secret-patterns.json, and redact
// before it cuts, so no part of a token survives a cut. Every marker is built
// at runtime from fragments, so this file carries no literal token.
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { repoFile, repoTest } from '../../__tests__/repo-fixture.js';

const cjsRequire = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..', '..');
const CANONICAL_PATTERNS_PATH = path.join(REPO_ROOT, 'lib', 'aisle', 'data', 'secret-patterns.json');

const {
  redactText, redactBounded, REDACT_WINDOW, CANONICAL_SECRET_PATTERNS, LOCAL_SECRET_PATTERN_LIST,
} = cjsRequire('../redact-text.cjs');
const companionSource = 'plugins/operator-companion/lib/operator-state.cjs';
const companion = repoFile(companionSource) ? cjsRequire(path.join(REPO_ROOT, companionSource)) : null;
const compareCompanion = repoTest(companionSource);

const DASHES = '-'.repeat(5);
const GHP = 'ghp_' + 'dfe01' + 'Q'.repeat(36);
const STRIPE = 'sk' + '_live_' + 'R'.repeat(30);
const STRIPE_HEAD = 'sk' + '_live_';
const AKIA = 'AK' + 'IA' + 'DFE01ABCDEFGHIJK';
const JWT = 'ey' + 'J' + 'a'.repeat(12) + '.' + 'b'.repeat(12) + '.' + 'c'.repeat(12);
const PW = 'dfe01pw' + 'Zq8';
const CRED_URL = 'https:' + '//opc:' + PW + '@git.example.invalid/r.git';
const PEM_BODY = 'MIIEdfe01' + 'A'.repeat(56);
const PEM = DASHES + 'BEGIN ' + 'RSA PRIVATE KEY' + DASHES + '\n' + PEM_BODY + '\n' + PEM_BODY + '\n'
  + DASHES + 'END RSA PRIVATE KEY' + DASHES;
const ASSIGN_VALUE = 'dfe01assign' + 'V'.repeat(8);
const ASSIGN = 'API' + '_KEY=' + ASSIGN_VALUE;
const BEARER_TOKEN = 'dfe01bearer' + 'T'.repeat(20);
const BEARER = 'Authorization: ' + 'Bearer ' + BEARER_TOKEN;
const JSON_VALUE = 'dfe01json' + 'J'.repeat(10);
const JSON_PAIR = '"x-api' + '-key": "' + JSON_VALUE + '"';

// Fits every prefix below: 35 letters and digits, the length a Google key needs.
const SHAPE_BODY = 'dfe01' + 'Zq8'.repeat(10);

// Each case: the text, and the part of it that must never survive.
const CASES = [
  ['github token', `git push https://x:${GHP}@github.example.invalid/r`, GHP],
  ['stripe key', `charge with ${STRIPE} now`, STRIPE],
  ['aws key id', `aws id ${AKIA}`, AKIA],
  ['bare jwt', `token ${JWT} end`, JWT],
  ['credential url', `git clone ${CRED_URL}`, PW],
  ['pem body', `cat key\n${PEM}\ndone`, PEM_BODY],
  ['assignment', `${ASSIGN} npm publish`, ASSIGN_VALUE],
  ['bearer header', `curl -H "${BEARER}" https://api.example.invalid`, BEARER_TOKEN],
  ['json key pair', `{${JSON_PAIR}}`, JSON_VALUE],
  ...[
    ['github server token', 'ghs' + '_'], ['github user token', 'ghu' + '_'], ['github refresh token', 'ghr' + '_'],
    ['gitlab token', 'glpat' + '-'], ['npm token', 'npm' + '_'], ['hugging face token', 'hf' + '_'],
    ['google api key', 'AI' + 'za'], ['stripe test key', 'sk' + '_test_'], ['stripe restricted key', 'rk' + '_live_'],
    ['stripe webhook secret', 'wh' + 'sec_'], ['slack refresh token', 'xo' + 'xe-1-'],
  ].map(([name, prefix]) => [name, `use ${prefix}${SHAPE_BODY} now`, SHAPE_BODY]),
  ['header with a key name', `-H "x-api-${'key'}: ${SHAPE_BODY}"`, SHAPE_BODY],
  ['yaml password', `db_pass${'word'}: ${SHAPE_BODY}`, SHAPE_BODY],
  ['quoted yaml password', `pass${'word'}: "one ${SHAPE_BODY}"`, SHAPE_BODY],
  ['basic authorization', `Authorization: ${'Basic'} ${SHAPE_BODY}`, SHAPE_BODY],
  ['password flag', `mysql --pass${'word'} ${SHAPE_BODY} -e x`, SHAPE_BODY],
  ['quoted key flag', `cli --api-${'key'} "one ${SHAPE_BODY}"`, SHAPE_BODY],
  ['signed url', `https://a.example.invalid/x?sv=1&sig=${SHAPE_BODY}&se=2`, SHAPE_BODY],
  ['token as url user', `https://${SHAPE_BODY}@git.example.invalid/r`, SHAPE_BODY],
  ['jwt after a hyphen', `id-${JWT}`, JWT],
  ['basic user flag', `cu${'rl'} -u "opc:${SHAPE_BODY}" https://a.example.invalid`, SHAPE_BODY],
  ['quoted user flag', `cu${'rl'} -u 'opc:one ${SHAPE_BODY}' https://a.example.invalid`, SHAPE_BODY],
  ['flag value inside a quoted command', `ssh a.example.invalid "app --tok${'en'} 'one1'" && app2 --pass${'word'} "two ${SHAPE_BODY}"`, SHAPE_BODY],
  ['quote inside a single-quoted flag value', `app --pass${'word'} 'one'"'"'two ${SHAPE_BODY}'`, SHAPE_BODY],
  ['quote inside a double-quoted flag value', `app --pass${'word'} "one"'"'"two ${SHAPE_BODY}"`, SHAPE_BODY],
  ['cookie after a quoted first one', `Cookie: "theme=dark"; sid=${SHAPE_BODY}`, SHAPE_BODY],
  ['cookie header with a quoted value', `Cookie: "sid=${SHAPE_BODY}"`, SHAPE_BODY],
  ['quoted cookie value', `Cookie: sid="${SHAPE_BODY}"; b=2`, SHAPE_BODY],
  ['shell splice after a flag', `deploy --pass${'word'} 'one'\\''s ${SHAPE_BODY}' --verbose`, SHAPE_BODY],
  ['shell splice after a name', `pass${'word'}: 'one'\\''two ${SHAPE_BODY}'`, SHAPE_BODY],
  ['cookie header', `-H "Cookie: a=1; sid=${SHAPE_BODY}"`, SHAPE_BODY],
  ['quoted value after a quoted header', `-H "x-api-${'key'}: v1" pass${'word'}: "one ${SHAPE_BODY}"`, SHAPE_BODY],
  ['quote inside a bare value', `pass${'word'}: ab"${SHAPE_BODY}`, SHAPE_BODY],
];

describe('redact-text: the catalog', () => {
  repoTest('lib/aisle/data/secret-patterns.json')('its canonical list equals lib/aisle/data/secret-patterns.json', () => {
    const json = JSON.parse(fs.readFileSync(CANONICAL_PATTERNS_PATH, 'utf8'));
    const fromJson = json.patterns.map(p => ({ id: p.id, regex: p.regex }));
    expect(CANONICAL_SECRET_PATTERNS.map(p => ({ id: p.id, regex: p.regex }))).toEqual(fromJson);
  });

  compareCompanion('its canonical list equals the Operator Companion copy', () => {
    expect(CANONICAL_SECRET_PATTERNS.map(p => ({ id: p.id, regex: p.regex })))
      .toEqual(companion.CANONICAL_SECRET_PATTERNS.map(p => ({ id: p.id, regex: p.regex })));
  });

  // The local shapes run first in both copies. Held equal by source, flags
  // and replacement, in order, so neither copy can drift while sample
  // outputs still agree.
  for (const name of ['plugin', 'companion']) {
    const check = name === 'plugin' ? it : compareCompanion;
    check(`${name} local list has source, flags and replacement`, () => {
      const list = name === 'plugin' ? LOCAL_SECRET_PATTERN_LIST : companion.LOCAL_SECRET_PATTERN_LIST;
      expect(Array.isArray(list)).toBe(true);
      expect(list.length).toBeGreaterThan(0);
      for (const p of list) expect(Object.keys(p).sort()).toEqual(['flags', 'replacement', 'source']);
    });
  }

  compareCompanion('its local list equals the Operator Companion copy: source, flags, replacement, in order', () => {
    expect(LOCAL_SECRET_PATTERN_LIST).toEqual(companion.LOCAL_SECRET_PATTERN_LIST);
  });

  it('holds no literal connection-string prefix in its source', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'redact-text.cjs'), 'utf8');
    for (const prefix of ['DefaultEndpoints' + 'Protocol=', 'SharedAccess' + 'Signature=']) {
      expect(source).not.toContain(prefix);
    }
  });
});

describe('redact-text: redactText', () => {
  it.each(CASES)('%s: redacted', (_name, text, needle) => {
    const out = redactText(text);
    expect(out).not.toContain(needle);
    expect(out).toContain('[REDACTED]');
  });

  const allCases = CASES.map(c => c[1]).join(' | ');
  it('all cases in one text: every needle goes', () => {
    const out = redactText(allCases);
    for (const [, , needle] of CASES) expect(out).not.toContain(needle);
  });

  compareCompanion('redacts every case and the combined text exactly as the Operator Companion does', () => {
    for (const [name, text] of CASES) expect(redactText(text), name).toBe(companion.redactCommand(text));
    expect(redactText(allCases)).toBe(companion.redactCommand(allCases));
  });

  it('keeps the shape of a command', () => {
    const out = redactText(`curl -H "${BEARER}" https://api.example.invalid`);
    expect(out).toContain('curl -H "Authorization: Bearer [REDACTED]"');
    expect(out).toContain('https://api.example.invalid');
  });

  it.each([
    'cli --max-tokens 500 --token-file /x/y',
    'the token is used here',
    'tokens: 353k',
    'key: value',
    'git log --format=%h -- src/token.js',
    'https://example.invalid/a@b',
    'docker run -u 1000:1000 image',
    'heyJude-fans.example-domain.example-suffix',
  ])('leaves ordinary text alone: %s', (text) => {
    expect(redactText(text)).toBe(text);
  });

  // Runs built to make a pattern rescan. The budget is far above the measured
  // cost (single milliseconds), so a loaded machine does not fail it, and far
  // below a quadratic pattern on 256 KB.
  it.each(['-', 'token:', ' --a-a-a-a-token', 'token ', '://a', 'Authorization: ', 'token: "\\"', '?sig=', 'eyJ-', 'eyJ', ' -u ', 'Cookie:'])(
    'stays linear on a long run of %j',
    (unit) => {
      const text = unit.repeat(Math.ceil((256 * 1024) / unit.length));
      const start = process.cpuUsage();
      redactText(text);
      const used = process.cpuUsage(start);
      expect((used.user + used.system) / 1000).toBeLessThan(5000);
    },
  );

  it('passes a non-string through unchanged', () => {
    expect(redactText(null)).toBeNull();
    expect(redactText(undefined)).toBeUndefined();
    expect(redactText(5)).toBe(5);
    expect(redactText('')).toBe('');
  });
});

describe('redact-text: redactBounded', () => {
  it('throws if the supplied value cannot be converted to text', () => {
    expect(() => redactBounded({ toString: 1 }, 30)).toThrow(TypeError);
  });

  it('converts a number to its text', () => {
    expect(redactBounded(8642, 30)).toBe('8642');
  });

  it('returns convertible values as strings cut to the bound', () => {
    expect(redactBounded(null, 10)).toBe('');
    expect(redactBounded(undefined, 10)).toBe('');
    expect(redactBounded(12345, 3)).toBe('123');
    expect(redactBounded('ok done', 200)).toBe('ok done');
    expect(redactBounded('a'.repeat(300), 200)).toBe('a'.repeat(200));
  });

  it('redacts before it cuts: a token across the cut leaves no fragment', () => {
    const text = 'echo ' + 'x'.repeat(184) + ' ' + STRIPE + ' tail';
    expect(text.indexOf(STRIPE)).toBe(190);
    const out = redactBounded(text, 200);
    expect(out.length).toBeLessThanOrEqual(200);
    expect(out).not.toContain(STRIPE_HEAD);
  });

  // og ruling condition 3: the window, not the final cut, splits the token,
  // and the span before it collapses under redaction, so a fragment the
  // window left raw would slide into the kept excerpt.
  const collapsing = {
    assignment: (k) => 'run ' + 'API' + '_KEY=' + 'v'.repeat(k),
    'pem block': (k) => {
      const head = 'cat key\n' + DASHES + 'BEGIN ' + 'RSA PRIVATE KEY' + DASHES;
      let body = '';
      while (head.length + body.length + 65 < k) body += '\n' + 'B'.repeat(64);
      return head + body + '\n' + 'x';
    },
  };
  it.each(Object.keys(collapsing))('a token the window cuts after a collapsing %s leaves no fragment', (kind) => {
    const build = collapsing[kind];
    let lead = build(REDACT_WINDOW - 40);
    // Place the token so the window keeps only its first 12 characters, too
    // few for any pattern to match it.
    const gap = REDACT_WINDOW - 12 - (lead.length + 1);
    expect(gap).toBeGreaterThanOrEqual(0);
    if (kind === 'assignment') lead = build(REDACT_WINDOW - 40 + gap);
    else lead += ' '.repeat(gap);
    const text = lead + ' ' + STRIPE + ' more words after it';
    expect(text.indexOf(STRIPE)).toBe(REDACT_WINDOW - 12);
    expect(text.length).toBeGreaterThan(REDACT_WINDOW);
    // Guard the premise: the collapse really pulls the window's end into the excerpt.
    expect(redactText(text.slice(0, REDACT_WINDOW)).length).toBeLessThan(400);
    const out = redactBounded(text, 400);
    expect(out).not.toContain(STRIPE_HEAD);
    expect(out).toContain('[REDACTED]');
  });

  // A credential URL with a character outside the token set in its password
  // or user, placed at the window's end, so a window cut back only to such a
  // character would end inside the URL. Without its `@` no URL pattern
  // matches, and the collapse before it would slide the URL's head into the
  // kept excerpt. The window ends at the last whitespace instead, so the whole
  // URL is dropped.
  const URL_USER = 'qz' + 'xjwmk';
  const PW_HEAD = 'hf' + 'bqzx';
  const PW_TAIL = 'wm' + 'kjhfbq';
  const URL_CUT_CHARS = ['!', '$', '&', '*', "'", '(', ')', '[', ']', ';', ','];
  const urlCases = [
    ...URL_CUT_CHARS.map(ch => ['password', ch, URL_USER + ':' + PW_HEAD + ch + PW_TAIL]),
    ['user', '!', URL_USER + '!' + PW_HEAD + ':' + PW_TAIL],
  ];
  it.each(urlCases)('a credential URL the window cuts inside its %s at %s leaves no part of the user or password', (_where, ch, userinfo) => {
    const url = 'postgres' + '://' + userinfo + '@' + 'db.example.invalid/app';
    const prefix = 'run ' + 'API' + '_KEY=';
    const lead = prefix + 'v'.repeat(REDACT_WINDOW - 1 - url.indexOf(ch) - prefix.length);
    const text = lead + ' ' + url + ' and more words';
    // The premise: the character sits at the window's end, the window so cut
    // ends inside the user info, and the assignment collapses under redaction.
    expect(text.charAt(REDACT_WINDOW)).toBe(ch);
    expect(text.slice(0, REDACT_WINDOW).endsWith(userinfo.slice(0, userinfo.indexOf(ch)))).toBe(true);
    const collapsed = redactText(lead);
    expect(collapsed.length).toBeLessThan(400);
    // Every character of the user info but the cut character, which may be a
    // bracket that the marker holds too. None of them is in the collapsed lead.
    const secretChars = new Set(userinfo.replace(ch, ''));
    for (const c of secretChars) expect(collapsed).not.toContain(c);
    const out = redactBounded(text, 400);
    expect(out).toContain('[REDACTED]');
    for (const c of secretChars) expect(out).not.toContain(c);
  });

  it('keeps nothing of a longer text whose window holds no whitespace', () => {
    const text = ('ab,cd;' + 'ef!').repeat(Math.ceil((REDACT_WINDOW + 100) / 9));
    expect(/\s/.test(text)).toBe(false);
    expect(redactBounded(text, 200)).toBe('');
  });

  it('does not touch the head of a long text that holds no secret', () => {
    const text = 'word '.repeat(4000);
    expect(redactBounded(text, 200)).toBe(text.slice(0, 200));
  });

  it('keeps nothing of a window that is one long token run', () => {
    expect(redactBounded('Q'.repeat(REDACT_WINDOW + 100), 200)).toBe('');
  });

  it('cuts a 1 MiB input to the bound and keeps no token at its head', () => {
    const text = GHP + ' ' + 'z '.repeat(1 << 19);
    const out = redactBounded(text, 400);
    expect(out.length).toBeLessThanOrEqual(400);
    expect(out).not.toContain(GHP);
    expect(out.startsWith('[REDACTED] z z')).toBe(true);
  });
});
