import { NextResponse } from "next/server";
import { createHash } from "node:crypto";
import { provisionTeam } from "@/lib/team-runtime";
import { listTeamsAsync, readTeamSummaryResponse } from "@/lib/teams";
import { isThinkingLevel } from "@/lib/thinking-levels";
import { isTeamMemberToolPreset } from "@/lib/team-types";

export async function GET(req: Request) {
  try {
    const summary = new URL(req.url).searchParams.get("summary") === "1";
    const snapshot = summary ? await readTeamSummaryResponse() : null;
    const payload = snapshot?.payload ?? JSON.stringify({ teams: await listTeamsAsync() });
    const etag = snapshot?.etag ?? ('"' + createHash("sha256").update(payload).digest("base64url") + '"');
    const headers = { "Cache-Control": "no-store", ETag: etag };
    if (req.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers });
    return new Response(payload, { headers: { ...headers, "Content-Type": "application/json; charset=utf-8" } });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : String(error) },
      { status: 500 },
    );
  }
}

export async function POST(req: Request) {
  try {
    const body = await req.json() as {
      name?: unknown;
      prompt?: unknown;
      cwd?: unknown;
      leaderName?: unknown;
      leaderTitle?: unknown;
      leaderPrompt?: unknown;
      provider?: unknown;
      modelId?: unknown;
      thinkingLevel?: unknown;
      tools?: unknown;
    };
    if (typeof body.name !== "string" || !body.name.trim()) {
      return NextResponse.json({ error: "团队名不能为空" }, { status: 400 });
    }
    if (typeof body.cwd !== "string" || !body.cwd.trim()) {
      return NextResponse.json({ error: "工作目录不能为空" }, { status: 400 });
    }
    const provider = typeof body.provider === "string" && body.provider.trim() ? body.provider.trim() : undefined;
    const modelId = typeof body.modelId === "string" && body.modelId.trim() ? body.modelId.trim() : undefined;
    if ((provider && !modelId) || (!provider && modelId)) {
      return NextResponse.json({ error: "provider 和 modelId 必须同时提供" }, { status: 400 });
    }
    const thinkingLevel = body.thinkingLevel !== undefined && body.thinkingLevel !== "" && body.thinkingLevel !== "auto"
      ? (isThinkingLevel(body.thinkingLevel) ? body.thinkingLevel : null)
      : undefined;
    if (thinkingLevel === null) {
      return NextResponse.json({ error: `无效的思考强度: ${String(body.thinkingLevel)}` }, { status: 400 });
    }
    // 不传 / 空串表示不改；"configured" 会原样传下去，重建团队时它才是「明确要求跟随 settings.json」。
    const tools = body.tools === undefined || body.tools === ""
      ? undefined
      : (isTeamMemberToolPreset(body.tools) ? body.tools : null);
    if (tools === null) {
      return NextResponse.json({ error: `无效的工具档位: ${String(body.tools)}` }, { status: 400 });
    }

    const team = await provisionTeam({
      name: body.name,
      prompt: typeof body.prompt === "string" ? body.prompt : undefined,
      cwd: body.cwd,
      leaderName: typeof body.leaderName === "string" ? body.leaderName : undefined,
      leaderTitle: typeof body.leaderTitle === "string" ? body.leaderTitle : undefined,
      leaderPrompt: typeof body.leaderPrompt === "string" ? body.leaderPrompt : undefined,
      ...(provider && modelId ? { model: { provider, modelId } } : {}),
      ...(thinkingLevel ? { thinkingLevel } : {}),
      ...(tools ? { tools } : {}),
    });
    return NextResponse.json({ team }, { status: 201 });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : String(error) },
      { status: 400 },
    );
  }
}
