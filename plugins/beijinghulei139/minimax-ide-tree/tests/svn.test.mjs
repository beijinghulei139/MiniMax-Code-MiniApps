import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';

import { start } from '../miniapp/node/server.mjs';
import {
  parseInfoXml,
  parseStatusXml,
  parseLogXml,
  parseSvnDiff,
  parseBlameXml,
  decodeXml,
} from '../miniapp/node/svn.mjs';

const execFileAsync = promisify(execFile);
const packageRoot = fileURLToPath(new URL('..', import.meta.url));

test('decodeXml decodes named and numeric entities', () => {
  assert.equal(decodeXml('&lt;a&gt; &amp; &quot;b&quot; &apos;c&apos; &#20013;&#x6587;'), '<a> & "b" \'c\' 中文');
});

test('parseInfoXml extracts url, repository root and relative prefix', () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<info>
<entry
   path="."
   kind="dir"
   revision="7">
<url>file:///repo/trunk/sub</url>
<relative-url>^/trunk/sub</relative-url>
<repository>
<root>file:///repo</root>
<uuid>abc</uuid>
</repository>
<wc-info>
<wcroot-abspath>/work/wc</wcroot-abspath>
<schedule>normal</schedule>
</wc-info>
</entry>
</info>`;
  const info = parseInfoXml(xml);
  assert.equal(info.url, 'file:///repo/trunk/sub');
  assert.equal(info.repoRoot, 'file:///repo');
  assert.equal(info.revision, '7');
  assert.equal(info.prefix, 'trunk/sub');
  assert.equal(parseInfoXml(''), null);
});

test('parseStatusXml maps svn items to unified statuses', () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<status>
<target path=".">
<entry path="a.txt">
<wc-status item="modified" props="none" revision="2">
<commit revision="2"><author>bob</author><date>2026-12-27T02:34:37.077062Z</date></commit>
</wc-status>
</entry>
<entry path="new dir/new.txt">
<wc-status item="unversioned" props="none" revision="-1"></wc-status>
</entry>
<entry path="gone.txt">
<wc-status item="missing" props="none" revision="2"></wc-status>
</entry>
<entry path="conflict.txt">
<wc-status item="conflicted" props="none" revision="2"></wc-status>
</entry>
<entry path="props.txt">
<wc-status item="normal" props="modified" revision="2"></wc-status>
</entry>
<entry path="ignored.log">
<wc-status item="ignored" props="none" revision="2"></wc-status>
</entry>
</target>
</status>`;
  const entries = parseStatusXml(xml);
  assert.deepEqual(
    entries.map((entry) => [entry.path, entry.status, entry.untracked]),
    [
      ['a.txt', 'modified', false],
      ['new dir/new.txt', 'untracked', true],
      ['gone.txt', 'deleted', false],
      ['conflict.txt', 'conflict', false],
      ['props.txt', 'modified', false],
    ],
  );
  assert.equal(entries[0].staged, false);
  assert.equal(entries[0].unstaged, true);
});

