import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { composeSource, extractRegions, lockedIntact, regionAt, sameRegions } from '../studioSource.ts';

const template = {
  regions: [{ id: 'a', kind: 'module', label: 'A' }, { id: 'b', kind: 'body', label: 'B' }],
  locked: ['// L0\n', '\n// L1\n', '\n// L2\n'],
};

describe('Strategy Studio source', () => {
  it('TC-UI-SRC-001: compose then extract gives back the regions', () => {
    const { text, locked } = composeSource(template, { a: 'const x = 1;', b: '  ctx.log("hi");' });
    assert.equal(text, '// L0\nconst x = 1;\n// L1\n  ctx.log("hi");\n// L2\n');
    assert.deepEqual(extractRegions(text, template, locked), { a: 'const x = 1;', b: '  ctx.log("hi");' });
  });

  it('TC-UI-SRC-002: a change inside a locked segment is detected', () => {
    const { text, locked } = composeSource(template, { a: 'x', b: 'y' });
    const broken = text.replace('// L1', '// LX');
    assert.equal(lockedIntact(broken, template, locked), false);
    assert.equal(extractRegions(broken, template, locked), null);
    assert.equal(lockedIntact(text + ' ', template, locked), false, 'text after the last locked segment');
  });

  it('TC-UI-SRC-003: offsets map to regions; locked text maps to none', () => {
    const { locked } = composeSource(template, { a: 'abc', b: '' });
    assert.equal(regionAt(2, template, locked), null);
    assert.equal(regionAt(locked[0].end + 1, template, locked), 'a');
    assert.equal(regionAt(locked[2].start, template, locked), 'b');
  });

  it('TC-UI-SRC-004: trailing newlines and CRLF are normalised like the server does', () => {
    const { locked } = composeSource(template, { a: 'x', b: 'y' });
    const text = '// L0\nx\r\n\n\n// L1\ny\n// L2\n';
    const at = (seg: string, from = 0) => { const start = text.indexOf(seg, from); return { start, end: start + seg.length }; };
    const shifted = [at(template.locked[0]), at(template.locked[1], 6), at(template.locked[2], 17)];
    assert.deepEqual(extractRegions(text, template, shifted), { a: 'x', b: 'y' });
    assert.ok(sameRegions({ a: 'x' }, { a: 'x', b: '' }));
    assert.ok(!sameRegions({ a: 'x' }, { a: 'y' }));
    assert.ok(locked.length === 3);
  });
});
