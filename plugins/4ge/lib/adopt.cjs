'use strict';

const fs = require('fs');
const path = require('path');
const { loadEjected, saveEjected } = require('./eject.cjs');

/**
 * Re-adopt an ejected component back to plugin management.
 * Removes the local copy and clears the ejection record.
 * @param {string} name - Component name
 * @param {string} type - "hook" or "skill"
 * @param {string} projectRoot - Project root directory
 * @returns {{ ok: boolean, message: string }}
 */
function adoptComponent(name, type, projectRoot) {
  const ejData = loadEjected(projectRoot);
  const key = `${type}:${name}`;

  if (!ejData.ejected.includes(key)) {
    return { ok: false, message: `"${name}" (${type}) is not ejected. Nothing to adopt.` };
  }

  const record = ejData[key];
  let deleteWarning = '';

  // A record with no usable dest is refused and kept, so nothing is cleared
  // without knowing what to remove.
  if (!record || typeof record.dest !== 'string' || record.dest === '') {
    return { ok: false, message: `Refusing to adopt ${type} "${name}": its manifest record has no valid dest path. The record is kept.` };
  }

  // Eject records a skill's dest as <root>/.claude/skills/<name>/SKILL.md and
  // copies the whole folder, so adopt removes the folder that holds dest.
  // Every check below runs on that removal target, before any fs call.
  const root = path.resolve(projectRoot);
  const skillsRoot = path.join(root, '.claude', 'skills');
  const resolvedDest = path.resolve(root, record.dest);
  const target = type === 'skill' ? path.dirname(resolvedDest) : resolvedDest;

  if (!target.startsWith(root + path.sep)) {
    return { ok: false, message: `Manifest dest escapes project root: ${record.dest}` };
  }
  // Floor: never the project root, .claude or .claude/skills itself.
  if (target === path.join(root, '.claude') || target === skillsRoot) {
    return { ok: false, message: `Refusing to remove ${target}: manifest dest ${record.dest} points at a protected folder.` };
  }
  // A skill record may remove only its own folder: <root>/.claude/skills/<name>.
  if (type === 'skill') {
    if (name === '' || name === '.' || name === '..' || name.includes('/') || name.includes('\\')) {
      return { ok: false, message: `Refusing to adopt skill "${name}": a skill name must be one folder name.` };
    }
    const ownDir = path.join(skillsRoot, name);
    if (target !== ownDir) {
      return { ok: false, message: `Refusing to remove ${target}: skill "${name}" may remove only its own folder ${ownDir}.` };
    }
  }

  try {
    if (type === 'skill') {
      const skillDir = target;
      const stat = fs.lstatSync(skillDir);
      if (stat.isSymbolicLink()) {
        fs.unlinkSync(skillDir);
      } else if (stat.isDirectory()) {
        fs.rmSync(skillDir, { recursive: true });
      }
    } else {
      if (fs.existsSync(target)) fs.unlinkSync(target);
    }
  } catch (err) {
    deleteWarning = ` Warning: local file cleanup failed (${err.message}). Remove manually.`;
  }

  // Clear from manifest
  ejData.ejected = ejData.ejected.filter(k => k !== key);
  delete ejData[key];
  saveEjected(projectRoot, ejData);

  return { ok: true, message: `Re-adopted ${type} "${name}". Plugin version will be used.${deleteWarning}` };
}

module.exports = { adoptComponent };
