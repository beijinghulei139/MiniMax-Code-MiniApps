// 只读 Git 提交历史、提交详情与行级 Blame：解析 git 输出并复用服务端既有的只读执行与路径校验。

/** 提交历史：默认与最大返回条数。 */
const DEFAULT_LOG_LIMIT = 50;
const MAX_LOG_LIMIT = 200;
/** Blame：单次最多返回的行数。 */
const MAX_BLAME_LINES = 400;
/** 提交详情：diff 最多返回的行数。 */
const MAX_COMMIT_DIFF_LINES = 2000;
/** 提交详情：最多列出的改动文件数。 */
const MAX_COMMIT_FILES = 500;

/** 日志记录分隔符（\x1e）与字段分隔符（\x00）。 */
const RECORD_SEPARATOR = '\u001e';
const FIELD_SEPARATOR = '\u0000';

/** git log 输出格式：每行一条记录，字段以 \x00 分隔。 */
export const LOG_FORMAT = '%x1e%H%x00%h%x00%an%x00%aI%x00%s';

/** git show 输出格式：提交头信息 + 原始 diff。 */
export const COMMIT_FORMAT = '%x1e%H%x00%h%x00%an%x00%aI%x00%s%x00%b%x1e';

/**
 * 解析 `git log --pretty=format:%x1e%H%x00%h%x00%an%x00%aI%x00%s` 的输出。
 * @param {string} text git 输出
 * @returns {{ hash: string, shortHash: string, author: string, date: string, subject: string }[]} 提交列表
 */
export function parseLogOutput(text) {
  const entries = [];
  for (const rawRecord of String(text || '').split(RECORD_SEPARATOR)) {
    const record = rawRecord.replace(/^\r?\n+/, '');
    if (!record.trim()) continue;
    const [hash, shortHash, author, date, subject] = record.split(FIELD_SEPARATOR);
    if (!hash || !shortHash) continue;
    entries.push({
      hash: hash.trim(),
      shortHash: shortHash.trim(),
      author: (author || '').trim(),
      date: (date || '').trim(),
      subject: (subject || '').trim(),
    });
  }
  return entries;
}

/**
 * 解析 `git show --unified=3 --format=<COMMIT_FORMAT>` 的输出。
 * @param {string} text git 输出
 * @returns {{ hash: string, shortHash: string, author: string, date: string, subject: string, body: string, diff: string } | null} 提交信息与 diff
 */
export function parseCommitOutput(text) {
  const raw = String(text || '');
  const first = raw.indexOf(RECORD_SEPARATOR);
  if (first < 0) return null;
  const second = raw.indexOf(RECORD_SEPARATOR, first + 1);
  const header = second < 0 ? raw.slice(first + 1) : raw.slice(first + 1, second);
  const diff = second < 0 ? '' : raw.slice(second + 1).replace(/^\r?\n+/, '');
  const [hash, shortHash, author, date, subject, ...bodyParts] = header.split(FIELD_SEPARATOR);
  if (!hash || !shortHash) return null;
  return {
    hash: hash.trim(),
    shortHash: shortHash.trim(),
    author: (author || '').trim(),
    date: (date || '').trim(),
    subject: (subject || '').trim(),
    body: bodyParts.join(FIELD_SEPARATOR).trim(),
    diff,
  };
}

/**
 * 从单条提交的 unified diff 中统计改动文件列表与增删行数。
 * @param {string} text unified diff 文本
 * @returns {{ files: { path: string, oldPath: string | null, status: string, additions: number, deletions: number, binary: boolean }[], additions: number, deletions: number }} 统计结果
 */
