import { describe, it, expect } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const HOOKS_DIR = path.resolve(TEST_DIR, '..');
const PLUGIN_ROOT = path.resolve(HOOKS_DIR, '..');
const HOOK_PATH = path.join(HOOKS_DIR, 'aisle-prompt-guard.cjs');
const HOOKS_JSON = path.join(HOOKS_DIR, 'hooks.json');
const require = createRequire(import.meta.url);
const { DEFAULT_PATTERNS_PATH, loadPatterns } = require('../aisle-prompt-guard.cjs');

function runHook(input, options) {
  return runRaw(JSON.stringify(input), options);
}

function runRaw(input, {
  hookPath = HOOK_PATH,
  cwd = PLUGIN_ROOT,
  env = process.env,
} = {}) {
  return spawnSync(process.execPath, [hookPath], {
    cwd,
    env,
    input,
    encoding: 'utf8',
    timeout: 5000,
  });
}

function runPartial(input, {
  hookPath = HOOK_PATH,
  cwd = PLUGIN_ROOT,
  env = process.env,
} = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [hookPath], { cwd, env });
    let stdout = '';
    let stderr = '';
    const killTimer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('hook did not enforce its internal stdin deadline'));
    }, 5000);

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (status, signal) => {
      clearTimeout(killTimer);
      resolve({ status, signal, stdout, stderr });
    });
    child.stdin.write(input);
  });
}

function runPatternLoad(patternsPath) {
  const script = [
    `const { loadPatterns } = require(${JSON.stringify(HOOK_PATH)});`,
    'try {',
    '  const patterns = loadPatterns(process.argv[1]);',
    '  process.stdout.write(`loaded=${patterns.length}`);',
    '} catch (error) {',
    '  process.stdout.write(error.message);',
    '  process.exitCode = 1;',
    '}',
  ].join('\n');
  return spawnSync(process.execPath, ['-e', script, patternsPath], {
    cwd: PLUGIN_ROOT,
    encoding: 'utf8',
    timeout: 5000,
  });
}

// Exactly the answer that keeps a blocked prompt away from the model: no
// `continue`, no stopReason, and the prompt left out of the notice.
function expectSilentBlock(result) {
  expect(result.status).toBe(0);
  const { reason, ...rest } = JSON.parse(result.stdout);
  expect(rest).toEqual({
    decision: 'block',
    hookSpecificOutput: { hookEventName: 'UserPromptSubmit', suppressOriginalPrompt: true },
  });
  expect(reason).toContain('(prompt history, paste cache or session file)');
  return reason;
}

function anthropicCredential(fill = 'A') {
  return 'sk-' + 'ant-' + fill.repeat(24);
}

