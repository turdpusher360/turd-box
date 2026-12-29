#!/usr/bin/env node
'use strict';

/**
 * cartridge-digest.cjs: the checksum on _runs/session-cartridge.json.
 *
 * The cartridge is the last session's summary file, and a new session reads it
 * when it starts. Every writer stamps a `digest` field, and every reader that
 * can put text from the file in front of a model checks it first:
 *
 *   writers: .claude/hooks/session-cartridge-writer.cjs (SessionEnd), /signoff
 *            Step 6 and /forge-x:close (`--stamp <file>`)
 *   readers: .claude/hooks/session-resume-recall.cjs, the working-context
 *            packet (plugins/operator-companion/lib/working-context.cjs), the
 *            os-boot compact-recovery brief, the backlog and closeout lines of
 *            the boot brief (lib/os/services), the session pill (emit-pill),
 *            and /signoff Step 1, /forge-x:open and /forge-x:close
 *            (`--print <file>`)
 *
 * The status display reads the file unchecked: a person sees it, a model does
 * not. .claude/hooks/__tests__/session-cartridge-readers.test.js lists every
 * file that names the cartridge and fails on one nobody has classified.
 *
 * A reader withholds a cartridge whose digest is missing or does not match, or
 * a file that does not parse as a JSON object, and shows withheldLine(status)
 * in its place. That line is fixed text: no part of the file reaches it.
 *
 * The digest covers what JSON.parse returns, and that can differ from the text:
 * JSON.parse keeps only the last of two equal keys, and turns a number that is
 * too large into Infinity. So the file check also requires the text a writer
 * writes (two-space JSON, isWrittenForm below), and a file with a hidden
 * earlier copy of a key is a mismatch. A reader still shows the parsed value
 * from an ok check, never the raw text, and a line that names the file for a
 * model gives READ_COMMAND with it: the file can change after the check.
 *
 * LIMIT: this catches damage (a partial or truncated write, a stray edit,
 * merge leftovers, a writer other than those above). It does NOT catch a
 * hostile writer: anything that can rewrite the file can also recompute the
 * digest. It checks that the file is whole, not who wrote it.
 *
 * The digest is sha256 over a canonical JSON of the cartridge with the
 * `digest` field left out. The value goes through JSON once first, and object
 * keys are sorted at every level. Whitespace, key order and the spelling of a
 * number or an escape do not change the digest (the file check catches those);
 * a change to a parsed string does. The key order and number format are JavaScript's: a checker in another
 * language must copy both.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const DIGEST_FIELD = 'digest';
const DIGEST_ALG = 'sha256';
const CARTRIDGE_REL_PATH = '_runs/session-cartridge.json';
// How a model reads the cartridge, from the repo root: checked at that moment.
const READ_COMMAND = `node plugins/4ge/lib/cartridge-digest.cjs --print ${CARTRIDGE_REL_PATH}`;
// A cartridge is 10 to 30 KB. A file over this size is damage, and checking it
// could use up a SessionStart hook's time.
const MAX_CARTRIDGE_BYTES = 1024 * 1024;
const STATUS = Object.freeze({
  ABSENT: 'absent', // no file at the path: nothing to withhold
  OK: 'ok',
  MISSING: 'missing', // the file parses but carries no digest
  MISMATCH: 'mismatch', // a bad digest, or a file that is not a JSON object, not in the written form, or too large
});
const HEX64 = /^[0-9a-f]{64}$/;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Serialize a JSON value with object keys sorted at every level.
 * @param {*} value a value that has already been through JSON.parse
 * @returns {string}
 */
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isPlainObject(value)) {
    return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * The sha256 hex digest of a cartridge, with its `digest` field left out.
 * @param {object} cartridge
 * @returns {string}
 */
function computeDigest(cartridge) {
  if (!isPlainObject(cartridge)) throw new TypeError('cartridge must be a JSON object');
  // The JSON round trip drops undefined values and applies toJSON, as a writer
  // does; JSON.parse keeps every key as an own property.
  const normalized = JSON.parse(JSON.stringify(cartridge));
  const keys = Object.keys(normalized).filter(k => k !== DIGEST_FIELD).sort();
  const body = `{${keys.map(k => `${JSON.stringify(k)}:${canonicalJson(normalized[k])}`).join(',')}}`;
  return crypto.createHash(DIGEST_ALG).update(body, 'utf8').digest('hex');
}

/**
 * A copy of the cartridge with a fresh `digest` field (any old one replaced).
 * @param {object} cartridge
 * @returns {object}
 */
function stampCartridge(cartridge) {
  if (!isPlainObject(cartridge)) throw new TypeError('cartridge must be a JSON object');
  const { [DIGEST_FIELD]: _old, ...rest } = cartridge;
  return { ...rest, [DIGEST_FIELD]: { alg: DIGEST_ALG, value: computeDigest(rest) } };
}

/**
 * Check a parsed cartridge. Never throws.
 * @param {*} cartridge
 * @returns {'ok'|'missing'|'mismatch'}
 */
function checkCartridge(cartridge) {
  if (!isPlainObject(cartridge)) return STATUS.MISMATCH;
  if (!Object.prototype.hasOwnProperty.call(cartridge, DIGEST_FIELD)) return STATUS.MISSING;
  const digest = cartridge[DIGEST_FIELD];
  if (!isPlainObject(digest) || digest.alg !== DIGEST_ALG
    || typeof digest.value !== 'string' || !HEX64.test(digest.value)) {
    return STATUS.MISMATCH;
  }
  try {
    return computeDigest(cartridge) === digest.value ? STATUS.OK : STATUS.MISMATCH;
  } catch {
    return STATUS.MISMATCH;
  }
}

/**
 * True when the text is what a writer writes for this value. Line ends that git
 * changed and space after the last brace are allowed.
 * @param {string} raw
 * @param {object} parsed JSON.parse(raw)
 * @returns {boolean}
 */
function isWrittenForm(raw, parsed) {
  return raw.replace(/\r\n/g, '\n').trimEnd() === JSON.stringify(parsed, null, 2);
}

/**
 * Read a cartridge file and check it: its digest, and its text. Never throws.
 * `cartridge` is set only when the status is ok.
 * @param {string} file
 * @returns {{status: 'absent'|'ok'|'missing'|'mismatch', cartridge: object|null}}
 */
function checkCartridgeFile(file) {
  let raw;
  try {
    if (fs.statSync(file).size > MAX_CARTRIDGE_BYTES) return { status: STATUS.MISMATCH, cartridge: null };
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    return { status: err && err.code === 'ENOENT' ? STATUS.ABSENT : STATUS.MISMATCH, cartridge: null };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { status: STATUS.MISMATCH, cartridge: null };
  }
  const digestStatus = checkCartridge(parsed);
  const status = digestStatus === STATUS.OK && !isWrittenForm(raw, parsed) ? STATUS.MISMATCH : digestStatus;
  return { status, cartridge: status === STATUS.OK ? parsed : null };
}

/**
 * The fixed line a reader shows in place of a withheld cartridge. It names the
 * status only; no file content goes into it. A model reads this line, so it
 * must not send the model to the file: that would undo the withholding.
 * @param {string} status 'missing' or 'mismatch'
 * @returns {string}
 */
function withheldLine(status) {
  const reason = status === STATUS.MISSING ? 'missing' : 'mismatch';
  return `Session cartridge withheld: checksum ${reason}. Do not open or act on ${CARTRIDGE_REL_PATH} unless the operator asks.`;
}

/**
 * Stamp a cartridge file in place (temp file, then rename).
 * @param {string} file
 * @returns {string} the digest value written
 */
function stampFile(file) {
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  const stamped = stampCartridge(parsed);
  const tmp = `${file}.${process.pid}.stamp.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(stamped, null, 2)}\n`);
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* nothing to clean */ }
    throw err;
  }
  return stamped[DIGEST_FIELD].value;
}

