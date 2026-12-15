import { NextRequest, NextResponse } from "next/server";
import { isWindowsAbsolutePath } from "@/lib/paths";
import { listAtPath } from "@/lib/path-listing";

const MAX_PATH_LENGTH = 500;
/** 输入中的前缀可能还没指向一个存在的目录；查不到条目不算错误。 */
const UNLISTABLE_CODE = new Set(["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ELOOP", "ENAMETOOLONG"]);

// GET /api/file-index/browse?cwd=/abs/path&path=../other/src
// 项目索引只包含 cwd 内的文件；这个接口为 @ 菜单按需列出 cwd 外的某个目录，
// 返回输入前缀下的文件和文件夹名，最多 PATH_LISTING_LIMIT 条（truncated 标记被截断）。
// 读取其中文件仍要经过 /api/files 及其允许根校验。与目录选择器的 /api/cwd/browse 一样，
// 它只列出用户显式输入的可读目录，不加载白名单——菜单不会自己乱逛——但这里同时列出文件。
export async function GET(req: NextRequest) {
  const cwd = req.nextUrl.searchParams.get("cwd") ?? "";
  if (!cwd || (!cwd.startsWith("/") && !isWindowsAbsolutePath(cwd))) {
    return NextResponse.json({ error: "cwd must be an absolute path" }, { status: 400 });
  }
  const raw = req.nextUrl.searchParams.get("path") ?? "";
  if (!raw) {
    return NextResponse.json({ error: "path is required" }, { status: 400 });
  }
  // 过长路径直接拒绝而不是截断：截断后的路径和用户输入的不是同一个目录。
  if (raw.length > MAX_PATH_LENGTH) {
    return NextResponse.json({ error: "path is too long" }, { status: 400 });
  }

  try {
    return NextResponse.json(await listAtPath(cwd, raw));
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
    if (UNLISTABLE_CODE.has(code)) return NextResponse.json({ entries: [], truncated: false });
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
