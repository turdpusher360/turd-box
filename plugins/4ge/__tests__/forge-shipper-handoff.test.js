import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

// 2.11.15 fix 8: forge-shipper told Phase 7 to "Update HANDOFF.md", a root file
// the repo stopped tracking. The forge skill's Phase 7 writes the per-session
// `_runs/HANDOFF-S{N}.md`; the agent must point at the same file.

const pluginRoot = path.resolve(import.meta.dirname, '..');
const read = (rel) => fs.readFileSync(path.join(pluginRoot, rel), 'utf8');

describe('forge-shipper handoff target', () => {
  it('names the per-session handoff file the forge skill uses', () => {
    const agent = read('agents/forge-shipper.md');
    expect(read('skills/forge/SKILL.md')).toContain('_runs/HANDOFF-S{N}.md');
    expect(agent).toContain('_runs/HANDOFF-S{N}.md');
  });

  it('no longer tells the agent to update a root HANDOFF.md', () => {
    expect(read('agents/forge-shipper.md')).not.toMatch(/Update HANDOFF\.md/);
  });

  it('asks the lead for the frame number it needs for the file name', () => {
    const agent = read('agents/forge-shipper.md');
    const inputContract = agent.split('## Input Contract')[1].split('## Process')[0];
    expect(inputContract).toMatch(/frame number N/);
  });
});
