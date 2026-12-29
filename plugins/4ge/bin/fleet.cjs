#!/usr/bin/env node
'use strict';

const { execFileSync } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { countSessionToolUses } = require('./hud-tool-count.cjs');
const { normalize, render, STATES } = require('./status-board.cjs');

const TREE_CAP = 16;
const CLAUDE_CAP = 300;
const RECENT_MS = 2 * 60_000;
const HUNG_MS = 15 * 60_000;
const ACTIVE_CHILD_CPU = 1;
const CPU_SAMPLE_MS = 1_000;
const CPU_CACHE_MS = 15_000;
const READ_CHUNK_BYTES = 1024 * 1024;
const MAX_RECORD_BYTES = 16 * READ_CHUNK_BYTES;
const MAX_RECEIPT_BYTES = READ_CHUNK_BYTES;
const RECEIPT_DIR = '_runs/os';
const CLAUDE_LEDGER = 'launch-receipts.jsonl';
const CODEX_LEDGER = 'codex-launch-receipts.jsonl';
const DIFF_LINES = 12;
const DIFF_WIDTH = 40;
const MIN_WIDTH = 20;
const MAX_WIDTH = 200;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const SESSION_FILE = /^(\d+)\.json$/;
const TEAM_DIR = /^session-[a-f0-9]{8}$/i;
const TAG = /^[\p{L}\p{N}_.-]{1,80}$/u;
// go-claude names a fresh lead LEAD-S<N>; older leads are lead-S<N>.
const LEAD = /^(?:lead|LEAD)(?:-S\d+)?$/;
const CLAUDE_FACT_TOKENS = ['"assistant"', '"agentName"', '<cross-session-message'].map((word) => Buffer.from(word));
const MODEL_TOKEN = Buffer.from('"model"');
const MODELS = [
  [/^claude-opus-5[.-]5(?:$|-)/, 'opus5.5'],
  [/^claude-sonnet-5[.-]5(?:$|-)/, 'son5.5'],
  [/^claude-haiku-5[.-]5(?:$|-)/, 'hai5.5'],
  [/^gpt-6[.-]2-sol(?:$|-)/, 'sol6.2'],
];

function attempt(read, fallback = null) {
  try { return read(); } catch { return fallback; }
}

function json(text) {
  return attempt(() => JSON.parse(text));
}

function textFile(file) {
  return openRegular(file, (fd) => fs.readFileSync(fd, 'utf8')) || '';
}

function dir(parent) {
  return attempt(() => fs.readdirSync(parent, { withFileTypes: true }), []);
}

function regular(file) {
  const info = attempt(() => fs.lstatSync(file));
  return info?.isFile() ? info : null;
}

function atomicJson(file, value) {
  if (!file) return;
  const temporary = file + '.' + randomUUID() + '.tmp';
  attempt(() => {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    try {
      fs.writeFileSync(temporary, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
      fs.renameSync(temporary, file);
    } finally {
      attempt(() => fs.unlinkSync(temporary));
    }
  });
}

function time(value) {
  if (typeof value === 'number' && value > 0 && value <= 8.64e15) return value;
  return typeof value === 'string' ? Date.parse(value) || null : null;
}

function iso(value) {
  return value === null || value === undefined ? null : new Date(value).toISOString();
}

function token(value) {
  return typeof value === 'string' && TAG.test(value) ? value : null;
}

function shortLabel(notation) {
  return token(notation)?.replace(/-S\d+$/, '') || null;
}

// Scan only completed lines. If the writer is mid-append, leave that line for
// the next tick. A replaced/truncated file gets a fresh cursor. Never keep the
// raw line or file path in the facts cache, even for an incomplete line.
function scanLines(fd, end, start, each) {
  let position = start;
  let committed = start;
  let carried = null;
  let oversized = false;
  const chunk = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, Math.max(1, end - start)));
  while (position < end) {
    const read = fs.readSync(fd, chunk, 0, Math.min(chunk.length, end - position), position);
    if (!read) break;
    let from = 0;
    let newline;
    const data = chunk.subarray(0, read);
    const lastNewline = data.lastIndexOf(10);
    while ((newline = data.indexOf(10, from)) !== -1) {
      if (!oversized) {
        const line = chunk.subarray(from, newline);
        each(carried ? Buffer.concat([carried, line]) : line, newline === lastNewline);
      }
      carried = null;
      oversized = false;
      committed = position + newline + 1;
      from = newline + 1;
    }
    if (from < read && !oversized) {
      const remainder = chunk.subarray(from, read);
      if ((carried?.length || 0) + remainder.length > MAX_RECORD_BYTES) {
        carried = null;
        oversized = true;
      } else {
        carried = carried ? Buffer.concat([carried, remainder]) : Buffer.from(remainder);
      }
    }
    position += read;
  }
  return committed;
}

function openRegular(file, read) {
  return attempt(() => {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const stat = fs.fstatSync(fd);
      return stat.isFile() ? read(fd, stat) : null;
    } finally { fs.closeSync(fd); }
  });
}

