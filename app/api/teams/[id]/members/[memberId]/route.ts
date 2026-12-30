import { NextResponse } from "next/server";
import {
  applyTeamMemberTools,
  archiveTeamMemberSession,
  readTeamMemberToolNames,
  removeTeamMemberWithCleanup,
  restoreTeamMemberToolNames,
  teamMemberToolsStateOf,
  updateTeamMemberSessionConfig,
  updateTeamMemberWithPrompt,
  type TeamMemberToolsApplied,
} from "@/lib/team-runtime";
import { getTeam, validateMemberProfile } from "@/lib/teams";
import { isThinkingLevel } from "@/lib/thinking-levels";
import { isTeamMemberToolPreset, memberToolPreset } from "@/lib/team-types";

export async function PATCH(req: Request, context: { params: Promise<{ id: string; memberId: string }> }) {
  try {
    const { id, memberId } = await context.params;
    const body = await req.json() as {
      name?: unknown;
      title?: unknown;
      prompt?: unknown;
      provider?: unknown;
      modelId?: unknown;
      thinkingLevel?: unknown;
      tools?: unknown;
    };
    const provider = typeof body.provider === "string" ? body.provider.trim() : "";
    const modelId = typeof body.modelId === "string" ? body.modelId.trim() : "";
    if ((provider && !modelId) || (!provider && modelId)) {
      return NextResponse.json({ error: "provider 和 modelId 必须同时提供" }, { status: 400 });
    }
    const thinkingLevel = body.thinkingLevel === undefined
      ? undefined
      : (isThinkingLevel(body.thinkingLevel) ? body.thinkingLevel : null);
    if (thinkingLevel === null) {
      return NextResponse.json({ error: "无效的 thinkingLevel" }, { status: 400 });
    }
    // 不传 / 空串表示不改；"configured" 是明确要求「跟随 settings.json」，会写进团队记录并撤销会话里的钉死。
    const tools = body.tools === undefined || body.tools === ""
      ? undefined
      : (isTeamMemberToolPreset(body.tools) ? body.tools : null);
    if (tools === null) {
      return NextResponse.json({ error: `无效的工具档位: ${String(body.tools)}` }, { status: 400 });
    }

    const hasProfilePatch = typeof body.name === "string" || typeof body.title === "string" || typeof body.prompt === "string";
    const hasModelPatch = Boolean((provider && modelId) || thinkingLevel !== undefined);
    let member = getTeam(id)?.members.find((item) => item.id === memberId);
    if (!member) {
      return NextResponse.json({ error: `成员 ${memberId} 不存在` }, { status: 404 });
    }
    // 资料先校验（不动任何状态）：工具是权限，不能因为名字/职位非法而先放开、再返回 400。
    validateMemberProfile(id, memberId, {
      ...(typeof body.name === "string" ? { name: body.name } : {}),
      ...(typeof body.title === "string" ? { title: body.title } : {}),
      ...(typeof body.prompt === "string" ? { prompt: body.prompt } : {}),
    });

    // 要不要写会话以**会话当前实际选择**为准：团队记录可能因为输入栏改过工具而过期。
    const previousTools = tools !== undefined ? await readTeamMemberToolNames(member.sessionId) : undefined;
    const sessionToolsMatch = tools !== undefined && teamMemberToolsStateOf(previousTools) === tools;
    const recordToolsStale = tools !== undefined && memberToolPreset(member) !== tools;
    let toolsApplied: TeamMemberToolsApplied | undefined;
    if (tools !== undefined && !sessionToolsMatch) {
      toolsApplied = await applyTeamMemberTools(member.sessionId, tools);
    } else if (recordToolsStale) {
      // 会话已经是对的、记录落后：只补记录，不再追加一条同样的名单。
      toolsApplied = "unchanged";
    }
    if (hasProfilePatch || recordToolsStale) {
      try {
        member = await updateTeamMemberWithPrompt(id, memberId, {
          ...(typeof body.name === "string" ? { name: body.name } : {}),
          ...(typeof body.title === "string" ? { title: body.title } : {}),
          ...(typeof body.prompt === "string" ? { prompt: body.prompt } : {}),
          ...(recordToolsStale && tools !== undefined ? { tools } : {}),
        });
      } catch (error) {
        // 锁内复核失败（例如另一个进程同时占了名字）：撤销刚写下的权限，不留下「记录旧、会话新」。
        if (toolsApplied && toolsApplied !== "unchanged") {
          await restoreTeamMemberToolNames(member.sessionId, previousTools);
        }
        throw error;
      }
    }
    const sessionConfig = hasModelPatch
      ? await updateTeamMemberSessionConfig(member.sessionId, {
          ...(provider && modelId ? { model: { provider, modelId } } : {}),
          ...(thinkingLevel ? { thinkingLevel } : {}),
        })
      : undefined;
    return NextResponse.json({
      member,
      ...(sessionConfig ? { sessionConfig } : {}),
      ...(toolsApplied ? { toolsApplied } : {}),
      team: getTeam(id),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return NextResponse.json({ error: message }, { status: message.includes("不存在") ? 404 : 400 });
  }
}

export async function DELETE(req: Request, context: { params: Promise<{ id: string; memberId: string }> }) {
  try {
    const { id, memberId } = await context.params;
    const { searchParams } = new URL(req.url);
    const mode = searchParams.get("mode") ?? "remove";
    if (mode !== "remove" && mode !== "archive" && mode !== "permanent") {
      return NextResponse.json({ error: `无效的操作模式: ${mode}` }, { status: 400 });
    }
    if (mode === "archive" || mode === "permanent") {
      const result = await archiveTeamMemberSession(id, memberId, {
        allowLeader: true, mode, expectedSessionId: searchParams.get("sessionId") ?? undefined,
      });
      return NextResponse.json({
        archived: result.archived,
        archivedSessionId: result.archivedSessionId,
        removed: result.archivedMember,
        ...(result.replacementMember ? { replacementMember: result.replacementMember } : {}),
        team: getTeam(id),
      });
    }
    const removed = await removeTeamMemberWithCleanup(id, memberId);
    return NextResponse.json({ removed, team: getTeam(id) });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return NextResponse.json({ error: message }, { status: message.includes("不存在") ? 404 : 400 });
  }
}
