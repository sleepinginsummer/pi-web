import fs from "fs";
import path from "path";

export const UPLOAD_CONFLICT_STRATEGIES = ["error", "overwrite", "skip", "rename"] as const;
export type UploadConflictStrategy = typeof UPLOAD_CONFLICT_STRATEGIES[number];

const UPLOAD_CONFLICT_STRATEGY_SET = new Set<string>(UPLOAD_CONFLICT_STRATEGIES);

export interface UploadTargetInspection {
  conflicts: string[];
  nonReplaceable: string[];
}

export function parseUploadConflictStrategy(value: string | null): UploadConflictStrategy | null {
  const candidate = value ?? "error";
  return UPLOAD_CONFLICT_STRATEGY_SET.has(candidate)
    ? candidate as UploadConflictStrategy
    : null;
}

/**
 * `.git` 永远不会被列出，所以资源管理器不会显示它或其内部内容。
 * 按 Git 自己的 `is_ntfs_dotgit()` 逻辑在所有平台匹配：大小写不敏感磁盘和
 * NTFS 会把 `.GIT`、`.git.`、`.git::$INDEX_ALLOCATION`（冒号后的数据流）
 * 以及 8.3 短名 `GIT~1` 当作同一个目录。
 */
export function isGitName(name: string): boolean {
  return /^(?:\.git|git~1)[. ]*(?::|$)/i.test(name);
}

function invalidNameError(name: string): string | null {
  if (!name || name === "." || name === ".." || name.includes("\0")) {
    return `Invalid file name: ${name || "(empty)"}`;
  }
  return null;
}

export function validateUploadFileNames(fileNames: string[]): string | null {
  if (fileNames.length === 0) return "No files selected";

  const seen = new Set<string>();
  for (const fileName of fileNames) {
    const invalid = invalidNameError(fileName);
    if (invalid) return invalid;
    if (fileName.includes("/") || fileName.includes("\\") || path.basename(fileName) !== fileName) {
      return `File names must not contain a path: ${fileName}`;
    }
    // Windows 上冒号用于引入 NTFS 数据流（如 `file:stream`），不能作为文件名。
    if (process.platform === "win32" && fileName.includes(":")) {
      return `Invalid file name: ${fileName}`;
    }
    if (seen.has(fileName)) return `Duplicate file name in upload: ${fileName}`;
    seen.add(fileName);
  }

  return null;
}

/**
 * Checks each file's path inside the upload folder: relative, `/`-separated,
 * no empty, `.` or `..` segment, no `.git`. A path that is also another one's
 * folder is refused, since one of the two could never be written.
 */
export function validateUploadPaths(paths: string[]): string | null {
  if (paths.length === 0) return "No files selected";

  const seen = new Set<string>();
  const folders = new Set<string>();
  for (const uploadPath of paths) {
    if (uploadPath.startsWith("/") || uploadPath.includes("\\") || path.win32.isAbsolute(uploadPath)) {
      return `Upload paths must be relative: ${uploadPath}`;
    }
    const segments = uploadPath.split("/");
    for (const segment of segments) {
      const invalid = invalidNameError(segment);
      if (invalid) return `${invalid} in ${uploadPath || "(empty)"}`;
      if (isGitName(segment)) return `Cannot upload into .git: ${uploadPath}`;
      // 盘符（`C:`）、NTFS 数据流（`name:stream`）或其它被平台视作路径的名称都拒绝。
      if (path.basename(segment) !== segment || (process.platform === "win32" && segment.includes(":"))) {
        return `Invalid file name: ${segment} in ${uploadPath}`;
      }
    }
    if (seen.has(uploadPath)) return `Duplicate file name in upload: ${uploadPath}`;
    seen.add(uploadPath);
    for (let index = 1; index < segments.length; index += 1) folders.add(segments.slice(0, index).join("/"));
  }
  for (const uploadPath of paths) {
    if (folders.has(uploadPath)) return `${uploadPath} is both a file and a folder in the upload`;
  }

  return null;
}