function transcript(file, cache, runtime, readRecord, candidates) {
  if (!file) return {};
  const key = createHash('sha256').update(file).digest('hex');
  const cacheFile = cache && path.join(cache, 'transcript', key + '.json');
  const result = openRegular(file, (fd, stat) => {
    const cached = cacheFile && json(textFile(cacheFile));
    const current = cached?.version === 1 && cached.runtime === runtime
      && cached.ino === stat.ino && cached.birthtimeMs === stat.birthtimeMs
      && Number.isSafeInteger(cached.offset) && cached.offset >= 0 && cached.offset <= stat.size
      && !(cached.offset === stat.size && cached.mtimeMs !== stat.mtimeMs);
    const facts = current ? cached : {
      version: 1, runtime, ino: stat.ino, birthtimeMs: stat.birthtimeMs, offset: 0,
    };
    const offset = facts.offset;
    if (offset < stat.size) {
      facts.offset = scanLines(fd, stat.size, offset, (line, lastInChunk) => {
        if (!lastInChunk && !candidates.some((needle) => line.includes(needle))) return;
        const record = json(line.toString('utf8'));
        facts.lastRecord = time(record?.timestamp || record?.created_at
          || record?.payload?.timestamp) || facts.lastRecord || null;
        readRecord(facts, record);
      });
    }
    if (!current || cached.mtimeMs !== stat.mtimeMs || facts.offset !== offset) {
      facts.mtimeMs = stat.mtimeMs;
      atomicJson(cacheFile, facts);
    }
    return facts;
  });
  return result || {};
}

function claudeRecord(facts, record) {
  if (!record || record.isSidechain === true) return;
  const at = time(record.timestamp);
  if (record.agentName && TEAM_DIR.test(record.teamName || '')) {
    facts.agentName = token(record.agentName);
    facts.teamName = record.teamName;
  }
  if (record.type === 'assistant') {
    facts.model = token(record.message?.model) || facts.model;
    if (!at || !Array.isArray(record.message?.content)) return;
    for (const block of record.message.content) {
      if (block?.type !== 'tool_use' || block.name !== 'SendMessage') continue;
      const id = /^toolu_[A-Za-z0-9_-]{1,100}$/.test(block.id) ? block.id : null;
      if (id && id === facts.outbound?.id) continue;
      const start = typeof block.input?.message === 'string' ? block.input.message : '';
      const word = /^\s*(GATE|DONE)\b/.exec(start)?.[1] || null;
      facts.outbound = { id, word, at };
    }
  }
  if (record.type === 'user' && at && typeof record.message?.content === 'string') {
    const sender = record.message.content.match(/^\s*<cross-session-message from="uds:\/[^"\r\n]*\/cc-socks\/(\d+)\.sock">/)?.[1];
    if (sender) {
      facts.inbound ||= {};
      facts.inbound[sender] = Math.max(facts.inbound[sender] || 0, at);
    }
  }
}

function otherModel(runtime) {
  return (facts, record) => {
    const served = runtime === 'agy' ? record?.model
      : record?.type === 'turn_context' ? record.payload?.model : null;
    facts.model = token(served) || facts.model;
  };
}

function processList(raw) {
  const byPid = new Map();
  for (const line of raw.split('\n')) {
    const fields = line.match(/^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\d+)\s+([\d.]+)\s+(\S.*)$/);
    if (!fields) continue;
    const [, id, parent, tty, age, cpu, args] = fields;
    // Interpret argv only here. Never return the raw command, prompt, cwd
    // or verification key. The resume ID is only a lookup into real logs.
    const [argv0, script = ''] = args.split(/\s+/, 2);
    const bin = path.basename(argv0);
    const isShell = /^(?:ba|da|z)?sh$/.test(bin);
    const executable = isShell || bin === 'node' ? path.basename(script) : bin;
    const runtime = executable === 'claude' || /\/claude\/versions\/\d[^/\s]*$/.test(argv0) ? 'claude'
      : /^(?:codex(?:\.js)?|go-codex(?:-resume)?(?:\.sh)?)$/.test(executable) ? 'codex'
        : /^(?:agy|go-agy(?:\.sh)?)$/.test(executable) ? 'agy' : null;
    const server = runtime === 'codex' && /^(?:\S+\s+){1,2}app-server(?:\s|$)/.test(args);
    const team = runtime === 'claude'
      ? args.match(/(?:^|\s)--agent-id(?:=|\s+)([\w.-]+)@(session-[a-f0-9]{8})(?=\s|$)/i) : null;
    const resume = runtime === 'codex'
      ? args.match(/(?:^|\s)(?:resume|--resume|--session-id)(?:=|\s+)([a-f0-9-]{36})(?=\s|$)/i)?.[1]
      : runtime === 'agy'
        ? args.match(/(?:^|\s)--(?:conversation|conversation-id|resume)(?:=|\s+)([a-f0-9-]{36})(?=\s|$)/i)?.[1] : null;
    const heavy = isShell && executable === 'full-run.sh' ? 'wrapper'
      : /^(?:tsc|vitest)(?:\.(?:m?js|cjs))?$/.test(executable) ? 'worker'
        : /^(?:sleep|vmstat|npx)$/.test(executable) ? executable : null;
    byPid.set(Number(id), {
      pid: Number(id), ppid: Number(parent), tty, age: Number(age), cpu: Number(cpu),
      runtime, server, team: team ? { name: team[1], group: team[2] } : null,
      resume: UUID.test(resume || '') ? resume : null, heavy,
    });
  }
  return byPid;
}

function firstAncestor(processes, pid, predicate) {
  for (let depth = 0; pid > 0 && depth < 128; depth += 1) {
    const proc = processes.get(pid);
    if (!proc) break;
    if (predicate(proc)) return proc;
    if (proc.ppid === pid) break;
    pid = proc.ppid;
  }
  return null;
}

