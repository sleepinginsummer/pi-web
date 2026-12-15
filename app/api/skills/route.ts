import { NextResponse } from "next/server";
import { readFile, stat, writeFile } from "fs/promises";
import type { SkillInfo, SkillToggleResult } from "@/lib/api-types";
import { loadSkillsWithInstallInfo } from "@/lib/skills-service";
import { setDisableModelInvocation } from "@/lib/skill-frontmatter";
import { cwdAccessRefusal } from "@/lib/file-access";
import { errorCode, errorMessage } from "@/lib/errors";

export const dynamic = "force-dynamic";

// GET /api/skills?cwd=<path>
// Uses DefaultResourceLoader (same logic as AgentSession startup) so settings.json
// skill paths, package skills, and .agents/skills directories are all included.
export async function GET(req: Request) {
  const { searchParams } = new URL(req.url);
  const cwd = searchParams.get("cwd") ?? "";

  try {
    const refused = await cwdAccessRefusal(cwd);
    if (refused) return refused;
    return NextResponse.json(await loadSkillsWithInstallInfo(cwd));
  } catch (e) {
    return NextResponse.json({ error: String(e) }, { status: 500 });
  }
}

type ToggleRefusal = Omit<SkillToggleResult, "filePath"> & { status: number; error: string };

const READ_ONLY_CODES = new Set(["EACCES", "EPERM", "EROFS"]);

/** 编辑加载器列出的某个技能文件；拒绝时返回状态与原因。 */
async function toggleSkillFile(
  filePath: string,
  disableModelInvocation: boolean,
  skills: SkillInfo[],
): Promise<ToggleRefusal | null> {
  // 以资源加载器列出的技能为准，和 /api/skills/content 一致：只有加载器为当前 cwd
  // 加载的技能文件才能修改，无论符号链接指向哪个目录（链接目录或链接文件都一样），
  // 写入落在 pi 读取技能的同一个文件上。这样的文件以带 description 的 frontmatter
  // 开头，这里只改写其中一个键；auth.json、settings.json 或技能目录旁的普通 Markdown
  // 不在列表里，不会被误写 frontmatter。
  if (!skills.some((item) => item.filePath === filePath)) {
    return { status: 404, error: "Skill not found" };
  }
  // 先确认路径仍然存在，再读取内容，避免把已删除的技能当作可编辑文件。
  try {
    await stat(filePath);
  } catch {
    return { status: 404, error: "Skill not found" };
  }
  const content = await readFile(filePath, "utf8");
  const updated = setDisableModelInvocation(content, disableModelInvocation);
  // 已经是目标状态的技能不改写文件，保持 mtime 不变。
  if (updated === content) return null;
  try {
    await writeFile(filePath, updated, "utf8");
  } catch (e) {
    const code = errorCode(e);
    if (code && READ_ONLY_CODES.has(code)) {
      return { status: 409, error: "Skill file is read-only", code: "read_only" };
    }
    throw e;
  }
  return null;
}

// PATCH /api/skills — toggle disable-model-invocation on SKILL.md files.
// Body: { cwd, filePath, disableModelInvocation } for one skill, or
// { cwd, filePaths, disableModelInvocation } for the panel's "Enable all" /
// "Disable all". `cwd` is the folder the panel lists skills for. A batch edits
// each file on its own and reports every one, so a skill the route refuses
// does not stop the rest.
export async function PATCH(req: Request) {
  try {
    const body = await req.json() as {
      cwd?: unknown;
      filePath?: unknown;
      filePaths?: unknown;
      disableModelInvocation?: unknown;
    };
    const { cwd, filePath, filePaths, disableModelInvocation } = body;
    if (cwd !== undefined && typeof cwd !== "string") {
      return NextResponse.json({ error: "cwd must be a path" }, { status: 400 });
    }
    if (typeof disableModelInvocation !== "boolean") {
      return NextResponse.json({ error: "disableModelInvocation must be a boolean" }, { status: 400 });
    }

    if (filePaths !== undefined) {
      if (!Array.isArray(filePaths) || !filePaths.every((item) => typeof item === "string" && item)) {
        return NextResponse.json({ error: "filePaths must be a list of paths" }, { status: 400 });
      }
      const refusedCwd = await cwdAccessRefusal(cwd);
      if (refusedCwd) return refusedCwd;
      const { skills } = await loadSkillsWithInstallInfo(cwd!);
      const results: SkillToggleResult[] = [];
      for (const target of new Set(filePaths as string[])) {
        try {
          const refused = await toggleSkillFile(target, disableModelInvocation, skills);
          if (!refused) results.push({ filePath: target });
          else if (refused.code) results.push({ filePath: target, error: refused.error, code: refused.code });
          else results.push({ filePath: target, error: refused.error });
        } catch (e) {
          results.push({ filePath: target, error: errorMessage(e) });
        }
      }
      return NextResponse.json({ results });
    }

    if (typeof filePath !== "string" || !filePath) {
      return NextResponse.json({ error: "filePath required" }, { status: 400 });
    }
    const refusedCwd = await cwdAccessRefusal(cwd);
    if (refusedCwd) return refusedCwd;
    const { skills } = await loadSkillsWithInstallInfo(cwd!);
    const refused = await toggleSkillFile(filePath, disableModelInvocation, skills);
    if (refused) {
      const { status, ...answer } = refused;
      return NextResponse.json(answer, { status });
    }
    return NextResponse.json({ success: true });
  } catch (e) {
    return NextResponse.json({ error: String(e) }, { status: 500 });
  }
}
