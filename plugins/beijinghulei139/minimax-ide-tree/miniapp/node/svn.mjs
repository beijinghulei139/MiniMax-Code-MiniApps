// 只读 SVN 支持：解析 svn --xml 输出与 unified diff，提供与 Git 对齐的状态、差异、历史、提交详情与行级 Blame。

/** 历史：默认与最大返回条数。 */
const DEFAULT_LOG_LIMIT = 50;
const MAX_LOG_LIMIT = 200;
/** 分页时单次最多向 svn log 请求的条数（含 skip）。 */
const MAX_LOG_FETCH = 1000;
/** Blame：单次最多返回的行数。 */
const MAX_BLAME_LINES = 400;
/** 提交详情：diff 最多返回的行数。 */
const MAX_COMMIT_DIFF_LINES = 2000;
/** 提交详情：最多列出的改动文件数。 */
const MAX_COMMIT_FILES = 500;
/** 状态：最多列出的文件数。 */
const MAX_STATUS_FILES = 1000;

/**
 * 解码 XML 文本中的实体（命名实体与数字实体）。
 * @param {unknown} raw 原始文本
 * @returns {string} 解码后的文本
 */
export function decodeXml(raw) {
  return String(raw ?? '')
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number.parseInt(dec, 10)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/**
 * 把 `svn log` 的日期（可能带 6 位微秒）规范为毫秒精度的 ISO 字符串。
 * @param {unknown} raw 日期文本
 * @returns {string} ISO 日期
 */
function normalizeSvnDate(raw) {
  const value = String(raw ?? '').trim();
  if (!value) return '';
  const fixed = value.replace(/(\.\d{3})\d+Z$/, '$1Z');
  return fixed;
}

/**
 * @param {string} tag 标签文本
 * @returns {Record<string, string>} 属性表
 */
function parseAttrs(tag) {
  const attrs = {};
  const re = /([A-Za-z_:][\w:.-]*)\s*=\s*"([^"]*)"/g;
  let match;
  while ((match = re.exec(tag)) !== null) {
    attrs[match[1]] = decodeXml(match[2]);
  }
  return attrs;
}

/**
 * 解析 `svn info --xml .` 的关键信息。
 * @param {string} text svn 输出
 * @returns {{ url: string, relativeUrl: string, repoRoot: string, wcRoot: string, revision: string, prefix: string } | null} 信息
 */
