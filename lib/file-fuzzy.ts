// Pure helpers for the chat input's @ file autocomplete. Mirrors the pi TUI's
// behavior: @ triggers at line start or after whitespace, entries are ranked
// with the TUI's scoreEntry ladder, and completions insert "@relative/path ".

import { splitAtPath } from "./at-path";

export interface AtQueryMatch {
  /** Index of the "@" character in the text */
  start: number;
  /** Text typed after the "@" (quotes stripped); may be empty */
  query: string;
  /** True when the token uses the @"..." quoted form */
  quoted: boolean;
}

export interface FileIndexEntry {
  /**
   * 插入到 `@` 后面的文本。项目索引条目是相对会话 cwd、以 "/" 分隔且无末尾斜杠的路径；
   * 目录列表条目按用户输入的前缀展示（`../`、`~/`、`/abs`、`C:\Users\`），分隔符保持输入时的样式。
   */
  path: string;
  isDir: boolean;
}

/** `/api/file-index/browse` 的回答：某个目录在输入前缀下的条目。 */
export interface PathListingResponse {
  entries?: FileIndexEntry[];
  /** 匹配条目超过服务端返回上限时为 true。 */
  truncated?: boolean;
}

/**
 * Detect an @ file token immediately before the cursor. The @ must be at the
 * start of the text or preceded by whitespace (same rule as the TUI), so
 * emails like foo@bar never trigger. Supports the in-progress quoted form
 * @"my dir/fi so drill-down into space-containing paths keeps working.
 */