function lstatOrNull(target: string): fs.Stats | null {
  try {
    return fs.lstatSync(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/**
 * Where a file of the upload goes. Its folders are looked at one segment at
 * a time with `lstat`, so a link on the way is seen and never followed.
 * @returns The destination, or null when a folder on the way is missing (nothing there yet)
 *   or is not a real folder (the write will be refused)
 */
function existingDestination(directory: string, uploadPath: string): string | null {
  const segments = uploadPath.split("/");
  let current = directory;
  for (const segment of segments.slice(0, -1)) {
    current = path.join(current, segment);
    const stat = lstatOrNull(current);
    if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) return null;
  }
  return path.join(current, segments[segments.length - 1]);
}

export function inspectUploadTargets(directory: string, uploadPaths: string[]): UploadTargetInspection {
  const conflicts: string[] = [];
  const nonReplaceable: string[] = [];

  for (const uploadPath of uploadPaths) {
    const destination = existingDestination(directory, uploadPath);
    const stat = destination ? lstatOrNull(destination) : null;
    if (!stat) continue;

    conflicts.push(uploadPath);
    if (!stat.isFile() || stat.isSymbolicLink()) nonReplaceable.push(uploadPath);
  }

  return { conflicts, nonReplaceable };
}

function pathExists(target: string): boolean {
  try {
    fs.lstatSync(target);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/**
 * 浏览器式的重名处理：`report.pdf` 已存在就依次尝试 `report (1).pdf`、`report (2).pdf`。
 * 扩展名跟着保留；`.` 开头（`.gitignore`）或没有扩展名的名字整串当基名。
 * 下载目录里要保留用户原来的文件名，所以用后缀而不是时间戳前缀。
 */
export function uniqueUploadName(directory: string, fileName: string): string {
  if (!pathExists(path.join(directory, fileName))) return fileName;

  const dot = fileName.lastIndexOf(".");
  const base = dot > 0 ? fileName.slice(0, dot) : fileName;
  const extension = dot > 0 ? fileName.slice(dot) : "";
  for (let index = 1; index <= 1000; index += 1) {
    const candidate = `${base} (${index})${extension}`;
    if (!pathExists(path.join(directory, candidate))) return candidate;
  }
  throw new Error(`No free file name left for ${fileName}`);
}

/**
 * Creates the folders of one uploaded file's path inside the upload folder,
 * one segment at a time, and returns the file's destination. A segment that
 * is a file or a link is refused rather than followed, so a link inside the
 * project cannot send the write outside the allowed roots. Synchronous, so
 * nothing runs between a segment's check and the next one.
 */
export function prepareUploadDestination(directory: string, uploadPath: string): string {
  const segments = uploadPath.split("/");
  let current = directory;
  for (let index = 0; index < segments.length - 1; index += 1) {
    current = path.join(current, segments[index]);
    let stat = lstatOrNull(current);
    if (!stat) {
      try {
        fs.mkdirSync(current);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      stat = fs.lstatSync(current);
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new Error(`${segments.slice(0, index + 1).join("/")} is not a folder`);
    }
  }
  return path.join(current, segments[segments.length - 1]);
}

function replaceableMode(stat: fs.Stats): number {
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error("Cannot replace a directory or symbolic link");
  }
  return stat.mode & 0o777;
}

// 在目标文件旁创建私有暂存目录：保证 rename 落在同一文件系统，
// 并在写入失败时也能由我们清理暂存文件。
function stagingDirectoryPrefix(destination: string): string {
  return path.join(path.dirname(destination), ".pi-upload-");
}

/** 先完整写入暂存文件，再用 rename 原子替换旧文件；失败时保留旧文件。 */
export async function replaceFileContents(
  destination: string,
  bytes: Buffer | AsyncIterable<Uint8Array>,
): Promise<void> {
  const mode = replaceableMode(await fs.promises.lstat(destination));
  const stagingDirectory = await fs.promises.mkdtemp(stagingDirectoryPrefix(destination));
  const stagingFile = path.join(stagingDirectory, "upload");
  try {
    await fs.promises.writeFile(stagingFile, bytes, { flag: "wx", mode });
    await fs.promises.chmod(stagingFile, mode);
    // 上传检查之后目标可能已被替换；检查与 rename 同步执行，中间不让出事件循环。
    replaceableMode(fs.lstatSync(destination));
    fs.renameSync(stagingFile, destination);
  } finally {
    await fs.promises.rm(stagingDirectory, { recursive: true, force: true });
  }
}

/** 兼容既有上传调用名；流式写入仍走异步实现，避免大文件阻塞事件循环。 */
export async function replaceUploadFile(
  destination: string,
  bytes: Buffer | AsyncIterable<Uint8Array>,
): Promise<void> {
  await replaceFileContents(destination, bytes);
}

/**
 * `replaceFileContents()` 的同步版本，供文件查看器保存（`lib/text-edit-write.ts`）使用：
 * 调用方刚刚完成授权，因此暂存目录、暂存文件与 rename 全都落在授权检查看到的目录里，
 * 中间没有任何 await。`beforeRename` 可抛错以保持原文件不变。
 * 上传仍使用异步版本：100MB 同步写入会阻塞服务，而一次保存最多几 MB。
 */
export function replaceFileContentsSync(destination: string, bytes: Buffer, beforeRename?: () => void): void {
  const mode = replaceableMode(fs.lstatSync(destination));
  const stagingDirectory = fs.mkdtempSync(stagingDirectoryPrefix(destination));
  const stagingFile = path.join(stagingDirectory, "upload");
  try {
    fs.writeFileSync(stagingFile, bytes, { flag: "wx", mode });
    fs.chmodSync(stagingFile, mode);
    replaceableMode(fs.lstatSync(destination));
    beforeRename?.();
    fs.renameSync(stagingFile, destination);
  } finally {
    fs.rmSync(stagingDirectory, { recursive: true, force: true });
  }
}