test('parseLogXml parses revisions, message and changed paths', () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<log>
<logentry
   revision="2">
<author>bob</author>
<date>2026-12-27T02:34:37.077062Z</date>
<paths>
<path
   prop-mods="false"
   text-mods="true"
   kind="file"
   action="M">/a.txt</path>
<path
   prop-mods="false"
   text-mods="true"
   kind="dir"
   action="A">/sub</path>
</paths>
<msg>second commit
body line 1 &amp; more</msg>
</logentry>
</log>`;
  const entries = parseLogXml(xml);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].revision, '2');
  assert.equal(entries[0].author, 'bob');
  assert.equal(entries[0].date, '2026-12-27T02:34:37.077Z');
  assert.equal(entries[0].message, 'second commit\nbody line 1 & more');
  assert.equal(entries[0].paths.length, 2);
  assert.equal(entries[0].paths[0].path, '/a.txt');
  assert.equal(entries[0].paths[0].action, 'M');
});

test('parseSvnDiff counts text hunks, binary sections and ignores property-only changes', () => {
  const diff = [
    'Index: a.txt',
    '===================================================================',
    '--- a.txt\t(revision 1)',
    '+++ a.txt\t(revision 2)',
    '@@ -1,3 +1,4 @@',
    ' a',
    '-b',
    '+B',
    ' c',
    '+d',
    'Index: new.txt',
    '===================================================================',
    '--- new.txt\t(nonexistent)',
    '+++ new.txt\t(revision 2)',
    '@@ -0,0 +1 @@',
    '+new',
    'Index: 中文名.txt',
    '===================================================================',
    'Cannot display: file marked as a binary type.',
    'svn:mime-type = application/octet-stream',
    '',
    'Property changes on: 中文名.txt',
    '___________________________________________________________________',
    'Added: svn:mime-type',
    '## -0,0 +1 ##',
    '+application/octet-stream',
    '\\ No newline at end of property',
    'Index: gone.txt',
    '===================================================================',
    '--- gone.txt\t(revision 2)',
    '+++ gone.txt\t(nonexistent)',
    '@@ -1 +0,0 @@',
    '-bye',
    '',
  ].join('\n');
  const stats = parseSvnDiff(diff);
  assert.equal(stats.files.length, 4);
  assert.deepEqual(
    stats.files.map((file) => [file.path, file.status, file.additions, file.deletions, file.binary]),
    [
      ['a.txt', 'modified', 2, 1, false],
      ['new.txt', 'added', 1, 0, false],
      ['中文名.txt', 'modified', 0, 0, true],
      ['gone.txt', 'deleted', 0, 1, false],
    ],
  );
  assert.equal(stats.additions, 3);
  assert.equal(stats.deletions, 2);
  assert.equal(stats.binary, true);
});

test('parseSvnDiff strips the repository prefix from Index paths when requested', () => {
  const diff = [
    'Index: trunk/sub/a.txt',
    '===================================================================',
    '--- trunk/sub/a.txt\t(revision 2)',
    '+++ trunk/sub/a.txt\t(revision 3)',
    '@@ -1 +1 @@',
    '-a',
    '+b',
    'Index: trunk/other.txt',
    '===================================================================',
    '--- trunk/other.txt\t(revision 2)',
    '+++ trunk/other.txt\t(revision 3)',
    '@@ -1 +1 @@',
    '-x',
    '+y',
    '',
  ].join('\n');
  const stats = parseSvnDiff(diff, 'trunk/sub');
  assert.equal(stats.files.length, 1);
  assert.equal(stats.files[0].path, 'a.txt');
  assert.equal(stats.additions, 1);
  assert.equal(stats.deletions, 1);
});

test('parseBlameXml handles committed and locally modified lines', () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<blame>
<target path="a.txt">
<entry line-number="1">
<commit revision="1">
<author>alice</author>
<date>2026-12-27T02:34:36.071254Z</date>
</commit>
</entry>
<entry line-number="2">
</entry>
<entry line-number="3">
<commit revision="2">
<author>bob</author>
<date>2026-12-27T02:34:37.077062Z</date>
</commit>
</entry>
</target>
</blame>`;
  const lines = parseBlameXml(xml);
  assert.deepEqual(lines, [
    { line: 1, revision: '1', author: 'alice', date: '2026-12-27T02:34:36.071Z' },
    { line: 2, revision: '', author: '', date: '' },
    { line: 3, revision: '2', author: 'bob', date: '2026-12-27T02:34:37.077Z' },
  ]);
});