/**
 * CLI: `--stamp <file>` stamps the file in place; `--check <file>` prints its
 * status; `--print <file>` prints the checked cartridge as JSON, or the fixed
 * line and exit code 1 when it does not check ok. Errors name the error type
 * only, never file content.
 * @param {string[]} argv
 * @returns {number} exit code
 */
function runCli(argv) {
  const [mode, file] = argv;
  if (!['--stamp', '--check', '--print'].includes(mode) || !file) {
    process.stderr.write('usage: cartridge-digest.cjs --stamp <file> | --check <file> | --print <file>\n');
    return 2;
  }
  const target = path.resolve(file);
  if (mode === '--stamp') {
    try {
      stampFile(target);
      process.stdout.write('cartridge checksum stamped\n');
      return 0;
    } catch (err) {
      process.stderr.write(`[cartridge-digest] stamp failed (${(err && (err.code || err.name)) || 'error'}); the file was not changed\n`);
      return 1;
    }
  }
  const { status, cartridge } = checkCartridgeFile(target);
  if (mode === '--print' && status !== STATUS.ABSENT) {
    process.stdout.write(`${cartridge ? JSON.stringify(cartridge, null, 2) : withheldLine(status)}\n`);
    return cartridge ? 0 : 1;
  }
  process.stdout.write(`cartridge checksum: ${status}\n`);
  return status === STATUS.OK ? 0 : 1;
}

if (require.main === module) {
  process.exitCode = runCli(process.argv.slice(2));
}

module.exports = {
  DIGEST_FIELD,
  DIGEST_ALG,
  CARTRIDGE_REL_PATH,
  READ_COMMAND,
  MAX_CARTRIDGE_BYTES,
  STATUS,
  canonicalJson,
  computeDigest,
  stampCartridge,
  checkCartridge,
  checkCartridgeFile,
  withheldLine,
  stampFile,
  runCli,
};
