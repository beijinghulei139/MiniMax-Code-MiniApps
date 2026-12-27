(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.MinimaxGitHistory = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  /** 提交详情中改动文件的状态徽标与中文名称。 */
  const FILE_STATUS_BADGES = {
    modified: 'M',
    added: 'A',
    deleted: 'D',
    renamed: 'R',
    copied: 'C',
    typechange: 'T',
  };
  const FILE_STATUS_LABELS = {
    modified: '修改',
    added: '新增',
    deleted: '删除',
    renamed: '重命名',
    copied: '复制',
    typechange: '类型变更',
  };

  /**
   * 把连续同一提交的 Blame 行合并为区间。
   * @param {{ line: number, hash: string, shortHash: string, author: string, date: string, text: string }[]} lines Blame 行
   * @returns {{ hash: string, shortHash: string, author: string, date: string, startLine: number, endLine: number, count: number }[]} 区间
   */
  function condenseBlame(lines) {
    const runs = [];
    if (!Array.isArray(lines)) return runs;
    for (const item of lines) {
      if (!item || typeof item.hash !== 'string') continue;
      const last = runs[runs.length - 1];
      if (last && last.hash === item.hash && last.endLine + 1 === item.line) {
        last.endLine = item.line;
        last.count += 1;
        continue;
      }
      runs.push({
        hash: item.hash,
        shortHash: item.shortHash || item.hash.slice(0, 7),
        author: item.author || '',
        date: item.date || '',
        startLine: item.line,
        endLine: item.line,
        count: 1,
      });
    }
    return runs;
  }

  /**
   * 把 ISO 时间格式化为本地 `YYYY-MM-DD HH:mm`。
   * @param {string} iso ISO 时间串
   * @returns {string} 文本
   */
  function formatCommitDate(iso) {
    const date = new Date(String(iso || ''));
    if (Number.isNaN(date.getTime())) return '';
    const pad = (value) => String(value).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }

  /**
   * 创建带标题栏的弹窗容器。
   * @param {string} className 根类名
   * @param {string} titleText 标题
   * @param {() => void} onClose 关闭回调
   * @returns {{ root: HTMLElement, body: HTMLElement }} 容器
   */
  function buildShell(className, titleText, onClose) {
    const root = document.createElement('div');
    root.className = className;
    const head = document.createElement('div');
    head.className = 'git-history-head';
    const title = document.createElement('h3');
    title.textContent = titleText;
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'btn btn-small';
    close.textContent = '关闭';
    if (typeof onClose === 'function') close.addEventListener('click', onClose);
    head.append(title, close);
    root.appendChild(head);
    return { root, body: root };
  }

  /**
   * 构建文件提交历史视图。
   * @param {{ path?: string, entries: object[], truncated?: boolean, onClose?: () => void, onSelect?: (entry: object) => void }} options 选项
   * @returns {HTMLElement} 视图根元素
   */
  function buildHistoryView(options) {
    const opts = options || {};
    const entries = Array.isArray(opts.entries) ? opts.entries : [];
    const title = opts.path ? `${opts.path} 的提交历史` : '提交历史';
    const { root } = buildShell('git-history', title, opts.onClose);

    if (entries.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'git-history-empty';
      empty.textContent = opts.path ? '该文件没有提交记录。' : '没有提交记录。';
      root.appendChild(empty);
      return root;
    }

    const list = document.createElement('ol');
    list.className = 'git-history-list';
    for (const entry of entries) {
      const item = document.createElement('li');
      item.className = 'git-history-item';
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'git-history-row';
      button.dataset.hash = entry.hash || '';
      const subject = document.createElement('span');
      subject.className = 'git-history-subject';
      subject.textContent = entry.subject || '(无提交说明)';
      const meta = document.createElement('span');
      meta.className = 'git-history-meta';
      meta.textContent = `${entry.shortHash || ''} · ${entry.author || ''} · ${formatCommitDate(entry.date)}`;
      button.append(subject, meta);
      if (typeof opts.onSelect === 'function') {
        button.addEventListener('click', () => opts.onSelect(entry));
      } else {
        button.disabled = true;
      }
      item.appendChild(button);
      list.appendChild(item);
    }
    root.appendChild(list);

    if (opts.truncated) {
      const note = document.createElement('p');
      note.className = 'git-history-note';
      note.textContent = '仅显示最近若干条提交。';
      root.appendChild(note);
    }
    return root;
  }

  /**
   * 构建行级 Blame 视图。
   * @param {{ path?: string, lines: object[], truncated?: boolean, onClose?: () => void, onJump?: (line: number) => void }} options 选项
   * @returns {HTMLElement} 视图根元素
   */
  function buildBlameView(options) {
    const opts = options || {};
    const lines = Array.isArray(opts.lines) ? opts.lines : [];
    const title = opts.path ? `${opts.path} 的 Blame` : 'Blame';
    const { root } = buildShell('git-blame', title, opts.onClose);

    if (lines.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'git-history-empty';
      empty.textContent = '没有可显示的 Blame 信息（文件可能尚未提交）。';
      root.appendChild(empty);
      return root;
    }

    const table = document.createElement('table');
    table.className = 'git-blame-table';
    for (const item of lines) {
      const row = document.createElement('tr');
      const meta = document.createElement('td');
      meta.className = 'git-blame-meta';
      meta.textContent = `${item.shortHash || ''} ${item.author || ''} ${formatCommitDate(item.date)}`;
      const line = document.createElement('td');
      line.className = 'git-blame-line';
      line.textContent = String(item.line);
      const text = document.createElement('td');
      text.className = 'git-blame-text';
      text.textContent = item.text;
      row.append(meta, line, text);
      if (typeof opts.onJump === 'function') {
        row.className = 'is-clickable';
        row.addEventListener('click', () => opts.onJump(item.line));
      }
      table.appendChild(row);
    }
    root.appendChild(table);

    if (opts.truncated) {
      const note = document.createElement('p');
      note.className = 'git-history-note';
      note.textContent = '仅显示前 400 行。';
      root.appendChild(note);
    }
    return root;
  }

  return {
    condenseBlame,
    formatCommitDate,
    buildHistoryView,
    buildBlameView,
    FILE_STATUS_BADGES,
    FILE_STATUS_LABELS,
  };
});