async function hasSvnCli() {
  try {
    await execFileAsync('svn', ['--version', '--quiet']);
    await execFileAsync('svnadmin', ['--version', '--quiet']);
    return true;
  } catch {
    return false;
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

async function mcpCall(base, method, params = {}) {
  const response = await fetch(`${base}/mcp/idetree`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      origin: base,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.jsonrpc, '2.0');
  return body;
}

async function mcpTool(base, name, args = {}) {
  const body = await mcpCall(base, 'tools/call', { name, arguments: args });
  assert.equal(body.error, undefined);
  assert.equal(body.result.isError, undefined);
  return JSON.parse(body.result.content[0].text);
}

async function mcpToolError(base, name, args = {}) {
  const body = await mcpCall(base, 'tools/call', { name, arguments: args });
  assert.equal(body.error, undefined);
  assert.equal(body.result.isError, true);
  return JSON.parse(body.result.content[0].text);
}

test('SVN routes and MCP tools auto-detect a working copy and work read-only', { skip: !(await hasSvnCli()) }, async () => {
  const baseDir = await mkdtemp(join(tmpdir(), 'minimax-ide-tree-svn-test-'));
  const repoDir = join(baseDir, 'repo');
  const workspaceDir = join(baseDir, 'workspace');
  const dataDir = join(baseDir, 'data');
  await mkdir(dataDir, { recursive: true });
  const svn = (args, cwd = baseDir) => execFileAsync('svn', ['--non-interactive', ...args], { cwd });
  await execFileAsync('svnadmin', ['create', repoDir]);
  const repoUrl = `file://${repoDir}`;
  await svn(['mkdir', `${repoUrl}/trunk`, '-m', 'init layout', '--username', 'admin']);
  await svn(['checkout', '-q', `${repoUrl}/trunk`, workspaceDir]);

  const commit = (message, user) => svn(['commit', '-m', message, '--username', user], workspaceDir);
  await mkdir(join(workspaceDir, 'sub'), { recursive: true });
  await writeFile(join(workspaceDir, 'a.txt'), 'a\nb\nc\n', 'utf8');
  await writeFile(join(workspaceDir, 'sub', 'b.txt'), 'hello\n', 'utf8');
  await svn(['add', 'a.txt', 'sub'], workspaceDir);
  await commit('initial commit', 'alice');

  await writeFile(join(workspaceDir, 'a.txt'), 'a\nB\nc\nd\n', 'utf8');
  await writeFile(join(workspaceDir, 'new.txt'), 'new\n', 'utf8');
  await writeFile(join(workspaceDir, '中文名.txt'), '中文\n', 'utf8');
  await svn(['add', 'new.txt', '中文名.txt'], workspaceDir);
  await commit('second commit\nbody line 1\nbody line 2', 'bob');

  await writeFile(join(workspaceDir, 'a.txt'), 'a\nB2\nc\nd\n', 'utf8');
  await writeFile(join(workspaceDir, 'local.txt'), 'local line\n', 'utf8');
  await writeFile(join(workspaceDir, 'sub', 'b.txt'), 'hello\nsvn\n', 'utf8');

  const port = await freePort();
  const controller = new AbortController();
  const context = {
    pluginId: 'minimax-ide-tree',
    pluginRoot: packageRoot,
    dataDir,
    listen: { host: '127.0.0.1', port },
    signal: controller.signal,
    session: {
      async get(sessionId) {
        if (sessionId === 'session-1') return { sessionId, workspaceDir, isDefaultWorkspace: false };
        if (sessionId === 'session-sub') {
          return { sessionId, workspaceDir: join(workspaceDir, 'sub'), isDefaultWorkspace: false };
        }
        const error = new Error('session_not_found');
        error.code = 'SESSION_NOT_FOUND';
        throw error;
      },
    },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  };
  const lifecycle = await start(context);
  const base = `http://127.0.0.1:${port}`;

  try {
    await fetch(`${base}/api/root`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ path: workspaceDir, sessionId: 'session-1' }),
    });

    const status = await (await fetch(`${base}/api/git/status`)).json();
    assert.equal(status.available, true);
    assert.equal(status.vcs, 'svn');
    assert.equal(status.branch.startsWith('r'), true);
    const statusPaths = status.files.map((file) => [file.path, file.status, file.untracked]);
    assert.deepEqual(statusPaths, [
      ['a.txt', 'modified', false],
      ['local.txt', 'untracked', true],
      ['sub/b.txt', 'modified', false],
    ]);

    const diff = await (await fetch(`${base}/api/git/diff?path=a.txt`)).json();
    assert.equal(diff.available, true);
    assert.equal(diff.vcs, 'svn');
    assert.equal(diff.staged, false);
    assert.equal(diff.additions, 1);
    assert.equal(diff.deletions, 1);
    assert.equal(diff.diff.includes('-B'), true);
    assert.equal(diff.diff.includes('+B2'), true);

    const untrackedDiff = await (await fetch(`${base}/api/git/diff?path=local.txt&untracked=1`)).json();
    assert.equal(untrackedDiff.vcs, 'svn');
    assert.equal(untrackedDiff.untracked, true);
    assert.equal(untrackedDiff.diff.includes('+local line'), true);

    const log = await (await fetch(`${base}/api/git/log?limit=10`)).json();
    assert.equal(log.available, true);
    assert.equal(log.vcs, 'svn');
    /* 仓库布局提交（创建 trunk）也在项目根 URL 的历史内 */
    assert.equal(log.entries.length, 3);
    assert.equal(log.entries[0].subject, 'second commit');
    assert.equal(log.entries[0].author, 'bob');
    assert.match(log.entries[0].shortHash, /^r\d+$/);
    assert.equal(log.entries[1].subject, 'initial commit');
    assert.equal(log.entries[2].subject, 'init layout');
    assert.equal(log.hasMore, false);

    const firstPage = await (await fetch(`${base}/api/git/log?limit=1`)).json();
    assert.equal(firstPage.entries.length, 1);
    assert.equal(firstPage.hasMore, true);
    const secondPage = await (await fetch(`${base}/api/git/log?limit=1&skip=1`)).json();
    assert.equal(secondPage.entries[0].subject, 'initial commit');
    assert.equal(secondPage.hasMore, true);
    const thirdPage = await (await fetch(`${base}/api/git/log?limit=1&skip=2`)).json();
    assert.equal(thirdPage.entries[0].subject, 'init layout');
    assert.equal(thirdPage.hasMore, false);

    const fileLog = await (await fetch(`${base}/api/git/log?path=a.txt&limit=10`)).json();
    assert.equal(fileLog.entries.length, 2);

    const latestRev = log.entries[0].hash;
    const commitDetail = await (await fetch(`${base}/api/git/commit?hash=${latestRev}`)).json();
    assert.equal(commitDetail.available, true);
    assert.equal(commitDetail.vcs, 'svn');
    assert.equal(commitDetail.subject, 'second commit');
    assert.equal(commitDetail.body, 'body line 1\nbody line 2');
    assert.equal(commitDetail.author, 'bob');
    const commitFiles = commitDetail.files.map((file) => [file.path, file.status, file.binary]);
    assert.deepEqual(commitFiles, [
      ['a.txt', 'modified', false],
      ['new.txt', 'added', false],
      ['中文名.txt', 'added', true],
    ]);
    assert.equal(commitDetail.additions, 3);
    assert.equal(commitDetail.deletions, 1);
    assert.equal(commitDetail.diff.includes('+B'), true);

    const badHash = await fetch(`${base}/api/git/commit?hash=abc`);
    assert.equal(badHash.status, 400);
    assert.equal((await badHash.json()).error, 'invalid_hash');

    const blame = await (await fetch(`${base}/api/git/blame?path=a.txt&start=1&end=4`)).json();
    assert.equal(blame.available, true);
    assert.equal(blame.lines.length, 4);
    assert.equal(blame.lines[0].author, 'alice');
    assert.equal(blame.lines[0].shortHash, 'r2');
    assert.equal(blame.lines[1].shortHash, '未提交');
    assert.equal(blame.lines[1].text, 'B2');
    assert.equal(blame.lines[3].author, 'bob');
    assert.equal(blame.lines[3].text, 'd');

    const escaped = await fetch(`${base}/api/git/log?path=${encodeURIComponent('../etc/passwd')}`);
    assert.equal(escaped.status, 403);

    const mcpStatus = await mcpTool(base, 'idetree.svn_status');
    assert.equal(mcpStatus.vcs, 'svn');
    assert.equal(mcpStatus.files.length, 3);
    const mcpDiff = await mcpTool(base, 'idetree.svn_diff', { path: 'a.txt' });
    assert.equal(mcpDiff.vcs, 'svn');
    const mcpLog = await mcpTool(base, 'idetree.svn_log', { limit: 5 });
    assert.equal(mcpLog.entries.length, 3);
    const mcpBlame = await mcpTool(base, 'idetree.svn_blame', { path: 'a.txt', start: 1, end: 2 });
    assert.equal(mcpBlame.lines.length, 2);
    const mcpError = await mcpToolError(base, 'idetree.svn_blame', { path: '../etc/passwd' });
    assert.equal(mcpError.error.code, 'outside_root');

    /* 项目根为工作副本子目录时，仓库级历史与提交详情限定在该子目录内 */
    await fetch(`${base}/api/root`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ path: join(workspaceDir, 'sub'), sessionId: 'session-sub' }),
    });
    const subLog = await (await fetch(`${base}/api/git/log?limit=10`)).json();
    assert.equal(subLog.vcs, 'svn');
    assert.equal(subLog.entries.length, 1);
    assert.equal(subLog.entries[0].subject, 'initial commit');
    const subStatus = await (await fetch(`${base}/api/git/status`)).json();
    assert.deepEqual(subStatus.files.map((file) => file.path), ['b.txt']);
    const subDiff = await (await fetch(`${base}/api/git/diff?path=b.txt`)).json();
    assert.equal(subDiff.additions, 1);
    const subCommit = await (await fetch(`${base}/api/git/commit?hash=${subLog.entries[0].hash}`)).json();
    assert.equal(subCommit.available, true);
    assert.deepEqual(subCommit.files.map((file) => file.path), ['b.txt']);
    const outsideCommit = await (await fetch(`${base}/api/git/commit?hash=${latestRev}`)).json();
    assert.equal(outsideCommit.error, 'commit_not_found');
    const subBlame = await (await fetch(`${base}/api/git/blame?path=b.txt`)).json();
    assert.equal(subBlame.lines.length, 2);
    assert.equal(subBlame.lines[1].shortHash, '未提交');
  } finally {
    await lifecycle.dispose();
    controller.abort();
    await rm(baseDir, { recursive: true, force: true });
  }
});