function panesFrom(raw) {
  return raw.split('\n').flatMap((line) => {
    const match = line.match(/^(\S+)\s+(%\d+)\s+(\d+)$/);
    return match && token(match[1]) ? [{ seat: match[1], pane: match[2], pid: Number(match[3]) }] : [];
  });
}

function startTime(stat) {
  const close = stat.lastIndexOf(')');
  return close < 0 ? null : stat.slice(close + 1).trim().split(/\s+/)[19] || null;
}

function claudeSessions(directory, processes, readProc) {
  const live = new Map();
  for (const file of dir(directory)) {
    const match = file.name.match(SESSION_FILE);
    if (!file.isFile() || !match) continue;
    const pid = Number(match[1]);
    if (!processes.has(pid)) continue;
    const record = json(textFile(path.join(directory, file.name)));
    const procStart = startTime(readProc(pid + '/stat'));
    if (record?.pid !== pid || !procStart || String(record.procStart) !== procStart
      || !UUID.test(record.sessionId || '')) continue;
    live.set(pid, {
      pid, sid: record.sessionId, name: shortLabel(record.name),
      status: ['busy', 'idle', 'waiting', 'shell'].includes(record.status) ? record.status : null,
      since: time(record.statusUpdatedAt),
    });
  }
  return live;
}

// A one-pass filename index avoids stat-ing every project for every session.
// Never traverse project subagents or read an arbitrary path from a registry.
function claudeFiles(projects) {
  const files = new Map();
  for (const project of dir(projects)) {
    if (!project.isDirectory()) continue;
    const folder = path.join(projects, project.name);
    for (const entry of dir(folder)) {
      const sid = entry.name.slice(0, -6);
      if (!entry.isFile() || !entry.name.endsWith('.jsonl') || !UUID.test(sid)) continue;
      const file = path.join(folder, entry.name);
      if (!files.has(sid) || (regular(file)?.mtimeMs || 0) > (regular(files.get(sid))?.mtimeMs || 0)) files.set(sid, file);
    }
  }
  return files;
}

function receiptIndex(root) {
  const claude = new Map();
  const codex = new Map();
  const launches = new Map();
  const agy = new Map();
  const read = (name, apply) => root && openRegular(path.join(root, RECEIPT_DIR, name), (fd, stat) => {
    const start = Math.max(0, stat.size - MAX_RECEIPT_BYTES);
    let skip = start > 0;
    scanLines(fd, stat.size, start, (line) => {
      if (skip) { skip = false; return; }
      const row = json(line.toString('utf8'));
      if (row) apply(row);
    });
  });
  read(CLAUDE_LEDGER, (row) => {
    if (UUID.test(row.session_id || '')) claude.set(row.session_id, {
      role: token(row.role), model: token(row.model),
    });
  });
  read(CODEX_LEDGER, (row) => {
    const role = token(row.role);
    const at = time(row.ts);
    const model = token(row.model);
    if (!role || !at) return;
    if (row.launcher === 'go-agy') { agy.set(role, { model, at }); return; }
    if (row.launcher !== 'go-codex' && row.launcher !== 'go-codex-resume') return;
    const sid = UUID.test(row.session_id || '') ? row.session_id : null;
    if (sid && ['bind', 'resume'].includes(row.kind)) codex.set(sid, { role, sid, model, at });
    const last = launches.get(role);
    if (row.kind !== 'bind' || !last || last.launch === row.launch) {
      launches.set(role, { role, sid, model, at, launch: row.launch, kind: row.kind });
    }
  });
  return { claude, codex, launches, agy };
}

function rolloutFiles(home, wanted) {
  const result = new Map();
  if (!wanted.size) return result;
  const sessions = path.join(home, '.codex/sessions');
  function visit(folder, depth) {
    for (const entry of dir(folder)) {
      const file = path.join(folder, entry.name);
      if (depth > 0 && entry.isDirectory() && /^\d{2,4}$/.test(entry.name)) {
        visit(file, depth - 1);
      } else if (depth === 0 && entry.isFile() && entry.name.startsWith('rollout-') && entry.name.endsWith('.jsonl')) {
        const sid = entry.name.slice(-42, -6);
        if (!wanted.has(sid)) continue;
        if (!result.has(sid) || (regular(file)?.mtimeMs || 0) > (regular(result.get(sid))?.mtimeMs || 0)) result.set(sid, file);
      }
    }
  }
  visit(sessions, 3);
  return result;
}

function readTeam(configFile, parent) {
  const team = json(textFile(configFile));
  if (team?.leadSessionId && team.leadSessionId !== parent.sid) return [];
  return Array.isArray(team?.members) ? team.members : [];
}

function teamIdentity(file) {
  return openRegular(file, (fd, stat) => {
    const prefix = Buffer.allocUnsafe(Math.min(stat.size, 64 * 1024));
    const size = fs.readSync(fd, prefix, 0, prefix.length, 0);
    const data = prefix.subarray(0, size);
    if (!data.includes('"agentName"')) return null;
    const facts = {};
    for (const line of data.toString('utf8').split('\n')) {
      if (!line.includes('"agentName"')) continue;
      claudeRecord(facts, json(line));
      if (facts.agentName && facts.teamName) return { name: facts.agentName, group: facts.teamName };
    }
    return null;
  });
}

