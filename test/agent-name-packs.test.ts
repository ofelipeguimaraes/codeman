/**
 * The subagent cards' name packs (src/web/public/agent-name-packs.js): every pack is
 * pickable, big enough and free of repeats, and the default pack exists.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';

const source = readFileSync(join(__dirname, '../src/web/public/agent-name-packs.js'), 'utf8');
const packs = vm.runInNewContext(`${source}\nAGENT_NAME_PACKS`) as Array<{
  id: string;
  label: string;
  names: string[];
}>;

describe('subagent name packs', () => {
  it('starts with the common names, the default', () => {
    expect(packs[0].id).toBe('common');
  });

  it('gives every pack a unique id, a label and at least 16 different names', () => {
    expect(new Set(packs.map((p) => p.id)).size).toBe(packs.length);
    for (const pack of packs) {
      expect(pack.id).toMatch(/^[a-z][a-z-]*$/);
      expect(pack.label.trim()).not.toBe('');
      expect(pack.names.length, pack.id).toBeGreaterThanOrEqual(16);
      expect(new Set(pack.names).size, pack.id).toBe(pack.names.length);
      for (const name of pack.names) expect(name.trim(), pack.id).toBe(name);
    }
  });
});