export function parseCommitDiff(text) {
  const files = [];
  let current = null;
  let additions = 0;
  let deletions = 0;
  const finish = () => {
    if (current) files.push(current);
    current = null;
  };
  for (const line of String(text || '').split('\n')) {
    if (line.startsWith('diff --git ')) {
      finish();
      current = { path: '', oldPath: null, status: 'modified', additions: 0, deletions: 0, binary: false };
      const match = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
      if (match) {
        current.oldPath = match[1];
        current.path = match[2];
      }
      continue;
    }
    if (!current) continue;
    if (line.startsWith('new file mode ')) {
      current.status = 'added';
      continue;
    }
    if (line.startsWith('deleted file mode ')) {
      current.status = 'deleted';
      continue;
    }
    if (line.startsWith('rename from ')) {
      current.oldPath = line.slice('rename from '.length);
      current.status = 'renamed';
      continue;
    }
    if (line.startsWith('rename to ')) {
      current.path = line.slice('rename to '.length);
      current.status = 'renamed';
      continue;
    }
    if (line.startsWith('copy from ')) {
      current.oldPath = line.slice('copy from '.length);
      current.status = 'copied';
      continue;
    }
    if (line.startsWith('copy to ')) {
      current.path = line.slice('copy to '.length);
      current.status = 'copied';
      continue;
    }
    if (line.startsWith('--- ')) {
      const target = line.slice(4);
      if (target !== '/dev/null' && !current.path) current.path = target.replace(/^a\//, '');
      continue;
    }
    if (line.startsWith('+++ ')) {
      const target = line.slice(4);
      if (target !== '/dev/null') current.path = target.replace(/^b\//, '');
      continue;
    }
    if (line === 'GIT binary patch' || /^Binary files .* differ$/.test(line)) {
      current.binary = true;
      continue;
    }
    if (line.startsWith('+') && !line.startsWith('+++')) {
      current.additions += 1;
      additions += 1;
      continue;
    }
    if (line.startsWith('-') && !line.startsWith('---')) {
      current.deletions += 1;
      deletions += 1;
      continue;
    }
  }
  finish();
  return { files, additions, deletions };
}

/**
 * 解析 `git blame --root --line-porcelain` 的输出。
 * @param {string} text git 输出
 * @returns {{ line: number, hash: string, shortHash: string, author: string, date: string, text: string }[]} 行列表
 */
export function parseBlamePorcelain(text) {
  const lines = [];
  let current = null;

  for (const raw of String(text || '').split('\n')) {
    if (raw.startsWith('\t')) {
      if (current) {
        lines.push({
          line: current.line,
          hash: current.hash,
          shortHash: current.hash.slice(0, 7),
          author: current.author,
          date: current.date,
          text: raw.slice(1),
        });
        current = null;
      }
      continue;
    }
    const header = /^([0-9a-f]{40}) (\d+) (\d+)(?: (\d+))?$/.exec(raw);
    if (header) {
      current = { hash: header[1], line: Number(header[3]), author: '', date: '' };
      continue;
    }
    if (!current) continue;
    if (raw.startsWith('author ')) current.author = raw.slice(7).trim();
    else if (raw.startsWith('author-time ')) {
      const seconds = Number(raw.slice(12).trim());
      current.date = Number.isFinite(seconds) ? new Date(seconds * 1000).toISOString() : '';
    }
  }
  return lines;
}

/**
 * 把请求的条数限制在 [1, max] 范围内。
 * @param {unknown} raw 请求值
 * @param {number} fallback 默认值
 * @param {number} max 上限
 * @returns {number} 实际条数
 */
function clampLimit(raw, fallback, max) {
  const value = Number.isInteger(raw) ? raw : fallback;
  return Math.min(Math.max(value, 1), max);
}

/**
 * 创建只读 Git 历史查询。
 * @param {{ runGit: Function, checkGitRepo: Function, normalizeRel: Function }} deps 依赖
 * @returns {{ getLog: Function, getCommit: Function, getBlame: Function }} 查询对象
 */
export function createGitHistory(deps) {
  const { runGit, checkGitRepo, normalizeRel, stripRepoPrefix } = deps;

  /**
   * 校验并规范化相对路径。
   * @param {unknown} rawPath 原始路径
   * @returns {string | null} 规范化路径
   */
  function safePath(rawPath) {
    const parts = normalizeRel(typeof rawPath === 'string' ? rawPath : '');
    if (parts === null || parts.length === 0) return null;
    if (parts.some((part) => part.startsWith(':'))) return null;
    return parts.join('/');
  }

  /**
   * 读取仓库或单个文件的提交历史（只读）。
   * @param {string} root 项目根目录
   * @param {{ path?: string, limit?: number, skip?: number }} [options] 选项
   * @returns {Promise<{ status: number, body: object }>} 响应
   */
  async function getLog(root, options) {
    const opts = options || {};
    const repo = await checkGitRepo(root);
    if (!repo.ok) return { status: 200, body: { available: false, reason: repo.reason } };

    const limit = clampLimit(opts.limit, DEFAULT_LOG_LIMIT, MAX_LOG_LIMIT);
    const skip = Number.isInteger(opts.skip) && opts.skip > 0 ? opts.skip : 0;
    const args = ['log', `--max-count=${limit}`, `--skip=${skip}`, '--date=iso-strict', `--pretty=format:${LOG_FORMAT}`];
    let relPath = null;
    if (typeof opts.path === 'string' && opts.path.trim() !== '') {
      relPath = safePath(opts.path);
      if (relPath === null) return { status: 403, body: { error: 'outside_root' } };
      /* 部分克隆（partial clone，如 blob:none）仓库里 --follow 会触发按需拉取远端 blob 导致超时，
         此时退回普通文件历史查询（不跨重命名跟踪）。以 remote.*.promisor 配置识别部分克隆。 */
      const partial = await runGit(root, ['config', '--get-regexp', '^remote\\..*\\.promisor$']);
      const isPartial = partial.ok && partial.stdout.trim() !== '';
      if (!isPartial) args.push('--follow');
      args.push('--', relPath);
    } else if (repo.prefix) {
      /* git -C 已切换到项目根目录，pathspec 相对根目录用 '.'，限定在仓库子目录内 */
      args.push('--', '.');
    }
    const result = await runGit(root, args);
    if (!result.ok) return { status: 200, body: { available: false, reason: result.reason } };

    const entries = parseLogOutput(result.stdout);
    return {
      status: 200,
      body: {
        available: true,
        path: relPath,
        entries,
        hasMore: entries.length >= limit,
        limit,
        skip,
      },
    };
  }

  /**
   * 读取单条提交的详情与完整 diff（只读）。
   * @param {string} root 项目根目录
   * @param {string} rawHash 提交 hash（7–40 位十六进制）
   * @returns {Promise<{ status: number, body: object }>} 响应
   */
  async function getCommit(root, rawHash) {
    const hash = typeof rawHash === 'string' ? rawHash.trim() : '';
    if (!/^[0-9a-fA-F]{7,40}$/.test(hash)) return { status: 400, body: { error: 'invalid_hash' } };

    const repo = await checkGitRepo(root);
    if (!repo.ok) return { status: 200, body: { available: false, reason: repo.reason } };

    const typeResult = await runGit(root, ['cat-file', '-t', hash]);
    if (!typeResult.ok) {
      if (typeResult.reason === 'not_a_repo' || typeResult.reason === 'git_unavailable') {
        return { status: 200, body: { available: false, reason: typeResult.reason } };
      }
      return { status: 200, body: { available: true, error: 'commit_not_found' } };
    }
    if (typeResult.stdout.trim() !== 'commit') {
      return { status: 200, body: { available: true, error: 'commit_not_found' } };
    }

    const result = await runGit(root, [
      'show',
      '--no-color',
      '--no-ext-diff',
      '--unified=3',
      `--format=${COMMIT_FORMAT}`,
      hash,
      '--',
      '.',
    ]);
    if (!result.ok) {
      if (result.reason === 'not_a_repo' || result.reason === 'git_unavailable') {
        return { status: 200, body: { available: false, reason: result.reason } };
      }
      return { status: 200, body: { available: true, error: 'git_failed' } };
    }

    const parsed = parseCommitOutput(result.stdout);
    if (!parsed) return { status: 200, body: { available: true, error: 'git_failed' } };

    const stats = parseCommitDiff(parsed.diff);
    let diff = parsed.diff;
    let truncated = false;
    const diffLines = diff.split('\n');
    if (diffLines.length > MAX_COMMIT_DIFF_LINES) {
      diff = diffLines.slice(0, MAX_COMMIT_DIFF_LINES).join('\n');
      truncated = true;
    }
    /* 提交详情里的文件路径来自 git 输出（相对仓库顶层），转换为相对项目根目录的路径 */
    let files = stats.files
      .map((file) => {
        const relPath = stripRepoPrefix(repo.prefix, file.path);
        if (relPath === null) return null;
        const oldRel = file.oldPath ? stripRepoPrefix(repo.prefix, file.oldPath) : null;
        return {
          ...file,
          path: relPath,
          oldPath: oldRel === null ? file.oldPath : oldRel,
        };
      })
      .filter(Boolean);
    if (files.length > MAX_COMMIT_FILES) {
      files = files.slice(0, MAX_COMMIT_FILES);
      truncated = true;
    }

    return {
      status: 200,
      body: {
        available: true,
        hash: parsed.hash,
        shortHash: parsed.shortHash,
        author: parsed.author,
        date: parsed.date,
        subject: parsed.subject,
        body: parsed.body,
        files,
        additions: stats.additions,
        deletions: stats.deletions,
        binary: stats.files.some((file) => file.binary),
        diff,
        truncated,
      },
    };
  }

  /**
   * 读取单个文件的行级 Blame（只读）。
   * @param {string} root 项目根目录
   * @param {string} rawPath 相对路径
   * @param {{ start?: number, end?: number }} [options] 行范围（1-based 闭区间）
   * @returns {Promise<{ status: number, body: object }>} 响应
   */
  async function getBlame(root, rawPath, options) {
    const relPath = safePath(rawPath);
    if (relPath === null) return { status: 403, body: { error: 'outside_root' } };

    const repo = await checkGitRepo(root);
    if (!repo.ok) return { status: 200, body: { available: false, reason: repo.reason } };

    const opts = options || {};
    const start = Number.isInteger(opts.start) && opts.start > 0 ? opts.start : 1;
    const requestedEnd = Number.isInteger(opts.end) && opts.end >= start ? opts.end : start + MAX_BLAME_LINES - 1;
    const end = Math.min(requestedEnd, start + MAX_BLAME_LINES - 1);
    const truncated = end < requestedEnd;

    const result = await runGit(root, ['blame', '--root', '--line-porcelain', '-L', `${start},${end}`, '--', relPath]);
    if (!result.ok) {
      if (result.reason === 'not_a_repo' || result.reason === 'git_unavailable') {
        return { status: 200, body: { available: false, reason: result.reason } };
      }
      const error = result.reason === 'too_large' ? 'too_large' : 'git_failed';
      return { status: 200, body: { available: true, path: relPath, start, end, lines: [], truncated, error } };
    }

    return {
      status: 200,
      body: {
        available: true,
        path: relPath,
        start,
        end,
        lines: parseBlamePorcelain(result.stdout),
        truncated,
      },
    };
  }

  return { getLog, getCommit, getBlame };
}