test('non-versioned directories report not_a_repo and SVN tools stay unavailable', { skip: !(await hasSvnCli()) }, async () => {
  const baseDir = await mkdtemp(join(tmpdir(), 'minimax-ide-tree-svn-norepo-test-'));
  const workspaceDir = join(baseDir, 'workspace');
  const dataDir = join(baseDir, 'data');
  await mkdir(workspaceDir, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  await writeFile(join(workspaceDir, 'a.txt'), 'a\n', 'utf8');

  const port = await freePort();
  const controller = new AbortController();
  const context = {
    pluginId: 'minimax-ide-tree',
    pluginRoot: packageRoot,
    dataDir,
    listen: { host: '127.0.0.1', port },
    signal: controller.signal,
    session: {
      async get(sessionId) {
        return { sessionId, workspaceDir, isDefaultWorkspace: false };
      },
    },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  };
  const lifecycle = await start(context);
  const base = `http://127.0.0.1:${port}`;
  try {
    await fetch(`${base}/api/root`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ path: workspaceDir, sessionId: 'session-1' }),
    });
    const status = await (await fetch(`${base}/api/git/status`)).json();
    assert.equal(status.available, false);
    assert.equal(status.reason, 'not_a_repo');
    const log = await (await fetch(`${base}/api/git/log`)).json();
    assert.equal(log.available, false);
    assert.equal(log.reason, 'not_a_repo');
    const mcpStatus = await mcpTool(base, 'idetree.svn_status');
    assert.equal(mcpStatus.available, false);
    assert.equal(mcpStatus.reason, 'not_a_repo');
    // 开启获取最新代码开关后，非版本控制目录仍返回 not_a_repo
    const enableSync = await fetch(`${base}/api/preferences`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ allowVcsSync: true }),
    });
    assert.equal(enableSync.status, 200);
    const syncRes = await fetch(`${base}/api/git/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
    });
    const syncBody = await syncRes.json();
    assert.equal(syncRes.status, 200);
    assert.equal(syncBody.ok, false);
    assert.equal(syncBody.available, false);
    assert.equal(syncBody.reason, 'not_a_repo');
  } finally {
    await lifecycle.dispose();
    controller.abort();
    await rm(baseDir, { recursive: true, force: true });
  }
});

/* 修改备注：2026-12-27，Mavis，
   测试 SVN「获取最新代码」：默认受 allowVcsSync 开关保护；svn update 使用 --accept theirs-full，
   冲突自动采用服务器版本且不留下冲突标记 */
test('SVN sync runs update with theirs-full conflicts behind the allowVcsSync switch', { skip: !(await hasSvnCli()) }, async () => {
  const baseDir = await mkdtemp(join(tmpdir(), 'minimax-ide-tree-svn-sync-test-'));
  const repoDir = join(baseDir, 'repo');
  const workspaceDir = join(baseDir, 'workspace');
  const otherDir = join(baseDir, 'other');
  const dataDir = join(baseDir, 'data');
  await mkdir(dataDir, { recursive: true });
  const svn = (args, cwd = baseDir) => execFileAsync('svn', ['--non-interactive', ...args], { cwd });
  await execFileAsync('svnadmin', ['create', repoDir]);
  const repoUrl = `file://${repoDir}`;
  await svn(['mkdir', `${repoUrl}/trunk`, '-m', 'init layout', '--username', 'admin']);
  await svn(['checkout', '-q', `${repoUrl}/trunk`, workspaceDir]);
  await svn(['checkout', '-q', `${repoUrl}/trunk`, otherDir]);
  await writeFile(join(workspaceDir, 'a.txt'), 'base-a\n', 'utf8');
  await writeFile(join(workspaceDir, 'b.txt'), 'base-b\n', 'utf8');
  await svn(['add', 'a.txt', 'b.txt'], workspaceDir);
  await svn(['commit', '-m', 'base files', '--username', 'alice'], workspaceDir);
  await svn(['update', '-q'], otherDir);

  // 测试工作副本中的本地未提交修改（与服务器改动同一批文件）
  await writeFile(join(workspaceDir, 'a.txt'), 'local-a\n', 'utf8');
  await writeFile(join(workspaceDir, 'b.txt'), 'local-b\n', 'utf8');

  // 另一个工作副本提交服务器版本与新增文件
  await writeFile(join(otherDir, 'a.txt'), 'server-a\n', 'utf8');
  await writeFile(join(otherDir, 'b.txt'), 'server-b\n', 'utf8');
  await writeFile(join(otherDir, 'c.txt'), 'server-c\n', 'utf8');
  await svn(['add', 'c.txt'], otherDir);
  await svn(['commit', '-m', 'server changes', '--username', 'bob'], otherDir);

  const port = await freePort();
  const controller = new AbortController();
  const context = {
    pluginId: 'minimax-ide-tree',
    pluginRoot: packageRoot,
    dataDir,
    listen: { host: '127.0.0.1', port },
    signal: controller.signal,
    session: {
      async get(sessionId) {
        if (sessionId === 'session-1') return { sessionId, workspaceDir, isDefaultWorkspace: false };
        const error = new Error('session_not_found');
        error.code = 'SESSION_NOT_FOUND';
        throw error;
      },
    },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  };
  const lifecycle = await start(context);
  const base = `http://127.0.0.1:${port}`;
  const jsonHeaders = { 'content-type': 'application/json', origin: base };
  const postJson = (path, body) =>
    fetch(`${base}${path}`, { method: 'POST', headers: jsonHeaders, body: JSON.stringify(body) });

  try {
    const open = await postJson('/api/root', { path: workspaceDir, sessionId: 'session-1' });
    assert.equal(open.status, 200);

    // 默认关闭：返回 403 且本地修改保持不变
    const disabled = await postJson('/api/git/sync', {});
    assert.equal(disabled.status, 403);
    assert.equal((await disabled.json()).error, 'vcs_sync_disabled');
    assert.equal(await readFile(join(workspaceDir, 'a.txt'), 'utf8'), 'local-a\n');

    const enabled = await postJson('/api/preferences', { allowVcsSync: true });
    assert.equal(enabled.status, 200);
    assert.equal((await enabled.json()).allowVcsSync, true);

    // 冲突文件以服务器版本为准，新增文件拉取到本地
    const updated = await (await postJson('/api/git/sync', {})).json();
    assert.equal(updated.vcs, 'svn');
    assert.equal(updated.ok, true);
    assert.equal(updated.upToDate, false);
    assert.equal(updated.revision, 3);
    const changedByPath = new Map(updated.changed.map((item) => [item.path, item.action]));
    assert.equal(changedByPath.get('a.txt') !== undefined, true);
    assert.equal(changedByPath.get('b.txt') !== undefined, true);
    assert.equal(changedByPath.get('c.txt'), 'A');
    assert.equal(await readFile(join(workspaceDir, 'a.txt'), 'utf8'), 'server-a\n');
    assert.equal(await readFile(join(workspaceDir, 'b.txt'), 'utf8'), 'server-b\n');
    assert.equal(await readFile(join(workspaceDir, 'c.txt'), 'utf8'), 'server-c\n');
    // 自动解决冲突后工作副本应保持干净、无冲突残留文件
    const status = await (await fetch(`${base}/api/git/status`)).json();
    assert.equal(status.vcs, 'svn');
    assert.deepEqual(status.files, []);
    const entries = await readdir(workspaceDir);
    assert.equal(entries.some((name) => /\.(mine|r\d+)$/.test(name)), false);

    // 再次获取：已是最新
    const latest = await (await postJson('/api/git/sync', {})).json();
    assert.equal(latest.ok, true);
    assert.equal(latest.upToDate, true);
    assert.equal(latest.revision, 3);
    assert.deepEqual(latest.changed, []);
  } finally {
    await lifecycle.dispose();
    controller.abort();
    await rm(baseDir, { recursive: true, force: true });
  }
});
