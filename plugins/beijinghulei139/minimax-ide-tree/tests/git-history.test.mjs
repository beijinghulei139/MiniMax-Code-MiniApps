import assert from 'node:assert/strict';
import test from 'node:test';

import {
  parseLogOutput,
  parseCommitOutput,
  parseCommitDiff,
  parseBlamePorcelain,
  createGitHistory,
} from '../miniapp/node/git-history.mjs';

test('parses log records separated by record and field markers', () => {
  const raw = [
    '\u001e1111111111111111111111111111111111111111\u00001111111\u0000Alice\u00002026-12-01T10:00:00+08:00\u0000feat: add parser',
    '\u001e2222222222222222222222222222222222222222\u00002222222\u0000Bob\u00002026-11-30T09:00:00+08:00\u0000fix: handle empty input',
    '',
  ].join('\n');

  const entries = parseLogOutput(raw);
  assert.equal(entries.length, 2);
  assert.deepEqual(entries[0], {
    hash: '1111111111111111111111111111111111111111',
    shortHash: '1111111',
    author: 'Alice',
    date: '2026-12-01T10:00:00+08:00',
    subject: 'feat: add parser',
  });
  assert.equal(entries[1].author, 'Bob');
  assert.deepEqual(parseLogOutput(''), []);
  assert.deepEqual(parseLogOutput('\n'), []);
});

