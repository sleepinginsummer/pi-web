// @ token 的显式路径语法：判断哪些 token 列目录而不是过滤项目索引，
// 以及如何把这类 token 拆成统一显示前缀和正在输入的最后一段。
// 这里是不依赖 Node 的纯字符串逻辑，输入框与服务端 lib/path-listing.ts 共用同一套拆法。

const WINDOWS_ABSOLUTE_RE = /^[a-zA-Z]:[\\/]/;
const UNC_RE = /^\\\\/;
const DOT_SEGMENT_RE = /(?:^|\/)\.\.?(?:\/|$)/;

/** `C:\`、`C:/`、`\\host\share`：只有 Windows 风格路径里反斜杠才是分隔符。 */
export function isWindowsPathSyntax(value: string): boolean {
  return WINDOWS_ABSOLUTE_RE.test(value) || UNC_RE.test(value);
}

/**
 * 判断 @ token 是否显式指向文件系统路径，需要按目录列出来，而不是拿它过滤项目索引：
 * 从根目录、主目录开始，或带有显式 `.`/`..` 段。这样的 token 表达“就按磁盘上的这个目录”，
 * 和 pi TUI 的列法一致，所以 `./src/` 显示磁盘上的 src，而 `src/` 仍查项目索引。
 * 反斜杠只在 Windows 风格路径里作为分隔符，其他平台上的 `..\x` 只是一个文件名。
 */
export function isOutsideCwdPathQuery(query: string): boolean {
  if (query === "~" || query.startsWith("~/")) return true;
  if (query.startsWith("/") || isWindowsPathSyntax(query)) return true;
  return DOT_SEGMENT_RE.test(query);
}

/** 返回最后一个路径分隔符位置；反斜杠只在 Windows 风格路径里算分隔符。 */
export function lastPathSeparator(value: string): number {
  const slash = value.lastIndexOf("/");
  return isWindowsPathSyntax(value) ? Math.max(slash, value.lastIndexOf("\\")) : slash;
}

export interface AtPathPrefix {
  /** 补全项统一展示在哪个前缀下，包含末尾分隔符。 */
  displayBase: string;
  /** 最后一段已经输入的部分。 */
  namePrefix: string;
}

/**
 * 把输入的 @ 路径拆成展示前缀和最后一段已输入内容：`~/Dev/ap` 在 `~/Dev/` 下显示以 `ap` 开头的项。
 * `~`、`.`、`..` 本身就是一个目录。没有目录部分的 token（如 `src`）返回 null，交给项目索引过滤。
 */
export function splitAtPath(raw: string): AtPathPrefix | null {
  if (raw === "~") return { displayBase: "~/", namePrefix: "" };
  if (raw === ".") return { displayBase: "./", namePrefix: "" };
  if (raw === "..") return { displayBase: "../", namePrefix: "" };

  const separator = lastPathSeparator(raw);
  if (separator < 0) return null;
  return { displayBase: raw.slice(0, separator + 1), namePrefix: raw.slice(separator + 1) };
}
