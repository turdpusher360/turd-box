'use strict';
/**
 * Context Phoenix — standalone session context compaction helper.
 *
 * Wraps the extractDCD + writeDCD pipeline and returns a result object
 * suitable for CLI and programmatic use.
 *
 * @module context-phoenix
 */

const path = require('path');

/**
 * Compact the current session context into a DCD-style summary and write it
 * to _runs/decision-chain-latest.md, or return an in-memory preview.
 *
 * @param {object} [opts]
 * @param {string} [opts.projectRoot] - Absolute path to project root (default: process.cwd())
 * @param {string} [opts.sessionId]   - Session ID for file-tracking lookup (optional)
 * @param {string} [opts.trigger]     - Trigger label written into the DCD ('manual' default)
 * @param {boolean} [opts.dryRun]    - Preview without creating or changing files
 * @returns {{ outputPath: string|null, wordCount: number, metadata: object, content?: string }}
 */
function compact(opts) {
  const options = opts || {};
  const projectRoot = options.projectRoot || process.cwd();
  const sessionId   = options.sessionId   || undefined;
  const trigger     = options.trigger     || 'manual';

  const { extractDCD, writeDCD } = require('../vendor/lib/dcd-extract.cjs');

  const result = extractDCD({ cwd: projectRoot, sessionId, trigger });
  const wordCount  = result.content
    .split(/\s+/)
    .filter(Boolean)
    .length;

  if (options.dryRun) {
    return { outputPath: null, wordCount, metadata: result.metadata, content: result.content };
  }
  writeDCD(projectRoot, result.content);
  const outputPath = path.join(projectRoot, '_runs', 'decision-chain-latest.md');
  return { outputPath, wordCount, metadata: result.metadata };
}

module.exports = { compact };