function addTeammates(claudeDir, sessions, processes, panes, files, identifyTeam) {
  const byPane = new Map(panes.map((pane) => [pane.pane, pane]));
  const seated = new Map(panes.map((pane) => [pane.pid, pane]));
  for (const parent of [...sessions.values()]) {
    const group = 'session-' + parent.sid.slice(0, 8);
    const members = readTeam(path.join(claudeDir, 'teams', group, 'config.json'), parent);
    for (const member of members) {
      const name = token(member?.name);
      if (!name) continue;
      const seat = byPane.get(member.tmuxPaneId);
      const proc = [...processes.values()].find((proc) =>
        proc.team?.name === name && proc.team.group === group
        && (!seat || firstAncestor(processes, proc.pid, (ancestor) => ancestor.pid === seat.pid)));
      if (!proc) continue;
      const existing = sessions.get(proc.pid);
      if (existing) {
        Object.assign(existing, { name: (parent.name || 'claude-' + parent.sid.slice(0, 8)) + '/' + name, seat });
        continue;
      }
      const project = files.has(parent.sid) ? path.dirname(files.get(parent.sid)) : null;
      const projectFiles = [...files].filter(([, file]) => !project || path.dirname(file) === project);
      const joined = time(member.joinedAt);
      let match = null;
      for (const [sid, file] of projectFiles) {
        const stat = regular(file);
        if (!stat || (joined && stat.mtimeMs < joined) || (match && match.at >= stat.mtimeMs)) continue;
        const identity = identifyTeam(file, stat);
        if (identity?.name === name && identity.group === group) match = { sid, at: stat.mtimeMs };
      }
      const pid = proc.pid;
      sessions.set(pid, {
        pid, sid: match?.sid || null,
        name: (parent.name || seated.get(parent.pid)?.seat || 'claude-' + parent.sid.slice(0, 8)) + '/' + name,
        status: typeof member.isActive === 'boolean' ? (member.isActive ? 'busy' : 'idle') : null,
        since: joined, role: token(member.agentType),
      });
    }
  }
}

function classify(session, facts, now, activeChild, leadPids) {
  const outbound = facts.outbound;
  const lastWrite = facts.mtimeMs || null;
  const age = lastWrite ? Math.max(0, now - lastWrite) : null;
  const reply = outbound?.word === 'GATE' && leadPids.some((pid) => facts.inbound?.[pid] > outbound.at);
  if (outbound?.word === 'GATE' && !reply) {
    return { state: 'need', since: outbound.at, gate: outbound.at };
  }
  if (session.status === 'waiting') return { state: 'need', since: session.since };
  if (session.status === 'idle') {
    return outbound?.word === 'DONE'
      ? { state: 'done', since: outbound.at, held: true }
      : { state: 'hold', since: lastWrite || session.since };
  }
  if (session.status === 'busy' && age !== null) {
    if (age <= RECENT_MS) return { state: 'run', since: session.since || lastWrite };
    if (age >= HUNG_MS && !activeChild) return { state: 'broken', since: lastWrite + HUNG_MS };
  }
  return { state: null, since: null };
}

function row(label, runtime, fields = {}) {
  return {
    label, runtime, role: fields.role || null, servedModel: fields.model || null,
    toolCalls: fields.toolCalls ?? null, cap: runtime === 'claude' ? CLAUDE_CAP : null,
    lastActivityAt: iso(fields.lastAt), state: fields.state ?? null, stateSince: iso(fields.since), gateSince: iso(fields.gate),
    // Display-only information stays out of the stable v1 projection.
    requestedModel: fields.model && fields.requested !== fields.model ? fields.requested : null,
    held: fields.held === true,
  };
}

function recentSeatReceipt(process, now, seat, receipts) {
  if (!seat) return null;
  const role = seat.replace(/^cx-/, 'codex-');
  const receipt = receipts.launches.get(role);
  const started = now - process.age * 1000;
  // The receipt is written just before launch or after the binder starts.
  // Do not apply an older seat occupant's bind to a newly opened shell.
  return receipt && receipt.at >= started - 60_000 ? receipt : null;
}

function agyFile(home, procRoot, proc, processes) {
  const brain = path.join(home, '.gemini/antigravity-cli/brain');
  const suffix = '.system_generated/logs/transcript_full.jsonl';
  const idFromFile = (file) => {
    if (!file) return null;
    const [id, ...segments] = path.relative(brain, file).split(path.sep);
    return UUID.test(id) && segments.join('/') === suffix ? id : null;
  };
  const fromResume = proc.resume && path.join(brain, proc.resume, suffix);
  if (fromResume && regular(fromResume)) return { id: proc.resume, file: fromResume };
  // Never inspect an FD's contents: only a link matching the exact, expected
  // brain transcript is evidence that a live process owns a conversation.
  for (const child of processes.values()) {
    if (!firstAncestor(processes, child.pid, (owner) => owner.pid === proc.pid)) continue;
    const directory = path.join(procRoot, String(child.pid), 'fd');
    for (const entry of dir(directory)) {
      if (!entry.isSymbolicLink() || !/^\d+$/.test(entry.name)) continue;
      const file = attempt(() => fs.readlinkSync(path.join(directory, entry.name)));
      const id = idFromFile(file);
      if (id) return { id, file };
    }
  }
  return {};
}

