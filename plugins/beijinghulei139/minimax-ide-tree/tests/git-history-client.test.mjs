import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const { condenseBlame, formatCommitDate } = require('../miniapp/client/git-history.js');

test('condenses consecutive lines from the same commit into runs', () => {
  const runs = condenseBlame([
    { line: 1, hash: 'aaaaaaa', shortHash: 'aaaaaaa', author: 'Alice', date: '2026-12-01T10:00:00.000Z', text: 'a' },
    { line: 2, hash: 'aaaaaaa', shortHash: 'aaaaaaa', author: 'Alice', date: '2026-12-01T10:00:00.000Z', text: 'b' },
    { line: 3, hash: 'bbbbbbb', shortHash: 'bbbbbbb', author: 'Bob', date: '2026-11-30T09:00:00.000Z', text: 'c' },
    { line: 5, hash: 'bbbbbbb', shortHash: 'bbbbbbb', author: 'Bob', date: '2026-11-30T09:00:00.000Z', text: 'd' },
  ]);
  assert.equal(runs.length, 3);
  assert.deepEqual(runs[0], {
    hash: 'aaaaaaa',
    shortHash: 'aaaaaaa',
    author: 'Alice',
    date: '2026-12-01T10:00:00.000Z',
    startLine: 1,
    endLine: 2,
    count: 2,
  });
  assert.equal(runs[1].startLine, 3);
  assert.equal(runs[1].count, 1);
  assert.equal(runs[2].startLine, 5);
  assert.equal(runs[2].count, 1);
});

test('condenseBlame returns an empty list for empty input', () => {
  assert.deepEqual(condenseBlame([]), []);
  assert.deepEqual(condenseBlame(null), []);
  assert.deepEqual(condenseBlame([{ line: 1 }]), []);
});

test('formatCommitDate renders local YYYY-MM-DD HH:mm and tolerates bad input', () => {
  const iso = '2026-12-01T10:00:00.000Z';
  const date = new Date(iso);
  const pad = (value) => String(value).padStart(2, '0');
  const expected = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  assert.equal(formatCommitDate(iso), expected);
  assert.equal(formatCommitDate(''), '');
  assert.equal(formatCommitDate('not-a-date'), '');
});
