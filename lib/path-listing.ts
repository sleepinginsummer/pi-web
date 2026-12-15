import { readdir } from "fs/promises";
import { homedir } from "os";
import path from "path";
import { splitAtPath, type AtPathPrefix } from "./at-path";
import { resolveDirentIsDirectory } from "./file-dirent";
import { filterPathEntries, type FileIndexEntry, type PathListingResponse } from "./file-fuzzy";
import { isAlwaysHiddenEntry } from "./file-tree-visibility";

/** 一次补全列表的上限；输入更窄目录时会继续在服务端过滤。 */
export const PATH_LISTING_LIMIT = 200;

export interface AtPath extends AtPathPrefix {
  /** 实际要列目录的绝对路径。 */
  directory: string;
}

/**
 * 把输入的 @ 路径拆成要列出的目录和最后一段已输入内容：`~/Dev/ap` 列出 ~/Dev 下匹配 `ap` 的项。
 * `~`、`.`、`..` 各自指向一个目录。没有目录部分的 token 返回 null。
 *
 * Windows 风格前缀只在 Windows 上按绝对路径解析；其他平台上它只是 cwd 下的子目录名，
 * 这是实际文件系统的行为。
 */
export function parseAtPath(cwd: string, raw: string): AtPath | null {
  const prefix = splitAtPath(raw);
  if (!prefix) return null;

  const { displayBase, namePrefix } = prefix;
  const directory = displayBase.startsWith("~/")
    ? path.resolve(homedir(), displayBase.slice(2))
    : path.resolve(cwd, displayBase);
  return { displayBase, directory, namePrefix };
}

/**
 * 为 @ 菜单列出一个目录：条目按输入的前缀展示，按最后一段做名称匹配并文件夹优先。
 * 这里只返回名字；真正读取文件仍要经过 /api/files 的允许根校验。
 * `.git` 与 `.DS_Store` 永不列出，其余不额外过滤，因为目录是用户显式输入的，TUI 也是这样列。
 * 上限按匹配结果计数，所以大目录在输入更具体的一段后仍能返回对应行。
 */
export async function listAtPath(cwd: string, raw: string): Promise<PathListingResponse> {
  const atPath = parseAtPath(cwd, raw);
  if (!atPath) return { entries: [], truncated: false };

  const { displayBase, directory, namePrefix } = atPath;
  const dirents = await readdir(directory, { withFileTypes: true });
  const entries: FileIndexEntry[] = [];
  for (const dirent of dirents) {
    if (isAlwaysHiddenEntry(dirent.name)) continue;
    // 指向目录的符号链接按目录列出；坏链接既不是文件也不是目录，跳过。
    const isDir = resolveDirentIsDirectory(dirent, path.join(directory, dirent.name));
    if (isDir === null) continue;
    entries.push({ path: `${displayBase}${dirent.name}`, isDir });
  }
  const matched = filterPathEntries(entries, displayBase, namePrefix);
  return matched.length > PATH_LISTING_LIMIT
    ? { entries: matched.slice(0, PATH_LISTING_LIMIT), truncated: true }
    : { entries: matched, truncated: false };
}