function cpuSample(raw) {
  const match = raw.match(/^cpu\s+([^\r\n]+)/);
  const values = match?.[1].trim().split(/\s+/).slice(0, 8).map(Number);
  if (!values || values.length < 4 || values.some((value) => !Number.isFinite(value))) return null;
  return { idle: values[3], total: values.reduce((sum, value) => sum + value, 0) };
}

function freeCoreReader(cache, readProc, now, sleep) {
  const file = cache && path.join(cache, 'cpu.json');
  let estimate = file && json(textFile(file));
  if (!Number.isFinite(estimate?.at) || !Number.isFinite(estimate?.value)) estimate = null;
  let measuring = null;
  return function getFreeCores(rolling, signal) {
    if (estimate && now() >= estimate.at && now() - estimate.at < CPU_CACHE_MS) return Promise.resolve(estimate.value);
    measuring ||= (async () => {
      const before = cpuSample(readProc('stat'));
      if (!before) return null;
      await sleep(CPU_SAMPLE_MS, undefined, { signal });
      const after = cpuSample(readProc('stat'));
      if (!after || after.total <= before.total || after.idle < before.idle) return null;
      const idle = (after.idle - before.idle) / (after.total - before.total);
      const value = Math.round((idle * TREE_CAP - 2) * 10) / 10;
      estimate = { value, at: now() };
      atomicJson(file, estimate);
      return value;
    })().catch((error) => {
      if (signal?.aborted && error.name === 'AbortError') return estimate?.value ?? null;
      throw error;
    }).finally(() => { measuring = null; });
    return rolling && estimate ? Promise.resolve(estimate.value) : measuring;
  };
}

function rigHeader(readProc, freeCores, roots, processes, labels) {
  const mem = readProc('meminfo').match(/^MemAvailable:\s+(\d+)\s+kB\b/m)?.[1];
  const psi = (kind) => {
    const value = readProc('pressure/' + kind).match(/^some avg10=([\d.]+)/m)?.[1];
    return value === undefined ? null : Number(value);
  };
  const heavy = [];
  const heavyKeys = new Set();
  const add = (proc, state) => {
    const owner = firstAncestor(processes, proc.ppid, (candidate) => labels.has(candidate.pid));
    const label = owner ? labels.get(owner.pid) : 'unattributed';
    const key = label + ':' + state;
    if (heavyKeys.has(key)) return;
    heavyKeys.add(key);
    heavy.push({ label, state });
  };
  const kinds = new Map();
  for (const proc of processes.values()) {
    if (!proc.heavy || proc.heavy === 'wrapper') continue;
    const wrapper = firstAncestor(processes, proc.ppid, (candidate) => candidate.heavy === 'wrapper');
    if (wrapper) {
      const running = proc.heavy === 'worker' || proc.heavy === 'npx';
      if (running || !kinds.has(wrapper.pid)) kinds.set(wrapper.pid, running ? 'running' : 'waiting');
    } else if (proc.heavy === 'worker') {
      add(proc, 'running');
    }
  }
  for (const [pid, state] of kinds) add(processes.get(pid), state);
  heavy.sort((left, right) => left.label.localeCompare(right.label) || left.state.localeCompare(right.state));
  return {
    trees: { count: roots.length, cap: TREE_CAP }, freeCores,
    memAvailableGiB: mem === undefined ? null : Math.round(Number(mem) / 104857.6) / 10,
    psi: { io: psi('io'), cpu: psi('cpu') }, heavy,
  };
}

function localCache(home) {
  const cache = path.join(home, '.cache', 'forge-fleet');
  // Do not write through a cache symlink back onto the Windows drive.
  for (let parent = cache; parent !== path.dirname(parent); parent = path.dirname(parent)) {
    const target = attempt(() => fs.realpathSync(parent));
    if (target) {
      if (/^\/mnt\/o(?:\/|$)/.test(target)) return null;
      for (const name of ['transcript', 'hud-tool-count']) {
        if (attempt(() => fs.lstatSync(path.join(cache, name)))?.isSymbolicLink()) return null;
      }
      return cache;
    }
  }
  return null;
}

function runtimeRoot(processes, proc) {
  if (!proc.runtime) return false;
  // Each Claude CLI (including a teammate CLI) gets a tree of its own.
  return proc.runtime === 'claude' || !firstAncestor(processes, proc.ppid, (parent) => parent.runtime === proc.runtime);
}

function resolveFleetRoot({ override, projectDir, cwd, scriptDir }) {
  const absolute = (value) => {
    if (typeof value !== 'string' || !value.trim()) return null;
    if (path.isAbsolute(value)) return path.resolve(value);
    return cwd && path.isAbsolute(cwd) ? path.resolve(cwd, value) : null;
  };
  const hasLedger = (root) => root && [CLAUDE_LEDGER, CODEX_LEDGER].some((name) =>
    regular(path.join(root, RECEIPT_DIR, name)));

  let note = null;
  if (override !== undefined) {
    const root = absolute(override);
    if (hasLedger(root)) return { root, note };
    note = 'FORGE_FLEET_ROOT is set but holds no launch ledger; ignored';
  }
  for (const start of [projectDir, cwd, scriptDir]) {
    let root = absolute(start);
    while (root) {
      if (hasLedger(root)) return { root, note };
      const parent = path.dirname(root);
      if (parent === root) break;
      root = parent;
    }
  }
  const missing = 'no controller checkout found; launch roles not shown';
  return { root: null, note: note ? note + '; ' + missing : missing };
}