test('parses commit header and diff body', () => {
  const raw = [
    '\u001eaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\u0000aaaaaaa\u0000Alice\u00002026-12-01T10:00:00+08:00\u0000fix: tweak b\u0000line one\nline two\u001e',
    '',
    'diff --git a/app.js b/app.js',
    'index 111..222 100644',
    '--- a/app.js',
    '+++ b/app.js',
    '@@ -1,2 +1,2 @@',
    ' const a = 1;',
    '-const b = 2;',
    '+const b = 3;',
    '',
  ].join('\n');

  const parsed = parseCommitOutput(raw);
  assert.equal(parsed.hash, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
  assert.equal(parsed.shortHash, 'aaaaaaa');
  assert.equal(parsed.author, 'Alice');
  assert.equal(parsed.subject, 'fix: tweak b');
  assert.equal(parsed.body, 'line one\nline two');
  assert.equal(parsed.diff.includes('+const b = 3;'), true);
  assert.equal(parseCommitOutput(''), null);
});

test('parses commit diff into files with status and line counts', () => {
  const diff = [
    'diff --git a/app.js b/app.js',
    'index 111..222 100644',
    '--- a/app.js',
    '+++ b/app.js',
    '@@ -1,2 +1,2 @@',
    ' const a = 1;',
    '-const b = 2;',
    '+const b = 3;',
    'diff --git a/new.txt b/new.txt',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/new.txt',
    '@@ -0,0 +1,2 @@',
    '+hello',
    '+world',
    'diff --git a/gone.txt b/gone.txt',
    'deleted file mode 100644',
    '--- a/gone.txt',
    '+++ /dev/null',
    '@@ -1 +0,0 @@',
    '-bye',
    'diff --git a/old.js b/moved.js',
    'similarity index 100%',
    'rename from old.js',
    'rename to moved.js',
    '',
  ].join('\n');

  const stats = parseCommitDiff(diff);
  assert.equal(stats.files.length, 4);
  assert.deepEqual(stats.files[0], { path: 'app.js', oldPath: 'app.js', status: 'modified', additions: 1, deletions: 1, binary: false });
  assert.equal(stats.files[1].status, 'added');
  assert.equal(stats.files[1].additions, 2);
  assert.equal(stats.files[2].status, 'deleted');
  assert.equal(stats.files[2].deletions, 1);
  assert.equal(stats.files[3].status, 'renamed');
  assert.equal(stats.files[3].oldPath, 'old.js');
  assert.equal(stats.files[3].path, 'moved.js');
  assert.equal(stats.additions, 3);
  assert.equal(stats.deletions, 2);
});

test('parses porcelain blame blocks into lines', () => {
  const raw = [
    '1111111111111111111111111111111111111111 1 1 2',
    'author Alice',
    'author-mail <alice@example.com>',
    'author-time 1764554400',
    'author-tz +0800',
    'summary feat: add parser',
    'filename src/app.js',
    '\tconst a = 1;',
    '2222222222222222222222222222222222222222 1 2 1',
    'author Bob',
    'author-time 1764554400',
    'summary fix: tweak',
    'filename src/app.js',
    '\tconst b = 3;',
    '',
  ].join('\n');

  const lines = parseBlamePorcelain(raw);
  assert.equal(lines.length, 2);
  assert.deepEqual(lines[0], {
    line: 1,
    hash: '1111111111111111111111111111111111111111',
    shortHash: '1111111',
    author: 'Alice',
    date: '2025-12-01T02:00:00.000Z',
    text: 'const a = 1;',
  });
  assert.equal(lines[1].line, 2);
  assert.equal(lines[1].author, 'Bob');
  assert.equal(lines[1].text, 'const b = 3;');
});

function makeHistory(overrides = {}) {
  const calls = [];
  const history = createGitHistory({
    runGit: async (root, args) => {
      calls.push(args);
      return { ok: true, stdout: '' };
    },
    checkGitRepo: async () => ({ ok: true, prefix: '' }),
    normalizeRel: (value) => {
      const parts = String(value).split('/').filter(Boolean);
      return parts.some((part) => part === '.' || part === '..') ? null : parts;
    },
    stripRepoPrefix: (prefix, repoPath) => {
      if (!prefix) return repoPath;
      if (repoPath === prefix) return '';
      return repoPath.startsWith(`${prefix}/`) ? repoPath.slice(prefix.length + 1) : null;
    },
    ...overrides,
  });
  return { history, calls };
}

test('getLog rejects traversal and passes through git failures', async () => {
  const { history, calls } = makeHistory();
  const escaped = await history.getLog('/root', { path: '../etc/passwd' });
  assert.equal(escaped.status, 403);
  assert.equal(escaped.body.error, 'outside_root');
  assert.equal(calls.length, 0);

  const missing = makeHistory({
    runGit: async () => ({ ok: false, reason: 'not_a_repo' }),
    checkGitRepo: async () => ({ ok: false, reason: 'not_a_repo' }),
  });
  const result = await missing.history.getLog('/root', {});
  assert.equal(result.status, 200);
  assert.equal(result.body.available, false);
  assert.equal(result.body.reason, 'not_a_repo');
});

test('getLog builds repo, prefix-scoped and file follow commands with clamped limits', async () => {
  const repoLog = makeHistory();
  const repoResult = await repoLog.history.getLog('/root', { limit: 9999, skip: 100 });
  assert.equal(repoResult.status, 200);
  assert.equal(repoResult.body.available, true);
  assert.deepEqual(repoResult.body.entries, []);
  const repoCall = repoLog.calls[0];
  assert.equal(repoCall[0], 'log');
  assert.equal(repoCall.includes('--max-count=200'), true);
  assert.equal(repoCall.includes('--skip=100'), true);
  assert.equal(repoCall.includes('--follow'), false);

  const prefixLog = makeHistory({ checkGitRepo: async () => ({ ok: true, prefix: 'sub/dir' }) });
  await prefixLog.history.getLog('/root', {});
  const prefixCall = prefixLog.calls[0];
  assert.equal(prefixCall[prefixCall.length - 2], '--');
  assert.equal(prefixCall[prefixCall.length - 1], '.');

  const fileLog = makeHistory();
  const fileResult = await fileLog.history.getLog('/root', { path: 'src/app.js', limit: 9999 });
  assert.equal(fileResult.body.path, 'src/app.js');
  const fileCall = fileLog.calls.find((args) => args[0] === 'log');
  assert.equal(fileCall.includes('--follow'), true);
  assert.equal(fileCall.includes('--max-count=200'), true);
  assert.equal(fileCall[fileCall.length - 2], '--');
  assert.equal(fileCall[fileCall.length - 1], 'src/app.js');
});

test('getLog skips --follow in partial clones to avoid lazy blob fetches', async () => {
  const calls = [];
  const { history } = makeHistory({
    runGit: async (root, args) => {
      calls.push(args);
      if (args[0] === 'config') return { ok: true, stdout: 'true\n' };
      return { ok: true, stdout: '' };
    },
  });
  const result = await history.getLog('/root', { path: 'README.zh-CN.md' });
  assert.equal(result.status, 200);
  const logCall = calls.find((args) => args[0] === 'log');
  assert.equal(logCall.includes('--follow'), false);
  assert.equal(logCall[logCall.length - 2], '--');
  assert.equal(logCall[logCall.length - 1], 'README.zh-CN.md');
});

test('getLog reports hasMore when a full page is returned', async () => {
  const entries = Array.from({ length: 2 }, (_, i) => `\u001e${'a'.repeat(40)}\u0000aaaaaaa\u0000Alice\u00002026-12-01T10:00:00+08:00\u0000c${i}`).join('\n');
  const { history } = makeHistory({ runGit: async () => ({ ok: true, stdout: entries }) });
  const full = await history.getLog('/root', { limit: 2 });
  assert.equal(full.body.entries.length, 2);
  assert.equal(full.body.hasMore, true);
  const partial = await history.getLog('/root', { limit: 3 });
  assert.equal(partial.body.hasMore, false);
});

test('getCommit validates hash and splits commit output', async () => {
  const raw = [
    '\u001eaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\u0000aaaaaaa\u0000Alice\u00002026-12-01T10:00:00+08:00\u0000feat: add\u0000\u001e',
    '',
    'diff --git a/app.js b/app.js',
    '--- a/app.js',
    '+++ b/app.js',
    '@@ -1 +1 @@',
    '-a',
    '+b',
    '',
  ].join('\n');
  const { history, calls } = makeHistory({
    runGit: async (root, args) => {
      calls.push(args);
      if (args[0] === 'cat-file') return { ok: true, stdout: 'commit\n' };
      return { ok: true, stdout: raw };
    },
  });

  const invalid = await history.getCommit('/root', '../bad');
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.error, 'invalid_hash');
  assert.equal(calls.length, 0);

  const result = await history.getCommit('/root', 'aaaaaaa');
  assert.equal(result.status, 200);
  assert.equal(result.body.available, true);
  assert.equal(result.body.subject, 'feat: add');
  assert.equal(result.body.files.length, 1);
  assert.equal(result.body.files[0].additions, 1);
  assert.equal(result.body.additions, 1);
  assert.equal(result.body.deletions, 1);
  assert.equal(result.body.truncated, false);
  const showCall = calls.find((args) => args[0] === 'show');
  assert.equal(showCall.includes('--no-color'), true);
  assert.equal(showCall[showCall.length - 3], 'aaaaaaa');
  assert.equal(showCall[showCall.length - 2], '--');
  assert.equal(showCall[showCall.length - 1], '.');
});