export function extractAtQuery(textBeforeCursor: string): AtQueryMatch | null {
  const lineStart = textBeforeCursor.lastIndexOf("\n") + 1;
  const line = textBeforeCursor.slice(lineStart);
  const quoted = /(?:^|\s)@"([^"\n]*)$/.exec(line);
  if (quoted) {
    return {
      start: lineStart + line.length - (quoted[1].length + 2),
      query: quoted[1],
      quoted: true,
    };
  }
  const plain = /(?:^|\s)@([^\s"]*)$/.exec(line);
  if (plain) {
    return {
      start: lineStart + line.length - (plain[1].length + 1),
      query: plain[1],
      quoted: false,
    };
  }
  return null;
}

/**
 * 取上一次目录列表中、查询仍指向同一目录时可继续缩窄的条目，用于下一次列表请求在途时展示：
 * 用服务端同样的规则按已输入的最后一段缩窄，避免在目录内继续输入时菜单闪空。
 * 指向另一个目录或还没有上次列表时返回空；服务端已截断的列表可能缺少更具体段仍匹配的行，
 * 等本次回答补上即可。
 */
export function narrowPathListing(
  query: string,
  last: { query: string; data: PathListingResponse } | null,
): FileIndexEntry[] {
  const begun = splitAtPath(query);
  const listed = last && splitAtPath(last.query);
  if (!begun || !listed || !last || listed.displayBase !== begun.displayBase) return [];
  return filterPathEntries(last.data.entries ?? [], begun.displayBase, begun.namePrefix);
}

function pathDepth(p: string): number {
  let depth = 0;
  for (let i = 0; i < p.length; i++) {
    if (p[i] === "/") depth++;
  }
  return depth;
}

/**
 * Build the entry list from the server's flat file list, deriving directory
 * entries from file paths (the index API only returns files). Base order is
 * shallow-first then alphabetical, which is what an empty @ query shows.
 */
export function buildEntriesFromFiles(files: string[]): FileIndexEntry[] {
  const dirs = new Set<string>();
  for (const f of files) {
    let idx = f.indexOf("/");
    while (idx !== -1) {
      dirs.add(f.slice(0, idx));
      idx = f.indexOf("/", idx + 1);
    }
  }
  // One list per depth: only paths of one depth are ever compared, and by their names alone.
  const byDepth: FileIndexEntry[][] = [];
  const add = (path: string, isDir: boolean) => (byDepth[pathDepth(path)] ??= []).push({ path, isDir });
  for (const d of dirs) add(d, true);
  for (const f of files) if (f) add(f, false);
  const { compare } = new Intl.Collator();
  return byDepth.flatMap((entries) => entries.sort((a, b) => compare(a.path, b.path)));
}

function isSubsequence(needle: string, haystack: string): boolean {
  if (!needle) return true;
  let i = 0;
  for (let j = 0; j < haystack.length && i < needle.length; j++) {
    if (haystack[j] === needle[i]) i++;
  }
  return i === needle.length;
}

/**
 * TUI scoreEntry ladder (exact 100 / prefix 80 / substring 50 / path substring
 * 30, directories +10) plus a low-weight subsequence fallback so genuinely
 * fuzzy queries like "chinp" still find components/ChatInput.tsx.
 *
 * Queries containing "/" are ranked against the full relative path instead of
 * the basename — this is what makes drill-down work: after inserting "@src/",
 * the query "src/" prefix-matches every entry inside src/ (and excludes the
 * src directory itself, since "src" does not start with "src/"). 字母按序兜底保留，
 * 所以 `lib/fuzzy` 仍能找到 lib/file-fuzzy.ts；`./` 或 `../` token 不会走到这里，
 * 它们按目录列表处理（isOutsideCwdPathQuery()），名称匹配交给 filterPathEntries()。
 */
function scoreEntry(entry: FileIndexEntry, lowerQuery: string, lowerPath = entry.path.toLowerCase()): number {
  let score = 0;
  if (lowerQuery.includes("/")) {
    if (lowerPath === lowerQuery) score = 100;
    else if (lowerPath.startsWith(lowerQuery)) score = 80;
    else if (lowerPath.includes(lowerQuery)) score = 50;
    else if (isSubsequence(lowerQuery, lowerPath)) score = 10;
  } else {
    const slash = lowerPath.lastIndexOf("/");
    const lowerName = slash === -1 ? lowerPath : lowerPath.slice(slash + 1);
    if (lowerName === lowerQuery) score = 100;
    else if (lowerName.startsWith(lowerQuery)) score = 80;
    else if (lowerName.includes(lowerQuery)) score = 50;
    else if (lowerPath.includes(lowerQuery)) score = 30;
    else if (isSubsequence(lowerQuery, lowerPath)) score = 10;
  }
  if (entry.isDir && score > 0) score += 10;
  return score;
}

export const AT_RESULT_LIMIT = 20;

/** An index's paths in lower case, kept as long as the index: every keystroke reads them all. */
const lowerPaths = new WeakMap<readonly FileIndexEntry[], string[]>();

/**
 * The best matches of an index from `buildEntriesFromFiles()`. Its order, shallow first and then
 * alphabetical, is the order of equal matches, so the first ones found of each score are the ones
 * shown and nothing is sorted.
 */
export function filterFileEntries(
  entries: FileIndexEntry[],
  query: string,
  limit: number = AT_RESULT_LIMIT,
): FileIndexEntry[] {
  const lowerQuery = query.toLowerCase();
  if (!lowerQuery) return entries.slice(0, limit);

  let lower = lowerPaths.get(entries);
  if (!lower) lowerPaths.set(entries, lower = entries.map((entry) => entry.path.toLowerCase()));

  const byScore = new Map<number, FileIndexEntry[]>();
  for (let index = 0; index < entries.length; index += 1) {
    const score = scoreEntry(entries[index], lowerQuery, lower[index]);
    if (score === 0) continue;
    const found = byScore.get(score);
    if (!found) byScore.set(score, [entries[index]]);
    else if (found.length < limit) found.push(entries[index]);
  }
  return [...byScore].sort(([a], [b]) => b - a).flatMap(([, found]) => found).slice(0, limit);
}

/**
 * 为 @ 菜单过滤并排序一个目录的列表：文件夹优先，其次名称匹配度，再按字母序。
 * 列表条目的 path 已带输入前缀，因此只拿最后一段做名称匹配——精确、前缀、子串或字母按序，
 * 与项目索引的名称查询使用同一套评分阶梯。
 */
export function filterPathEntries(
  entries: readonly FileIndexEntry[],
  displayBase: string,
  segment: string,
): FileIndexEntry[] {
  const lowerQuery = segment.toLowerCase();
  const scored: Array<{ entry: FileIndexEntry; score: number }> = [];
  for (const entry of entries) {
    const score = scoreEntry({ path: entry.path.slice(displayBase.length), isDir: false }, lowerQuery);
    if (score > 0) scored.push({ entry, score });
  }
  scored.sort((a, b) =>
    Number(b.entry.isDir) - Number(a.entry.isDir)
    || b.score - a.score
    || a.entry.path.localeCompare(b.entry.path));
  return scored.map((s) => s.entry);
}

export interface AtInsertion {
  /** Text that replaces the @token */
  text: string;
  /** Caret position relative to the start of `text` after insertion */
  cursorOffset: number;
}

/**
 * Replacement for the @token when a suggestion is confirmed. Mirrors the
 * TUI's buildCompletionValue/applyCompletion:
 * - Files close the token: "@path " (quoted when the path contains spaces),
 *   caret after the trailing space.
 * - Directories keep the menu open for drill-down: "@dir/" with no trailing
 *   space. Quoted directories are inserted CLOSED (@"my dir/") with the caret
 *   placed before the closing quote, so both further typing and manual
 *   completion keep the token well-formed.
 */
export function buildAtInsertText(entryPath: string, isDir: boolean, forceQuotes = false): AtInsertion {
  const p = isDir ? `${entryPath}/` : entryPath;
  const needsQuotes = forceQuotes || p.includes(" ");
  if (isDir) {
    const text = needsQuotes ? `@"${p}"` : `@${p}`;
    return { text, cursorOffset: needsQuotes ? text.length - 1 : text.length };
  }
  const text = needsQuotes ? `@"${p}" ` : `@${p} `;
  return { text, cursorOffset: text.length };
}

/**
 * Closed @mention for one-shot inserts (e.g. the file explorer's @ button).
 * Unlike buildAtInsertText there is no drill-down: directories are closed
 * too, with a trailing "/" and a trailing space.
 */
export function buildAtMentionText(entryPath: string, isDir: boolean): string {
  const p = isDir ? `${entryPath}/` : entryPath;
  return p.includes(" ") ? `@"${p}" ` : `@${p} `;
}

/** Closed file @mention scoped to one logical line or an inclusive line range. */
export function buildFileLineMentionText(entryPath: string, startLine: number, endLine: number): string {
  const firstLine = Math.max(1, Math.min(startLine, endLine));
  const lastLine = Math.max(1, Math.max(startLine, endLine));
  const pathMention = entryPath.includes(" ") ? `@"${entryPath}"` : `@${entryPath}`;
  const lineSuffix = firstLine === lastLine ? `:${firstLine}` : `:${firstLine}-${lastLine}`;
  return `${pathMention}${lineSuffix} `;
}

/** Mentions for several entries; a folder's ends in `/`. */
export function buildAtMentionsText(entries: ReadonlyArray<{ path: string; isDir: boolean }>): string {
  return entries.map((entry) => buildAtMentionText(entry.path, entry.isDir)).join("");
}