function defaultRoot() {
  return resolveFleetRoot({
    override: process.env.FORGE_FLEET_ROOT,
    projectDir: process.env.CLAUDE_PROJECT_DIR,
    cwd: process.cwd(),
    scriptDir: __dirname,
  });
}

function commandOutput(bin, args) {
  return attempt(() => execFileSync(bin, args, {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 500,
  }), '');
}

function createCollector({
  home = os.homedir(), root, rootInputs, procRoot = '/proc', now = Date.now, sleep = delay,
  readProc = (name) => textFile(path.join(procRoot, name)),
  ps = () => commandOutput('ps', ['-eww', '-o', 'pid=,ppid=,tty=,etimes=,pcpu=,args=']),
  tmux = () => commandOutput('tmux', ['list-panes', '-a', '-F', '#{session_name} #{pane_id} #{pane_pid}']),
} = {}) {
  const resolution = root !== undefined ? { root, note: null }
    : rootInputs ? resolveFleetRoot(rootInputs) : defaultRoot();
  const cache = localCache(home);
  const getFreeCores = freeCoreReader(cache, readProc, now, sleep);
  const teamIndex = new Map();
  const identifyTeam = (file, stat) => {
    const stamp = stat.ino + ':' + stat.size + ':' + stat.mtimeMs;
    const previous = teamIndex.get(file);
    if (previous?.stamp === stamp || (previous?.identity && previous.ino === stat.ino)) return previous.identity;
    const identity = teamIdentity(file);
    teamIndex.set(file, { stamp, ino: stat.ino, identity });
    return identity;
  };
  async function collect({ rolling = false, signal } = {}) {
    const observedAt = now();
    const processes = processList(ps());
    if (!processes.size) throw new Error('process census unavailable');
    const pendingCores = getFreeCores(rolling, signal);
    const panes = panesFrom(tmux());
    const seats = new Map(panes.map((pane) => [pane.pid, pane]));
    const seatOf = (pid) => {
      const process = firstAncestor(processes, pid, (candidate) => seats.has(candidate.pid));
      return process ? seats.get(process.pid)?.seat : null;
    };
    const labels = new Map();
    const rows = [];
    const claudeDir = path.join(home, '.claude');
    const sessions = claudeSessions(path.join(claudeDir, 'sessions'), processes, readProc);
    const files = sessions.size ? claudeFiles(path.join(claudeDir, 'projects')) : new Map();
    addTeammates(claudeDir, sessions, processes, panes, files, identifyTeam);
    const receipts = receiptIndex(resolution.root);
    const leadPids = [...sessions.values()].filter((session) =>
      LEAD.test(session.name || '') || receipts.claude.get(session.sid)?.role === 'lead').map((session) => session.pid);
    const activeParents = new Set();
    for (const proc of processes.values()) {
      if (proc.cpu <= ACTIVE_CHILD_CPU) continue;
      firstAncestor(processes, proc.ppid, (parent) => { activeParents.add(parent.pid); return false; });
    }
    for (const session of sessions.values()) {
      const file = files.get(session.sid);
      const facts = transcript(file, cache, 'claude', claudeRecord, CLAUDE_FACT_TOKENS);
      const counts = file && countSessionToolUses({ transcriptPath: file, sessionId: session.sid, stateDir: cache });
      const receipt = receipts.claude.get(session.sid);
      const label = session.name || seatOf(session.pid) || 'claude-' + session.sid?.slice(0, 8);
      labels.set(session.pid, label);
      rows.push(row(label, 'claude', {
        role: session.role || receipt?.role || (LEAD.test(label) ? 'lead' : null),
        model: facts.model, requested: receipt?.model, toolCalls: counts?.count,
        lastAt: facts.lastRecord || facts.mtimeMs,
        ...classify(session, facts, observedAt, activeParents.has(session.pid), leadPids),
      }));
    }
    const roots = [...processes.values()].filter((proc) => runtimeRoot(processes, proc));
    const codex = roots.filter((proc) => proc.runtime === 'codex' && !(proc.server && proc.ppid === 1)).map((proc) => {
      const seat = seatOf(proc.pid);
      const receipt = recentSeatReceipt(proc, observedAt, seat, receipts);
      const knownResume = proc.resume && receipts.codex.get(proc.resume);
      return { proc, seat, receipt: knownResume || receipt };
    });
    const wanted = new Set(codex.flatMap(({ receipt }) => receipt?.sid ? [receipt.sid] : []));
    const rollouts = rolloutFiles(home, wanted);
    for (const { proc, seat, receipt } of codex) {
      const file = rollouts.get(receipt?.sid);
      const facts = transcript(file, cache, 'codex', otherModel('codex'), [MODEL_TOKEN]);
      const label = seat || (receipt?.sid ? 'codex-' + receipt.sid.slice(0, 8) : 'codex-pid' + proc.pid);
      rows.push(row(label, 'codex', {
        role: receipt?.role, model: facts.model, requested: receipt?.model,
        lastAt: facts.lastRecord || facts.mtimeMs, state: receipt?.sid ? null : 'unbound',
      }));
    }
    if (roots.some((proc) => proc.runtime === 'codex' && proc.server && proc.ppid === 1)) {
      rows.push(row('codex-app-server', 'codex', { role: 'daemon' }));
    }
    for (const proc of roots.filter((proc) => proc.runtime === 'agy')) {
      const seat = seatOf(proc.pid);
      const { id, file } = agyFile(home, procRoot, proc, processes);
      const facts = transcript(file, cache, 'agy', otherModel('agy'), [MODEL_TOKEN]);
      const label = seat || (id ? 'agy-' + id.slice(0, 8) : 'agy-pid' + proc.pid);
      const receipt = receipts.agy.get(seat);
      rows.push(row(label, 'agy', {
        role: receipt ? seat : null, requested: receipt?.model, model: facts.model, lastAt: facts.mtimeMs,
      }));
    }
    const counted = roots.filter((proc) => !(proc.runtime === 'codex' && proc.server && proc.ppid === 1));
    return {
      schema: 'fleet/v1', generatedAt: iso(observedAt),
      header: rigHeader(readProc, await pendingCores, counted, processes, labels),
      rows: rows.sort((left, right) => left.label.localeCompare(right.label)),
    };
  }
  collect.note = resolution.note;
  return collect;
}

