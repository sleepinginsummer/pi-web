import { NextResponse } from "next/server";
import {
  archiveTeamMemberSession,
  removeTeamMemberWithCleanup,
  updateTeamMemberSessionConfig,
  updateTeamMemberWithPrompt,
} from "@/lib/team-runtime";
import { getTeam } from "@/lib/teams";
import { isThinkingLevel } from "@/lib/thinking-levels";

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

    const hasProfilePatch = typeof body.name === "string" || typeof body.title === "string" || typeof body.prompt === "string";
    const hasModelPatch = Boolean((provider && modelId) || thinkingLevel !== undefined);
    let member = getTeam(id)?.members.find((item) => item.id === memberId);
    if (!member) {
      return NextResponse.json({ error: `成员 ${memberId} 不存在` }, { status: 404 });
    }
    if (hasProfilePatch) {
      member = await updateTeamMemberWithPrompt(id, memberId, {
        ...(typeof body.name === "string" ? { name: body.name } : {}),
        ...(typeof body.title === "string" ? { title: body.title } : {}),
        ...(typeof body.prompt === "string" ? { prompt: body.prompt } : {}),
      });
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
    const mode = new URL(req.url).searchParams.get("mode") ?? "remove";
    if (mode !== "remove" && mode !== "archive") {
      return NextResponse.json({ error: `无效的操作模式: ${mode}` }, { status: 400 });
    }
    if (mode === "archive") {
      const result = await archiveTeamMemberSession(id, memberId, { allowLeader: true });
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