export function parseInfoXml(text) {
  const raw = String(text || '');
  const entry = /<entry\b([^>]*)>([\s\S]*?)<\/entry>/.exec(raw);
  if (!entry) return null;
  const attrs = parseAttrs(entry[1]);
  const body = entry[2];
  const pick = (tag) => {
    const match = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`).exec(body);
    return match ? decodeXml(match[1]).trim() : '';
  };
  const url = pick('url');
  const relativeUrl = pick('relative-url');
  const repoMatch = /<repository>([\s\S]*?)<\/repository>/.exec(body);
  const repoRoot = repoMatch ? (/<root>([\s\S]*?)<\/root>/.exec(repoMatch[1]) || [])[1] || '' : '';
  const wcMatch = /<wc-info>([\s\S]*?)<\/wc-info>/.exec(body);
  const wcRoot = wcMatch ? (/<wcroot-abspath>([\s\S]*?)<\/wcroot-abspath>/.exec(wcMatch[1]) || [])[1] || '' : '';
  let prefix = '';
  if (relativeUrl) {
    let value = relativeUrl.startsWith('^/') ? relativeUrl.slice(2) : relativeUrl.replace(/^\^/, '');
    try {
      value = decodeURIComponent(value);
    } catch {
      // 保留原始值
    }
    prefix = value.replace(/^\/+|\/+$/g, '');
  } else if (url && repoRoot) {
    const base = repoRoot.replace(/\/+$/, '');
    const target = url.replace(/\/+$/, '');
    if (target === base) prefix = '';
    else if (target.startsWith(`${base}/`)) {
      let rest = target.slice(base.length + 1);
      try {
        rest = decodeURIComponent(rest);
      } catch {
        // 保留原始值
      }
      prefix = rest;
    }
  }
  return {
    url,
    relativeUrl,
    repoRoot: decodeXml(repoRoot).trim(),
    wcRoot: decodeXml(wcRoot).trim(),
    revision: attrs.revision || '0',
    prefix,
  };
}

/** SVN wc-status.item 到统一状态名的映射。 */
const SVN_ITEM_TO_STATUS = {
  modified: 'modified',
  added: 'added',
  deleted: 'deleted',
  missing: 'deleted',
  replaced: 'renamed',
  conflicted: 'conflict',
  unversioned: 'untracked',
  obstructed: 'conflict',
  merged: 'modified',
  incomplete: 'modified',
};

/**
 * 解析 `svn status --xml .` 的输出（路径相对项目根目录）。
 * @param {string} text svn 输出
 * @returns {{ path: string, status: string, staged: boolean, unstaged: boolean, untracked: boolean, xy: string, props: string }[]} 条目
 */
export function parseStatusXml(text) {
  const entries = [];
  const raw = String(text || '');
  const entryRe = /<entry\b([^>]*)>([\s\S]*?)<\/entry>/g;
  let match;
  while ((match = entryRe.exec(raw)) !== null) {
    const attrs = parseAttrs(match[1]);
    const body = match[2];
    const wcMatch = /<wc-status\b([^>]*)\/?>/.exec(body);
    if (!wcMatch) continue;
    const wcAttrs = parseAttrs(wcMatch[1]);
    const item = (wcAttrs.item || '').toLowerCase();
    const props = (wcAttrs.props || 'none').toLowerCase();
    const treeConflicted = (wcAttrs['tree-conflicted'] || 'false') === 'true';
    let path = (attrs.path || '').replace(/\\/g, '/');
    if (path.startsWith('./')) path = path.slice(2);
    if (!path || path === '.') continue;
    let status = SVN_ITEM_TO_STATUS[item] || null;
    if (!status) {
      if ((item === 'normal' || item === 'none' || !item) && (props === 'modified' || props !== 'none')) {
        if (props === 'modified') status = 'modified';
      }
    }
    if (!status) continue;
    if (treeConflicted) status = 'conflict';
    const untracked = status === 'untracked';
    const conflict = status === 'conflict';
    entries.push({
      path,
      status,
      xy: item === 'modified' ? 'M ' : item === 'unversioned' ? '??' : ' ',
      staged: false,
      unstaged: !untracked && !conflict,
      untracked,
      props,
    });
    if (entries.length >= MAX_STATUS_FILES) break;
  }
  return entries;
}

/**
 * 解析 `svn log --xml [-v]` 的输出。
 * @param {string} text svn 输出
 * @returns {{ revision: string, author: string, date: string, message: string, paths: { path: string, action: string, kind: string }[] }[]} 日志条目
 */
export function parseLogXml(text) {
  const entries = [];
  const raw = String(text || '');
  const entryRe = /<logentry\b([^>]*)>([\s\S]*?)<\/logentry>/g;
  let match;
  while ((match = entryRe.exec(raw)) !== null) {
    const attrs = parseAttrs(match[1]);
    if (!attrs.revision) continue;
    const body = match[2];
    const authorMatch = /<author>([\s\S]*?)<\/author>/.exec(body);
    const dateMatch = /<date>([\s\S]*?)<\/date>/.exec(body);
    const msgMatch = /<msg>([\s\S]*?)<\/msg>/.exec(body);
    const paths = [];
    const pathsBlock = /<paths>([\s\S]*?)<\/paths>/.exec(body);
    if (pathsBlock) {
      const pathRe = /<path\b([^>]*)>([\s\S]*?)<\/path>/g;
      let pm;
      while ((pm = pathRe.exec(pathsBlock[1])) !== null) {
        const pAttrs = parseAttrs(pm[1]);
        paths.push({
          path: decodeXml(pm[2]).trim(),
          action: (pAttrs.action || '').toUpperCase(),
          kind: (pAttrs.kind || '').toLowerCase(),
        });
      }
    }
    entries.push({
      revision: attrs.revision.trim(),
      author: authorMatch ? decodeXml(authorMatch[1]).trim() : '',
      date: normalizeSvnDate(dateMatch ? decodeXml(dateMatch[1]).trim() : ''),
      message: msgMatch ? decodeXml(msgMatch[1]).replace(/\r\n/g, '\n') : '',
      paths,
    });
  }
  return entries;
}

/** SVN log action 到统一文件状态的映射。 */
const SVN_ACTION_TO_STATUS = {
  A: 'added',
  M: 'modified',
  D: 'deleted',
  R: 'renamed',
};

/**
 * 解析 `svn diff` 输出，统计文件列表与增删行数（兼容 SVN 的 Index 分段、二进制提示与属性变更段）。
 * @param {string} text svn diff 文本
 * @param {string} [prefix] 仓库内项目根前缀（需要从 Index 路径剥离时传入）
 * @returns {{ files: { path: string, oldPath: string | null, status: string, additions: number, deletions: number, binary: boolean }[], additions: number, deletions: number, binary: boolean }} 统计
 */
export function parseSvnDiff(text, prefix) {
  const repoPrefix = String(prefix || '').replace(/^\/+|\/+$/g, '');
  const files = [];
  let current = null;
  let additions = 0;
  let deletions = 0;
  let inHunk = false;
  let sawMinus = false;
  let sawPlus = false;
  let minusNonexistent = false;
  let plusNonexistent = false;
  const trimPath = (rawPath) => {
    let normalized = String(rawPath || '').replace(/\\/g, '/');
    if (normalized.startsWith('./')) normalized = normalized.slice(2);
    if (!repoPrefix) return normalized;
    if (normalized === repoPrefix) return '';
    if (normalized.startsWith(`${repoPrefix}/`)) return normalized.slice(repoPrefix.length + 1);
    /* 指定前缀时只保留项目根目录范围内的改动（返回 null 表示跳过该文件） */
    return null;
  };
  const finish = () => {
    if (!current) return;
    if (current.skip || current.path === null) {
      current = null;
      inHunk = false;
      sawMinus = false;
      sawPlus = false;
      minusNonexistent = false;
      plusNonexistent = false;
      return;
    }
    if (minusNonexistent) current.status = 'added';
    else if (plusNonexistent) current.status = 'deleted';
    files.push(current);
    current = null;
    inHunk = false;
    sawMinus = false;
    sawPlus = false;
    minusNonexistent = false;
    plusNonexistent = false;
  };
  for (const line of String(text || '').split('\n')) {
    if (line.startsWith('Index: ')) {
      finish();
      const rawPath = line.slice('Index: '.length).trim();
      current = {
        path: trimPath(rawPath),
        oldPath: null,
        status: 'modified',
        additions: 0,
        deletions: 0,
        binary: false,
        indexPath: rawPath,
      };
      continue;
    }
    if (!current) continue;
    if (line.startsWith('Property changes on: ')) {
      inHunk = false;
      continue;
    }
    if (line.startsWith('Cannot display:') || line.startsWith('svn:mime-type = ')) {
      if (line.startsWith('Cannot display:')) current.binary = true;
      inHunk = false;
      continue;
    }
    if (line.startsWith('--- ')) {
      const rest = line.slice(4);
      const tab = rest.indexOf('\t');
      const target = (tab >= 0 ? rest.slice(0, tab) : rest).trim();
      const tagText = tab >= 0 ? rest.slice(tab + 1).trim() : '';
      if (target === '(nonexistent)' || target === '/dev/null' || /^\(nonexistent\)$/i.test(tagText)) {
        minusNonexistent = true;
      } else if (!sawMinus && !current.path) {
        current.path = trimPath(target);
      }
      sawMinus = true;
      inHunk = false;
      continue;
    }
    if (line.startsWith('+++ ')) {
      const rest = line.slice(4);
      const tab = rest.indexOf('\t');
      const target = (tab >= 0 ? rest.slice(0, tab) : rest).trim();
      const tagText = tab >= 0 ? rest.slice(tab + 1).trim() : '';
      if (target === '(nonexistent)' || target === '/dev/null' || /^\(nonexistent\)$/i.test(tagText)) plusNonexistent = true;
      else if (target) current.path = trimPath(target);
      sawPlus = true;
      inHunk = false;
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/.exec(line);
    if (hunk) {
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith('+') && !line.startsWith('+++')) {
      if (current.path !== null) {
        current.additions += 1;
        additions += 1;
      }
      continue;
    }
    if (line.startsWith('-') && !line.startsWith('---')) {
      if (current.path !== null) {
        current.deletions += 1;
        deletions += 1;
      }
      continue;
    }
    if (line.startsWith(' ') || line.startsWith('\\')) continue;
    if (line === '') continue;
    inHunk = false;
  }
  finish();
  return {
    files: files.map(({ indexPath, ...rest }) => rest),
    additions,
    deletions,
    binary: files.some((file) => file.binary),
  };
}

/**
 * 解析 `svn blame --xml` 的输出（行文本由调用方从本地文件补齐）。
 * @param {string} text svn 输出
 * @returns {{ line: number, revision: string, author: string, date: string }[]} 行信息
 */
export function parseBlameXml(text) {
  const lines = [];
  const raw = String(text || '');
  const entryRe = /<entry\b([^>]*)>([\s\S]*?)<\/entry>/g;
  let match;
  while ((match = entryRe.exec(raw)) !== null) {
    const attrs = parseAttrs(match[1]);
    const lineNumber = Number(attrs['line-number']);
    if (!Number.isInteger(lineNumber) || lineNumber < 1) continue;
    const body = match[2];
    const commitMatch = /<commit\b([^>]*)>([\s\S]*?)<\/commit>/.exec(body);
    if (!commitMatch) {
      lines.push({ line: lineNumber, revision: '', author: '', date: '' });
      continue;
    }
    const commitAttrs = parseAttrs(commitMatch[1]);
    const cBody = commitMatch[2];
    const authorMatch = /<author>([\s\S]*?)<\/author>/.exec(cBody);
    const dateMatch = /<date>([\s\S]*?)<\/date>/.exec(cBody);
    lines.push({
      line: lineNumber,
      revision: (commitAttrs.revision || '').trim(),
      author: authorMatch ? decodeXml(authorMatch[1]).trim() : '',
      date: normalizeSvnDate(dateMatch ? decodeXml(dateMatch[1]).trim() : ''),
    });
  }
  lines.sort((a, b) => a.line - b.line);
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
 * 把日志消息拆成首行标题与剩余正文。
 * @param {string} message 提交说明
 * @returns {{ subject: string, body: string }} 拆分结果
 */
function splitMessage(message) {
  const text = String(message || '').replace(/\r\n/g, '\n').trim();
  if (!text) return { subject: '', body: '' };
  const idx = text.indexOf('\n');
  if (idx < 0) return { subject: text, body: '' };
  return { subject: text.slice(0, idx).trim(), body: text.slice(idx + 1).trim() };
}

/**
 * 创建只读 SVN 查询。
 * @param {{ runSvn: Function, checkSvnRepo: Function, normalizeRel: Function, synthesizeUntrackedDiff: Function, readTextLines: Function }} deps 依赖
 * @returns {{ getStatus: Function, getDiff: Function, getLog: Function, getCommit: Function, getBlame: Function }} 查询对象
 */
export function createSvnVcs(deps) {
  const { runSvn, checkSvnRepo, normalizeRel, synthesizeUntrackedDiff, readTextLines } = deps;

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
   * 判断 svn 错误是否为「路径未纳入版本控制 / 不存在」。
   * @param {string} stderr svn 标准错误
   * @returns {boolean} 是否未版本化
   */
  function isUnversionedError(stderr) {
    return /E155010|E200009|E195012|is not under version control|not found|No such revision|E160006/i.test(String(stderr || ''));
  }

  /**
   * 读取 SVN 工作区状态（只读）。
   * @param {string} root 项目根目录
   * @returns {Promise<{ status: number, body: object }>} 响应
   */
  async function getStatus(root) {
    const repo = await checkSvnRepo(root);
    if (!repo.ok) return { status: 200, body: { available: false, reason: repo.reason } };
    const result = await runSvn(root, ['status', '--xml', '--ignore-externals', '.']);
    if (!result.ok) {
      return { status: 200, body: { available: false, reason: result.reason } };
    }
    const files = parseStatusXml(result.stdout);
    return {
      status: 200,
      body: {
        available: true,
        vcs: 'svn',
        branch: `r${repo.info.revision}`,
        revision: Number.parseInt(repo.info.revision, 10) || 0,
        files,
        truncated: false,
      },
    };
  }

  /**
   * 读取单个文件的 SVN diff（只读）。
   * @param {string} root 项目根目录
   * @param {unknown} rawPath 相对路径
   * @param {{ untracked?: boolean }} [options] 选项
   * @returns {Promise<{ status: number, body: object }>} 响应
   */
  async function getDiff(root, rawPath, options) {
    const parts = normalizeRel(typeof rawPath === 'string' ? rawPath : '');
    if (parts === null || parts.length === 0) return { status: 400, body: { error: 'invalid_path' } };
    if (parts[0].startsWith(':')) return { status: 400, body: { error: 'invalid_path' } };
    const relPath = parts.join('/');
    const repo = await checkSvnRepo(root);
    if (!repo.ok) return { status: 200, body: { available: false, reason: repo.reason } };

    if (options && options.untracked) {
      const synth = await synthesizeUntrackedDiff(root, parts, relPath);
      if (synth.body && typeof synth.body === 'object') synth.body.vcs = 'svn';
      return synth;
    }

    const result = await runSvn(root, ['diff', `./${relPath}`]);
    if (!result.ok) {
      if (result.reason === 'too_large') {
        return {
          status: 200,
          body: {
            available: true,
            vcs: 'svn',
            path: relPath,
            staged: false,
            untracked: false,
            diff: '',
            additions: 0,
            deletions: 0,
            truncated: true,
            binary: false,
            tooLarge: true,
          },
        };
      }
      if (result.reason === 'not_a_repo') {
        return { status: 200, body: { available: false, reason: 'not_a_repo' } };
      }
      if (isUnversionedError(result.stderr)) {
        return {
          status: 200,
          body: {
            available: true,
            vcs: 'svn',
            path: relPath,
            staged: false,
            untracked: false,
            diff: '',
            additions: 0,
            deletions: 0,
            truncated: false,
            binary: false,
          },
        };
      }
      return {
        status: 200,
        body: {
          available: true,
          vcs: 'svn',
          path: relPath,
          staged: false,
          untracked: false,
          diff: '',
          additions: 0,
          deletions: 0,
          truncated: false,
          binary: false,
          error: 'svn_failed',
        },
      };
    }

    let diff = result.stdout;
    let truncated = false;
    const rawLines = diff.split('\n');
    if (rawLines.length > MAX_COMMIT_DIFF_LINES) {
      diff = rawLines.slice(0, MAX_COMMIT_DIFF_LINES).join('\n');
      truncated = true;
    }
    const stats = parseSvnDiff(diff);
    return {
      status: 200,
      body: {
        available: true,
        vcs: 'svn',
        path: relPath,
        staged: false,
        untracked: false,
        diff,
        additions: stats.additions,
        deletions: stats.deletions,
        truncated,
        binary: stats.binary || /Cannot display: file marked as a binary type/.test(diff),
      },
    };
  }

  /**
   * 读取项目或单个文件的 SVN 提交历史（只读）。
   * @param {string} root 项目根目录
   * @param {{ path?: string, limit?: number, skip?: number }} [options] 选项
   * @returns {Promise<{ status: number, body: object }>} 响应
   */
  async function getLog(root, options) {
    const opts = options || {};
    const repo = await checkSvnRepo(root);
    if (!repo.ok) return { status: 200, body: { available: false, reason: repo.reason } };

    const limit = clampLimit(opts.limit, DEFAULT_LOG_LIMIT, MAX_LOG_LIMIT);
    const skip = Number.isInteger(opts.skip) && opts.skip > 0 ? opts.skip : 0;
    let target = repo.info.url;
    let relPath = null;
    if (typeof opts.path === 'string' && opts.path.trim() !== '') {
      relPath = safePath(opts.path);
      if (relPath === null) return { status: 403, body: { error: 'outside_root' } };
      target = `./${relPath}`;
    }
    const fetchCount = Math.min(limit + skip + 1, MAX_LOG_FETCH);
    const result = await runSvn(root, ['log', '--xml', '-l', String(fetchCount), target]);
    if (!result.ok) {
      if (relPath && isUnversionedError(result.stderr)) {
        return {
          status: 200,
          body: { available: true, vcs: 'svn', path: relPath, entries: [], hasMore: false, limit, skip },
        };
      }
      return { status: 200, body: { available: false, reason: result.reason === 'not_a_repo' ? 'not_a_repo' : result.reason } };
    }
    const all = parseLogXml(result.stdout).map((entry) => {
      const { subject } = splitMessage(entry.message);
      return {
        hash: entry.revision,
        shortHash: `r${entry.revision}`,
        author: entry.author,
        date: entry.date,
        subject,
      };
    });
    const entries = all.slice(skip, skip + limit);
    const hasMore = all.length > skip + limit;
    return {
      status: 200,
      body: {
        available: true,
        vcs: 'svn',
        path: relPath,
        entries,
        hasMore,
        limit,
        skip,
      },
    };
  }

  /**
   * 读取单个 SVN 提交的详情与差异（只读）。
   * @param {string} root 项目根目录
   * @param {string} rawRevision 提交版本号（数字，可带 r 前缀）
   * @returns {Promise<{ status: number, body: object }>} 响应
   */
  async function getCommit(root, rawRevision) {
    const raw = typeof rawRevision === 'string' ? rawRevision.trim() : '';
    if (!/^r?\d{1,12}$/i.test(raw)) return { status: 400, body: { error: 'invalid_hash' } };
    const revision = raw.replace(/^r/i, '');

    const repo = await checkSvnRepo(root);
    if (!repo.ok) return { status: 200, body: { available: false, reason: repo.reason } };

    const logResult = await runSvn(root, ['log', '--xml', '-v', '-r', revision, repo.info.url]);
    if (!logResult.ok) {
      if (logResult.reason === 'not_a_repo') return { status: 200, body: { available: false, reason: 'not_a_repo' } };
      if (isUnversionedError(logResult.stderr)) {
        return { status: 200, body: { available: true, vcs: 'svn', error: 'commit_not_found' } };
      }
      return { status: 200, body: { available: true, vcs: 'svn', error: 'svn_failed' } };
    }
    const entries = parseLogXml(logResult.stdout);
    if (entries.length === 0) {
      return { status: 200, body: { available: true, vcs: 'svn', error: 'commit_not_found' } };
    }
    const entry = entries[0];
    const { subject, body } = splitMessage(entry.message);

    const prefix = repo.info.prefix || '';
    const files = [];
    for (const p of entry.paths) {
      if (p.kind !== 'file') continue;
      const repoPath = p.path.replace(/^\/+/, '');
      let relPath = repoPath;
      if (prefix) {
        if (repoPath === prefix) continue;
        if (!repoPath.startsWith(`${prefix}/`)) continue;
        relPath = repoPath.slice(prefix.length + 1);
      }
      const status = SVN_ACTION_TO_STATUS[p.action] || 'modified';
      files.push({ path: relPath, oldPath: null, status, additions: 0, deletions: 0, binary: false });
      if (files.length >= MAX_COMMIT_FILES) break;
    }

    const diffResult = await runSvn(root, ['diff', '-c', revision, '.']);
    let diff = '';
    let truncated = false;
    let additions = 0;
    let deletions = 0;
    let binary = false;
    if (diffResult.ok) {
      const stats = parseSvnDiff(diffResult.stdout);
      const byPath = new Map(stats.files.map((file) => [file.path, file]));
      for (const file of files) {
        const stat = byPath.get(file.path);
        if (stat) {
          file.additions = stat.additions;
          file.deletions = stat.deletions;
          file.binary = stat.binary;
          byPath.delete(file.path);
        }
      }
      for (const extra of byPath.values()) {
        if (files.length >= MAX_COMMIT_FILES) break;
        files.push(extra);
      }
      additions = stats.additions;
      deletions = stats.deletions;
      binary = stats.binary;
      const lines = diffResult.stdout.split('\n');
      if (lines.length > MAX_COMMIT_DIFF_LINES) {
        diff = lines.slice(0, MAX_COMMIT_DIFF_LINES).join('\n');
        truncated = true;
      } else {
        diff = diffResult.stdout;
      }
    }

    return {
      status: 200,
      body: {
        available: true,
        vcs: 'svn',
        hash: revision,
        shortHash: `r${revision}`,
        author: entry.author,
        date: entry.date,
        subject,
        body,
        files,
        additions,
        deletions,
        binary,
        diff,
        truncated,
      },
    };
  }

  /**
   * 读取单个文件的行级 Blame（只读，行文本取本地工作副本内容）。
   * @param {string} root 项目根目录
   * @param {unknown} rawPath 相对路径
   * @param {{ start?: number, end?: number }} [options] 行范围（1-based 闭区间）
   * @returns {Promise<{ status: number, body: object }>} 响应
   */
  async function getBlame(root, rawPath, options) {
    const relPath = safePath(rawPath);
    if (relPath === null) return { status: 403, body: { error: 'outside_root' } };

    const repo = await checkSvnRepo(root);
    if (!repo.ok) return { status: 200, body: { available: false, reason: repo.reason } };

    const opts = options || {};
    const start = Number.isInteger(opts.start) && opts.start > 0 ? opts.start : 1;
    const requestedEnd = Number.isInteger(opts.end) && opts.end >= start ? opts.end : start + MAX_BLAME_LINES - 1;
    const end = Math.min(requestedEnd, start + MAX_BLAME_LINES - 1);
    const textLines = (await readTextLines(root, relPath)) || [];

    const result = await runSvn(root, ['blame', '--xml', `./${relPath}`]);
    if (!result.ok) {
      if (result.reason === 'not_a_repo') return { status: 200, body: { available: false, reason: 'not_a_repo' } };
      if (isUnversionedError(result.stderr)) {
        const lines = [];
        const last = Math.min(textLines.length, end);
        for (let n = start; n <= last; n += 1) {
          lines.push({ line: n, hash: '', shortHash: '未提交', author: '', date: '', text: textLines[n - 1] ?? '' });
        }
        return {
          status: 200,
          body: { available: true, vcs: 'svn', path: relPath, start, end, lines, truncated: last < requestedEnd },
        };
      }
      return {
        status: 200,
        body: {
          available: true,
          vcs: 'svn',
          path: relPath,
          start,
          end,
          lines: [],
          truncated: false,
          error: result.reason === 'too_large' ? 'too_large' : 'svn_failed',
        },
      };
    }

    const parsed = parseBlameXml(result.stdout);
    const total = parsed.length;
    const last = Math.min(total, end);
    const lines = [];
    for (const item of parsed) {
      if (item.line < start || item.line > last) continue;
      lines.push({
        line: item.line,
        hash: item.revision,
        shortHash: item.revision ? `r${item.revision}` : '未提交',
        author: item.author,
        date: item.date,
        text: textLines[item.line - 1] ?? '',
      });
    }
    return {
      status: 200,
      body: {
        available: true,
        vcs: 'svn',
        path: relPath,
        start,
        end: last,
        lines,
        truncated: last < requestedEnd,
      },
    };
  }

  return { getStatus, getDiff, getLog, getCommit, getBlame };
}
