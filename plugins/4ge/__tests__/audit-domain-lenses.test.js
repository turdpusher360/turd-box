import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { repoFile, repoTest } from './repo-fixture.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../..');

const agentPaths = [
  'plugins/4ge/agents/master-auditor.md',
  '.claude/agents/master-auditor.md',
  'components/agents/master-auditor.md',
];
const candidatePaths = [
  ...agentPaths.filter(file => repoFile(file)),
  'plugins/4ge/skills/audit-implementation/SKILL.md',
  'plugins/4ge/skills/audit-integration/SKILL.md',
  'plugins/4ge/skills/audit-config/SKILL.md',
];

const sources = Object.fromEntries(
  candidatePaths.map((relativePath) => [
    relativePath,
    fs.readFileSync(path.join(repoRoot, relativePath), 'utf8'),
  ]),
);

const fixtureIds = [
  'audit-api-error-contract-v1',
  'audit-performance-measure-first-v1',
  'audit-observability-false-success-v1',
  'audit-migration-expand-contract-v1',
  'audit-adr-tradeoffs-v1',
];
const nonControllerSentence =
  'These lenses enrich the existing domain auditors. They do not replace DFE, create a planner, authorize implementation, or merge source/test/runtime/CI/deploy/operator proof planes.';

describe('S649 audit-domain lens contract', () => {
  for (const agentPath of agentPaths) {
    const check = repoTest(agentPath);
    check(`${agentPath}: keeps the five evidence lenses and non-controller boundary`, () => {
      for (const fixtureId of fixtureIds) {
        expect(sources[agentPath], `${agentPath} missing ${fixtureId}`).toContain(fixtureId);
      }
      expect(sources[agentPath]).toContain(nonControllerSentence);
    });

    check(`${agentPath}: uses each frozen cross-harness audit ID exactly once`, () => {
      expect(new Set(fixtureIds).size).toBe(fixtureIds.length);
      for (const fixtureId of fixtureIds) {
        expect(sources[agentPath].split(fixtureId).length - 1, `${agentPath}:${fixtureId}`).toBe(1);
      }
    });
  }

  it('contains no upstream identity, install command, or new top-level route', () => {
    for (const [relativePath, source] of Object.entries(sources)) {
      expect(source, relativePath).not.toMatch(/addyosmani/i);
      expect(source, relativePath).not.toMatch(
        /https?:\/\/[^\s)]*(?:addyosmani\/agent-skills|nextlevelbuilder\/ui-ux-pro-max-skill)/i,
      );
      expect(source, relativePath).not.toMatch(/npm install/i);
      expect(source, relativePath).not.toMatch(/plugin install/i);
      expect(source, relativePath).not.toMatch(/new top-level route/i);
    }
  });

  for (const agentPath of agentPaths.slice(0, 2)) {
    repoTest(agentPath)(`preserves line endings and verification dates in ${agentPath}`, () => {
      expect(sources[agentPath].endsWith('\n'), `${agentPath} must end with LF`).toBe(true);
      expect(sources[agentPath], `${agentPath} must not contain CRLF`).not.toContain('\r\n');
      // last-verified advances on every re-verification; assert the field's shape, not a date.
      expect(sources[agentPath]).toMatch(/^last-verified: \d{4}-\d{2}-\d{2}$/m);
    });
  }
  repoTest(agentPaths[2])('preserves the verification date placeholder in the template', () => {
    expect(sources[agentPaths[2]]).toContain('last-verified: {{DATE}}');
  });
});
