import fs from 'node:fs';
import path from 'node:path';
import { it } from 'vitest';

const root = path.resolve(import.meta.dirname, '../../..');
// Independent source files, not the checkout's directory name or the file under test.
const sourceMarkers = ['scripts/sync-plugin-os.cjs', 'lib/decision-record.cjs'];

export function repoFile(file, checkout = root) {
  if (fs.existsSync(path.join(checkout, file))) return true;
  const normalized = file.replace(/\\/g, '/');
  if (normalized.startsWith('plugins/4ge/') || sourceMarkers.some(marker => fs.existsSync(path.join(checkout, marker)))) {
    throw new Error(`Missing required fixture: ${file}`);
  }
  return false;
}

// Keep every comparison registered, with its missing input in the skipped title.
export function repoTest(...files) {
  const missing = files.filter(file => !repoFile(file));
  if (!missing.length) return it;
  return (title, ...args) => it.skip(`${title} (not shipped: ${missing.join(', ')})`, ...args);
}
