import fs from "fs";
import { withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { FileManageError, resolveManagedEntry } from "./file-manage";
import { replaceFileContentsSync } from "./file-upload";
import { encodeEditedText, MAX_TEXT_EDIT_REQUEST_BYTES, sha256Hex, TextEditError } from "./text-edit";

const SHA256_HEX = /^[0-9a-f]{64}$/;
// 一个 `base` 能描述的最大文件：一次保存写出的文本把每个 LF 扩成 CRLF 后的字节数。
// 编辑器自身最多读取 256 KiB。
const MAX_BASE_FILE_BYTES = 2 * MAX_TEXT_EDIT_REQUEST_BYTES;

/** 编辑器读取后文件发生了变化（`base` 不再匹配）。 */
export class TextEditConflictError extends TextEditError {
  constructor() {
    super(409, "The file changed on disk");
  }
}

function editableEntry(target: string, allowedRoots: Set<string>): { path: string; size: number } {
  // 复用资源管理器的条目检查：限制在允许根内、真实父目录中的名称、
  // 拒绝 .git 与 NTFS 数据流；lstat 使符号链接本身不算普通文件。
  const entry = resolveManagedEntry(target, allowedRoots);
  if (!entry.stat.isFile()) throw new FileManageError(400, "Not a file");
  return { path: entry.path, size: entry.stat.size };
}

/** 一次保存允许替换的受管普通文件；不满足时抛出对应错误。 */
export function resolveEditableFile(target: string, allowedRoots: Set<string>): string {
  return editableEntry(target, allowedRoots).path;
}

/**
 * 重新授权 `target`，要求它仍指向之前的同一个真实文件，并返回其字节——
 * 前提是这些字节仍可能等于编辑器读取时的内容。解析后的路径是字符串：
 * 等待期间某一级目录可能被替换成链接，从而让读取或写入落到别处，
 * 因此每次读取/写入前都要重新检查。这里保持同步，确保检查与受保护步骤之间
 * 没有事件循环让步。大于任何 `base` 能描述的文件直接按冲突拒绝，不读入内存。
 */
function readSameEditableFile(target: string, allowedRoots: Set<string>, filePath: string): Buffer {
  const entry = editableEntry(target, allowedRoots);
  if (entry.path !== filePath || entry.size > MAX_BASE_FILE_BYTES) throw new TextEditConflictError();
  return fs.readFileSync(filePath);
}

/**
 * 用编辑后的 `text` 替换已有文本文件（ADR 0009）。`base` 是编辑器起始字节的哈希；
 * 磁盘文件不再具有这些字节时保持原样。检查与写入在 pi 的按文件 mutation 队列中执行，
 * 因此本进程内 agent 的 `edit`/`write` 无法插到两者之间。进入队列后重新授权并读取文件，
 * 随后同步完成暂存与改名，使写入落在授权检查看到的目录里；改名之前再检查一次路径与哈希，
 * 防止其他进程的并发修改。只允许替换：缺失路径、目录或链接一律拒绝。
 */
export async function writeEditedTextFile(
  target: string,
  text: unknown,
  base: unknown,
  allowedRoots: Set<string>,
): Promise<{ sha256: string }> {
  if (typeof text !== "string") throw new TextEditError(400, "text must be a string");
  if (typeof base !== "string" || !SHA256_HEX.test(base)) throw new TextEditError(400, "base must be a SHA-256 hash");
  const filePath = resolveEditableFile(target, allowedRoots);
  return withFileMutationQueue(filePath, async () => {
    // 从这里到 rename 之间没有任何 await：暂存目录、暂存文件与改名
    // 全部落在这次授权检查看到的目录中。
    const current = readSameEditableFile(target, allowedRoots, filePath);
    if (sha256Hex(current) !== base) throw new TextEditConflictError();
    const bytes = encodeEditedText(text, current);
    replaceFileContentsSync(filePath, bytes, () => {
      // 到这里之后只有其他进程可能改动文件；改名之前再核对一次哈希。
      if (sha256Hex(readSameEditableFile(target, allowedRoots, filePath)) !== base) throw new TextEditConflictError();
    });
    return { sha256: sha256Hex(bytes) };
  });
}