describe('public aisle prompt guard', () => {
  it('blocks a credential-shaped prompt without echoing the credential', () => {
    const credential = 'sk_' + 'live_' + '4eC39HqLyjWDarjtT1zdp7dc';
    const result = runHook({ prompt: `Use this key: ${credential}` });

    const reason = expectSilentBlock(result);
    expect(reason).toContain('Stripe live secret key');
    expect(result.stdout + result.stderr).not.toContain(credential);
  });

  it.each([
    ['OpenAI key', `sk-${'A'.repeat(24)}`],
    ['OpenAI project key', `sk-proj-${'B'.repeat(24)}`],
    ['Anthropic key', anthropicCredential('C')],
    ['GitHub PAT', `ghp_${'D'.repeat(36)}`],
    ['GitHub fine-grained PAT', `github_pat_${'E'.repeat(24)}`],
    ['GitHub OAuth token', `gho_${'F'.repeat(36)}`],
    ['AWS access key', `AKIA${'G'.repeat(16)}`],
    ['Slack token', 'xoxb-fake-token-material'],
    ['private key', '-----BEGIN PRIVATE KEY-----'],
    ['Bearer JWT', `Bearer ey${'H'.repeat(24)}`],
    ['general Bearer token', `Bearer ${'I'.repeat(24)}`],
    ['Discord token', `${'J'.repeat(24)}.${'K'.repeat(6)}.${'L'.repeat(27)}`],
    ['Azure connection string', 'DefaultEndpointsProtocol=https;AccountName=fake'],
    ['Azure account key', `AccountKey=${'M'.repeat(80)}==`],
    ['Azure SAS', 'SharedAccessSignature=sv=fake'],
    ['Stripe live key', `sk_live_${'N'.repeat(24)}`],
    ['credential URL', 'https://fake-user:fake-pass@example.invalid'],
    ['session token', `session_${'a'.repeat(32)}`],
    ['GCP service account', '"type":"service_account","private_key":'],
    ['Supabase service role key', `service_role=${`eyJ${'O'.repeat(24)}`}`],
    ['Cloudflare token', `CLOUDFLARE_API_TOKEN=${'P'.repeat(37)}`],
    ['database connection string', 'postgres://fake-user:fake-pass@example.invalid/db'],
  ])('blocks the shipped %s credential family', (_name, prompt) => {
    const result = runHook({ prompt });
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout).decision).toBe('block');
    expect(result.stdout + result.stderr).not.toContain(prompt);
  });

  it('allows a clean prompt without emitting hook output', () => {
    const result = runHook({ prompt: 'Please add an email-address validator.' });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
    expect(result.stderr).toBe('');
  });

  it('leaves a strict /secret capture prompt to the sibling secret-redact hook', () => {
    const prompt = `/secret TEST_KEY=${'sk_' + 'live_' + 'Q'.repeat(24)}`;
    const result = runHook({ prompt });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
    expect(result.stderr).toBe('');
  });

  it('does not let an ordinary /run/secrets path disable credential blocking', () => {
    const credential = anthropicCredential('R');
    const result = runHook({ prompt: `Deploy ${credential} from /run/secrets/db.` });
    expect(JSON.parse(result.stdout).decision).toBe('block');
    expect(result.stdout + result.stderr).not.toContain(credential);
  });

  it('does not let a cwd containing /secrets disable credential blocking', () => {
    const credential = anthropicCredential('S');
    const result = runHook({ prompt: credential, cwd: '/work/secrets-service' });
    expect(JSON.parse(result.stdout).decision).toBe('block');
    expect(result.stdout + result.stderr).not.toContain(credential);
  });

  it('does not treat a lowercase mid-line capture marker as a strict capture', () => {
    const credential = anthropicCredential('T');
    const result = runHook({ prompt: `note ##secret_capture## ${credential}` });
    expect(JSON.parse(result.stdout).decision).toBe('block');
    expect(result.stdout + result.stderr).not.toContain(credential);
  });

  it.each([
    ['string', '/secret x'],
    ['array', ['/secret x']],
    ['null', null],
  ])('fails closed for a non-object %s payload', (_name, input) => {
    const result = runRaw(JSON.stringify(input));
    expect(expectSilentBlock(result)).toContain('Credential scan unavailable');
  });

  it('fails closed on malformed hook JSON without reflecting its contents', () => {
    const malformed = `{"prompt":"sk_live_${'U'.repeat(24)}"`;
    const result = runRaw(malformed);
    expect(expectSilentBlock(result)).toContain('Credential scan unavailable');
    expect(result.stdout + result.stderr).not.toContain('U'.repeat(24));
  });

  it('fails closed with an accurate message when stdin times out', async () => {
    const result = await runPartial('{"prompt":"unfinished');
    expect(expectSilentBlock(result)).toContain('input timed out');
  });

  it('scans a prompt larger than the old 256 KiB cap', () => {
    const credential = anthropicCredential('V');
    const result = runHook({ prompt: `${'x'.repeat(300 * 1024)} ${credential}` });
    expect(JSON.parse(result.stdout).reason).toContain('Anthropic API key');
    expect(result.stdout + result.stderr).not.toContain(credential);
  });

  it('fails closed when input exceeds the 4 MiB cap', () => {
    const result = runHook({ prompt: 'x'.repeat(4 * 1024 * 1024) });
    expect(expectSilentBlock(result)).toContain('input exceeded the size cap');
  });

  it('fails closed when the parsed event has no prompt-bearing string', () => {
    const result = runHook({ prompt: { unexpected: true } });
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout).decision).toBe('block');
  });

  it('fails closed instead of crashing when a lazy sibling is missing', () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), '4ge-prompt-missing-sibling-'));
    const tempHook = path.join(tempRoot, 'hooks', 'aisle-prompt-guard.cjs');
    const tempPatterns = path.join(tempRoot, 'vendor', 'lib', 'aisle', 'data', 'secret-patterns.json');
    try {
      fs.mkdirSync(path.dirname(tempHook), { recursive: true });
      fs.mkdirSync(path.dirname(tempPatterns), { recursive: true });
      fs.copyFileSync(HOOK_PATH, tempHook);
      fs.copyFileSync(DEFAULT_PATTERNS_PATH, tempPatterns);
      const result = runHook({ prompt: 'clean prompt' }, { hookPath: tempHook, cwd: tempRoot });
      expect(expectSilentBlock(result)).toContain('Credential scan unavailable');
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('activates every valid pattern in the shipped AISLE data file', () => {
    const raw = JSON.parse(fs.readFileSync(DEFAULT_PATTERNS_PATH, 'utf8'));
    expect(loadPatterns()).toHaveLength(raw.patterns.length);
  });

  it('skips a bad pattern while retaining valid rig-parity patterns', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), '4ge-prompt-guard-'));
    const file = path.join(dir, 'patterns.json');
    try {
      fs.writeFileSync(file, JSON.stringify({
        patterns: [
          { regex: '(a+)+', label: 'unsafe' },
          { regex: 'SAFE-[A-Z]+', label: 'safe' },
        ],
      }));
      const result = runPatternLoad(file);
      expect(result.status).toBe(0);
      expect(result.stdout).toBe('loaded=1');
      expect(result.stderr).toBe('[aisle-prompt-guard] Skipped 1 invalid credential pattern.\n');
      expect(result.stderr).not.toContain('(a+)+');
      expect(result.stderr).not.toContain('unsafe');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails closed when a pattern file has zero valid patterns', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), '4ge-prompt-empty-patterns-'));
    const file = path.join(dir, 'patterns.json');
    try {
      fs.writeFileSync(file, JSON.stringify({
        patterns: [{ regex: '(a+)+', label: 'unsafe' }],
      }));
      const result = runPatternLoad(file);
      expect(result.status).toBe(1);
      expect(result.stdout).toMatch(/zero valid patterns/);
      expect(result.stderr).toBe('[aisle-prompt-guard] Skipped 1 invalid credential pattern.\n');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('resolves its credential data and relative requires inside the plugin', () => {
    const source = fs.readFileSync(HOOK_PATH, 'utf8');
    const relativeRequires = [...source.matchAll(/require\(['"](\.[^'"]+)['"]\)/g)]
      .map(match => match[1]);

    expect(path.relative(PLUGIN_ROOT, DEFAULT_PATTERNS_PATH)).not.toMatch(/^\.\.(?:[\\/]|$)/);
    for (const dependency of relativeRequires) {
      const resolved = path.resolve(HOOKS_DIR, dependency);
      expect(path.relative(PLUGIN_ROOT, resolved)).not.toMatch(/^\.\.(?:[\\/]|$)/);
    }
    expect(source).not.toContain(['.claude', '/'].join(''));
  });

  it('is wired on UserPromptSubmit with a five-second harness timeout', () => {
    const manifest = JSON.parse(fs.readFileSync(HOOKS_JSON, 'utf8'));
    const hook = manifest.hooks.UserPromptSubmit
      .flatMap(group => group.hooks)
      .find(entry => entry.command === 'node "${CLAUDE_PLUGIN_DATA}/hooks/aisle-prompt-guard.cjs"');

    expect(hook).toMatchObject({ type: 'command', timeout: 5 });
  });
});