function ageText(now, then) {
  if (!then) return '';
  const seconds = Math.max(0, Math.floor((now - Date.parse(then)) / 1000));
  if (seconds < 60) return seconds + 's';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return minutes + 'm';
  return Math.floor(minutes / 60) + 'h' + (minutes % 60 ? minutes % 60 + 'm' : '');
}

function piecesFor(row, now) {
  const age = (value) => ageText(now, value);
  const descriptions = {
    need: row.gateSince ? 'GATE ' + age(row.gateSince) : 'waiting',
    run: 'work ' + age(row.lastActivityAt),
    hold: 'idle ' + age(row.lastActivityAt),
    broken: 'hung? ' + age(row.lastActivityAt),
    done: 'DONE ' + age(row.stateSince) + (row.held ? ', seat held' : ''),
    unbound: 'unbound',
  };
  const served = row.servedModel && (MODELS.find(([pattern]) => pattern.test(row.servedModel))?.[1]
    || [...row.servedModel].slice(0, 7).join(''));
  return [
    descriptions[row.state] || (row.role === 'daemon' ? 'daemon'
      : row.lastActivityAt ? 'seen ' + age(row.lastActivityAt) : row.runtime === 'agy' ? 'activity unknown' : 'unknown'),
    served,
    row.toolCalls,
    row.requestedModel ? 'req ' + row.requestedModel : null,
  ].filter((item) => item !== undefined && item !== null && item !== '');
}

function metric(value) {
  return value === null ? '?' : String(value);
}

function rigLine(snapshot) {
  const { trees, freeCores, memAvailableGiB, psi, heavy } = snapshot.header;
  const codex = snapshot.rows.filter((row) => row.runtime === 'codex' && row.role !== 'daemon').length;
  return 'trees' + trees.count + '/' + trees.cap + ' cx' + codex + ' f' + metric(freeCores)
    + ' m' + metric(memAvailableGiB) + 'G h' + heavy.length + ' i' + metric(psi.io) + ' c' + metric(psi.cpu);
}

function boardFrame(snapshot, width, color) {
  const now = Date.parse(snapshot.generatedAt);
  const stateRows = snapshot.rows.filter((row) => Object.hasOwn(STATES, row.state));
  const { board } = normalize({
    title: 'Fleet · ' + rigLine(snapshot),
    items: stateRows.map((row) => ({
      name: row.label, state: row.state, text: piecesFor(row, now).join(' '),
    })),
    lines: [
      ...snapshot.rows.filter((row) => !Object.hasOwn(STATES, row.state))
        .map((row) => ({ name: row.label, text: piecesFor(row, now).join(' ') })),
      ...snapshot.header.heavy.map(({ label, state }) => ({ name: label, text: 'heavy ' + state })),
    ],
  });
  return render(board, { width, color });
}

// Labels and model tokens cannot contain escapes or emoji. Marks take no
// space; CJK/fullwidth characters in a label take two cells.
function cellWidth(character) {
  if (/\p{Mark}/u.test(character)) return 0;
  const cp = character.codePointAt(0);
  return Number(cp >= 0x1100 && (cp <= 0x115f || cp === 0x2329 || cp === 0x232a
    || (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f)
    || (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff)
    || (cp >= 0xfe10 && cp <= 0xfe19) || (cp >= 0xfe30 && cp <= 0xfe6f)
    || (cp >= 0xff00 && cp <= 0xff60) || (cp >= 0xffe0 && cp <= 0xffe6)
    || (cp >= 0x1b000 && cp <= 0x1b2ff) || (cp >= 0x20000 && cp <= 0x3fffd))) + 1;
}

function cut(text, width) {
  let fit = '';
  for (const character of text) {
    const cells = cellWidth(character);
    if (cells > width) break;
    width -= cells;
    fit += character;
  }
  return fit;
}

