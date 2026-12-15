import fs from "fs";
import path from "path";
import { isWindowsAbsolutePath } from "./paths";

/**
 * Lexical containment check. Accepts either canonical form on both sides: it
 * re-resolves through path.win32/path.posix and case-folds on Windows, so
 * separator style and drive-letter case never decide the answer.
 */
export function isPathWithinRoots(target: string, roots: Set<string>): boolean {
  for (const root of roots) {
    if (isPathWithinRoot(target, root)) return true;
  }
  return false;
}

function isPathWithinRoot(target: string, root: string): boolean {
  const useWindowsRules = isWindowsAbsolutePath(target) || isWindowsAbsolutePath(root);
  const resolver = useWindowsRules ? path.win32 : path;
  const sep = useWindowsRules ? "\\" : path.sep;
  const normalized = resolver.resolve(target);
  const normalizedRoot = resolver.resolve(root);
  const comparable = useWindowsRules ? normalized.toLowerCase() : normalized;
  const comparableRoot = useWindowsRules ? normalizedRoot.toLowerCase() : normalizedRoot;
  const rootWithSep = comparableRoot.endsWith(sep) ? comparableRoot : comparableRoot + sep;
  return comparable === comparableRoot || comparable.startsWith(rootWithSep);
}

function resolveRealRoot(root: string): string | undefined {
  try {
    return fs.realpathSync(root);
  } catch {
    // Ignore stale roots derived from removed sessions or worktrees.
    return undefined;
  }
}

/** The roots after resolving symbolic links, for comparing canonical paths. */
export function resolveRealRoots(roots: Set<string>): Set<string> {
  const realRoots = new Set<string>();
  for (const root of roots) {
    const realRoot = resolveRealRoot(root);
    if (realRoot !== undefined) realRoots.add(realRoot);
  }
  return realRoots;
}

/**
 * Whether `target` has a `..` segment. Node's realpathSync collapses `..`
 * before it follows links, while the filesystem applies it after, so
 * `root/link/..` authorizes as `root` but opens the directory holding the
 * link's target, outside the roots (#748). A backslash separates segments only
 * in Windows paths; elsewhere it is part of a file name.
 */
export function hasParentDirectorySegment(target: string): boolean {
  const separator = process.platform === "win32" || isWindowsAbsolutePath(target) ? /[\\/]/ : "/";
  return target.split(separator).includes("..");
}

/**
 * 判断 Windows 路径是否带有 NTFS 备用数据流或属性选择器（`:...`，如
 * `::$INDEX_ALLOCATION`、`:$I30:$INDEX_ALLOCATION`、`::$DATA`）。
 * Windows NTFS 上 `fs.statSync` / `fs.lstatSync` / `fs.realpathSync` 会把
 * `<dir>::$INDEX_ALLOCATION` 解析成 `<dir>` 却保留后缀，导致针对 `.git`
 * 或嵌套项目根的字符串检查漏判。非 Windows 路径里的 `:` 是普通文件名字符。
 */
export function hasWindowsStreamSegment(target: string): boolean {
  if (process.platform !== "win32" && !isWindowsAbsolutePath(target)) return false;
  // 去掉可选的扩展长度/设备前缀（`\\?\` 或 `\\.\`）和盘符（`C:`，Windows 上唯一合法的 `:`）。
  const withoutPrefix = target.replace(/^[\\/]{2}[?.][\\/]/, "");
  const afterDrive = /^[a-zA-Z]:/.test(withoutPrefix) ? withoutPrefix.slice(2) : withoutPrefix;
  return afterDrive.includes(":");
}

export function isExistingPathWithinRoots(target: string, roots: Set<string>): boolean {
  if (hasParentDirectorySegment(target)) return false;
  let realTarget: string;
  try {
    realTarget = fs.realpathSync(target);
  } catch {
    return false;
  }
  const matchesRealRoot = (root: string): boolean => {
    const realRoot = resolveRealRoot(root);
    return realRoot !== undefined && isPathWithinRoot(realTarget, realRoot);
  };
  // Same answer as resolving every root, with far fewer realpath calls: the roots
  // that hold the target lexically are tried first, and the first canonical match
  // ends the walk. The rest are still tried, since a link can land in another root.
  const remainingRoots: string[] = [];
  for (const root of roots) {
    if (!isPathWithinRoot(target, root)) remainingRoots.push(root);
    else if (matchesRealRoot(root)) return true;
  }
  return remainingRoots.some(matchesRealRoot);
}
