import { randomUUID } from "crypto";
import { chmodSync, linkSync, mkdirSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "fs";
import { open, unlink } from "node:fs/promises";
import { basename, dirname, join } from "path";
import lockfile from "proper-lockfile";

type AtomicPublish = (tempPath: string, destinationPath: string) => void;

interface AtomicPublishOptions {
  ignoreCleanupFailureAfterPublish?: boolean;
  mode?: number;
  exactMode?: boolean;
}

/**
 * Replace or create a file atomically: the bytes land in a sibling temp file
 * that is then published onto the destination. The caller must create the
 * parent directory first.
 */
function writeFileViaAtomicPublishSync(
  path: string,
  contents: string,
  publish: AtomicPublish,
  options: AtomicPublishOptions = {},
): void {
  const { mode = 0o600, exactMode = false } = options;
  const dir = dirname(path);
  const tempPath = join(dir, `.${basename(path)}-${randomUUID()}.tmp`);
  let operationFailed = false;
  let published = false;

  try {
    // `wx`: nothing already at the temporary path is written through. An exact mode is set
    // by chmod after the bytes are written at 0600, so text that may hold secrets is never
    // readable by others meanwhile; otherwise `mode` passes through the umask.
    writeFileSync(tempPath, contents, {
      encoding: "utf8",
      flag: "wx",
      mode: exactMode ? 0o600 : mode,
      flush: true,
    });
    if (exactMode) chmodSync(tempPath, mode);
    publish(tempPath, path);
    published = true;
  } catch (error) {
    operationFailed = true;
    throw error;
  } finally {
    try {
      unlinkSync(tempPath);
    } catch (error) {
      const isMissing = (error as NodeJS.ErrnoException).code === "ENOENT";
      if (!isMissing && published && options.ignoreCleanupFailureAfterPublish) {
        console.warn("[pi-web] atomic publish succeeded but temporary file cleanup failed:", error);
      } else if (!isMissing && !operationFailed) {
        throw error;
      }
    }
  }
}

/**
 * Replace a file atomically without exposing credentials through default
 * process permissions. The caller must create the parent directory first.
 */
export function writePrivateFileAtomicSync(path: string, contents: string): void {
  writeFileViaAtomicPublishSync(path, contents, renameSync, { mode: 0o600 });
}

/** 异步写入私有快照，支持分批生成内容；发布前失效的快照只清理暂存文件。 */
export async function writePrivateFileAtomic(
  path: string,
  contents: string | AsyncIterable<string>,
  canPublish: () => boolean = () => true,
): Promise<boolean> {
  const tempPath = join(dirname(path), "." + basename(path) + "-" + randomUUID() + ".tmp");
  const file = await open(tempPath, "wx", 0o600);
  try {
    try {
      await file.writeFile(contents, { encoding: "utf8" });
      await file.sync();
    } finally {
      await file.close();
    }
    if (!canPublish()) return false;
    // 校验与 rename 之间不让出事件循环，避免删除索引后在途写入又把它建回来。
    renameSync(tempPath, path);
    return true;
  } finally {
    try {
      await unlink(tempPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        console.warn("[pi-web] 清理异步原子写入暂存文件失败", { path: tempPath, error });
      }
    }
  }
}

/**
 * 原子创建私有文件；目标已存在时以 EEXIST 失败，且绝不替换目标内容。
 * 临时文件与目标位于同一目录，通过硬链接把完整内容发布为目标路径。
 */
export function writePrivateFileCreateAtomicSync(path: string, contents: string): void {
  writeFileViaAtomicPublishSync(path, contents, linkSync, {
    mode: 0o600,
    // link 成功即完成 create-only 发布；临时硬链接清理失败不能把成功伪装成失败。
    ignoreCleanupFailureAfterPublish: true,
  });
}

/** 在私有配置文件上统一执行跨进程锁协议。 */
export async function withPrivateFileLock<T>(path: string, operation: () => T | Promise<T>): Promise<T> {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const release = await lockfile.lock(path, {
    realpath: false,
    retries: { retries: 60, factor: 1, minTimeout: 10, maxTimeout: 50 },
    stale: 30_000,
  });
  try {
    return await operation();
  } finally {
    await release();
  }
}

/**
 * Replace an existing session file atomically, keeping the mode pi gave it
 * (a new file takes pi's 0644 default through the umask, never the private 0600).
 */
export function writeSessionFileAtomicSync(path: string, contents: string): void {
  // A symlinked session file keeps its link: the bytes replace the file it points at.
  let target = path;
  try { target = realpathSync(path); } catch { /* a new file */ }
  const existingMode = statSync(target, { throwIfNoEntry: false })?.mode;
  if (existingMode === undefined) writeFileViaAtomicPublishSync(target, contents, renameSync, { mode: 0o644 });
  else writeFileViaAtomicPublishSync(target, contents, renameSync, { mode: existingMode & 0o777, exactMode: true });
}

/**
 * Replace a file atomically and give it exactly `mode`, whatever the umask.
 * The caller must create the parent directory first.
 */
export function writeFileExactModeAtomicSync(path: string, contents: string, mode: number): void {
  writeFileViaAtomicPublishSync(path, contents, renameSync, { mode, exactMode: true });
}