function renderDiff(snapshot, width) {
  const priority = { need: 0, broken: 1, run: 2, hold: 3, done: 5 };
  const rows = [...snapshot.rows].sort((a, b) => (priority[a.state] ?? 4) - (priority[b.state] ?? 4));
  const hasOverflow = rows.length + 1 > DIFF_LINES;
  const count = DIFF_LINES - (hasOverflow ? 2 : 1);
  const now = Date.parse(snapshot.generatedAt);
  const lines = rows.slice(0, count).map((row) => {
    const prefix = priority[row.state] <= 1 ? '- ' : row.state === 'done' ? '+ ' : '  ';
    const glyph = STATES[row.state]?.glyph;
    const details = piecesFor(row, now).join(' ');
    const label = cut(row.label, Math.max(5, width - 4 - Math.min(details.length, 20)));
    return cut(prefix + (glyph ? glyph + ' ' : '') + label + ' ' + details, width);
  });
  lines.push(cut('  ' + rigLine(snapshot), width));
  if (hasOverflow) lines.push(cut('  … +' + (rows.length - count) + ' more', width));
  return ['```diff', ...lines, '```', ''].join('\n');
}

function createEvents() {
  let previous = null;
  return (snapshot) => {
    const current = new Map(snapshot.rows.map((row) => [row.label, row.state || 'unknown']));
    const changes = [];
    if (previous) {
      for (const [label, state] of current) {
        const before = previous.get(label);
        if (before === state) continue;
        changes.push(snapshot.generatedAt + ' ' + label + ' ' + (before || 'absent') + '->' + state);
      }
      for (const [label, state] of previous) {
        if (!current.has(label)) changes.push(snapshot.generatedAt + ' ' + label + ' ' + state + '->absent');
      }
    }
    previous = current;
    return changes.length ? changes.join('\n') + '\n' : '';
  };
}

function parseArgs(args) {
  let mode = null;
  let width = null;
  let interval = null;
  let plain = false;
  const seconds = (text, min, max) => {
    const number = /^\d+$/.test(text || '') ? Number(text) : NaN;
    return Number.isSafeInteger(number) && number >= min && number <= max ? number : null;
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (['--json', '--diff', '--watch', '--events'].includes(arg)) {
      if (mode) return null;
      mode = arg.slice(2);
      if (mode === 'watch' && args[i + 1] !== undefined && !args[i + 1].startsWith('--')) {
        interval = seconds(args[++i], 5, 2_147_483);
        if (interval === null) return null;
      }
    } else if (arg === '--width') {
      width = seconds(args[++i], MIN_WIDTH, MAX_WIDTH);
      if (width === null) return null;
    } else if (arg === '--interval') {
      if (interval !== null) return null;
      interval = seconds(args[++i], 1, 2_147_483);
      if (interval === null) return null;
    } else if (arg === '--plain') {
      plain = true;
    } else {
      return null;
    }
  }
  if (args.includes('--interval') && mode !== 'events') return null;
  return { mode: mode || 'diff', interval: interval ?? (mode === 'watch' ? 10 : 30), width, plain };
}

function projectSnapshot(snapshot) {
  return { ...snapshot, rows: snapshot.rows.map(({ requestedModel: _model, held: _held, ...item }) => item) };
}

async function run(args, io, collect) {
  const options = parseArgs(args);
  if (!options) {
    io.error('Usage: fleet [--json | --diff | --watch [seconds] | --events [--interval seconds]] [--width 20..200] [--plain]\n');
    return 2;
  }
  collect ||= createCollector();
  if (collect.note) io.error('fleet: ' + collect.note + '\n');
  const { mode, interval, width, plain } = options;
  const watching = mode === 'watch' && io.isTTY;
  const recurring = watching || mode === 'events';
  const controls = watching && !plain;
  const controller = new globalThis.AbortController();
  const stop = () => controller.abort();
  if (recurring) io.onInterrupt?.(stop);
  if (controls) io.write('\x1b[?25l');
  const events = mode === 'events' ? createEvents() : null;
  try {
    while (!controller.signal.aborted) {
      const tick = Date.now();
      const snapshot = await collect({ rolling: recurring, signal: controller.signal });
      if (controller.signal.aborted) break;
      if (mode === 'json') io.write(JSON.stringify(projectSnapshot(snapshot)) + '\n');
      else if (mode === 'diff') io.write(renderDiff(snapshot, width || DIFF_WIDTH));
      else if (mode === 'events') {
        const update = events(snapshot);
        if (update) io.write(update);
      } else {
        if (controls) io.write('\x1b[2J\x1b[H');
        const columns = io.columns || DIFF_WIDTH;
        io.write(boardFrame(snapshot, width || Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, columns)), controls));
      }
      if (!recurring) break;
      await delay(Math.max(0, interval * 1000 - (Date.now() - tick)), undefined, { signal: controller.signal });
    }
  } catch (error) {
    if (!controller.signal.aborted || error.name !== 'AbortError') throw error;
  } finally {
    if (controls) io.write('\x1b[?25h');
    if (recurring) io.offInterrupt?.(stop);
  }
  return 0;
}

if (require.main === module) {
  run(process.argv.slice(2), {
    write: (value) => process.stdout.write(value),
    error: (value) => process.stderr.write(value),
    get columns() { return process.stdout.columns; },
    isTTY: process.stdout.isTTY === true,
    onInterrupt: (listener) => process.on('SIGINT', listener),
    offInterrupt: (listener) => process.off('SIGINT', listener),
  }).then((code) => { process.exitCode = code; }, () => {
    // Never include an exception/command line that could carry source data.
    process.stderr.write('fleet: could not refresh the local view\n');
    process.exitCode = 1;
  });
}

module.exports = { createCollector, createEvents, renderDiff, resolveFleetRoot, run };