test('getCommit strips the repository prefix from changed file paths', async () => {
  const raw = [
    '\u001eaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\u0000aaaaaaa\u0000Alice\u00002026-12-01T10:00:00+08:00\u0000feat: add\u0000\u001e',
    '',
    'diff --git a/plugins/p/app.js b/plugins/p/app.js',
    '--- a/plugins/p/app.js',
    '+++ b/plugins/p/app.js',
    '@@ -1 +1 @@',
    '-a',
    '+b',
    'diff --git a/elsewhere/x.js b/elsewhere/x.js',
    '--- a/elsewhere/x.js',
    '+++ b/elsewhere/x.js',
    '@@ -1 +1 @@',
    '-c',
    '+d',
    '',
  ].join('\n');
  const { history } = makeHistory({
    checkGitRepo: async () => ({ ok: true, prefix: 'plugins/p' }),
    runGit: async (root, args) => {
      if (args[0] === 'cat-file') return { ok: true, stdout: 'commit\n' };
      return { ok: true, stdout: raw };
    },
  });
  const result = await history.getCommit('/root', 'aaaaaaa');
  assert.equal(result.body.files.length, 1);
  assert.equal(result.body.files[0].path, 'app.js');
  assert.equal(result.body.files[0].oldPath, 'app.js');
});

test('getCommit reports missing commits without failing', async () => {
  const { history } = makeHistory({
    runGit: async (root, args) => {
      if (args[0] === 'cat-file') return { ok: false, reason: 'git_failed' };
      return { ok: true, stdout: '' };
    },
  });
  const result = await history.getCommit('/root', 'bbbbbbb');
  assert.equal(result.status, 200);
  assert.equal(result.body.error, 'commit_not_found');
});

test('getBlame clamps the requested line range and rejects traversal', async () => {
  const { history, calls } = makeHistory();
  const escaped = await history.getBlame('/root', '../secret', {});
  assert.equal(escaped.status, 403);

  const result = await history.getBlame('/root', 'src/app.js', { start: 1, end: 100000 });
  assert.equal(result.status, 200);
  assert.equal(result.body.available, true);
  assert.equal(result.body.truncated, true);
  const blameCall = calls[0];
  assert.equal(blameCall[0], 'blame');
  assert.equal(blameCall[blameCall.indexOf('-L') + 1], '1,400');
  assert.equal(blameCall[blameCall.length - 2], '--');
  assert.equal(blameCall[blameCall.length - 1], 'src/app.js');
});

test('getBlame degrades in a non-git directory', async () => {
  const { history } = makeHistory({ checkGitRepo: async () => ({ ok: false, reason: 'not_a_repo' }) });
  const result = await history.getBlame('/root', 'src/app.js', {});
  assert.equal(result.status, 200);
  assert.equal(result.body.available, false);
  assert.equal(result.body.reason, 'not_a_repo');
});
