import { getRpcSession } from "@/lib/rpc-manager";
import { getLiveSubagentPreview } from "@/lib/subagent-runtime";
import { MAX_SESSION_STATS_IDS } from "@/lib/session-stats";
import type { SubagentPreview } from "@/lib/subagent-progress-preview";

// A running child may disappear between the running snapshot and this poll. Never reopen it.
export async function POST(request: Request) {
  const pairs: unknown = await request.json().catch(() => null);
  if (!Array.isArray(pairs) || pairs.length > MAX_SESSION_STATS_IDS || pairs.some((pair) =>
    !Array.isArray(pair) || pair.length !== 2 || pair.some((id) => typeof id !== "string" || !id))) {
    return Response.json({ error: "Expected child and parent session ID pairs" }, { status: 400 });
  }
  const progress: Record<string, SubagentPreview> = Object.create(null);
  for (const [id, parentId] of pairs) {
    const preview = getLiveSubagentPreview(id, parentId, getRpcSession(id)?.getActiveTools?.() ?? []);
    if (preview) progress[id] = preview;
  }
  return Response.json({ progress }, { headers: { "Cache-Control": "no-store" } });
}
