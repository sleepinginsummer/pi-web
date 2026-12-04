import { NextResponse } from "next/server";
import { jsonError, readMutationBody } from "@/lib/dev-server-api";
import { isRestartRecoveryEnabled, writeRestartRecoveryEnabled } from "@/lib/restart-recovery-settings";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// Settings › General's restart recovery switch. It only decides whether the next
// start wakes interrupted conversations, so it needs no session reload.

export async function GET() {
  return NextResponse.json({ enabled: isRestartRecoveryEnabled() });
}

export async function PUT(req: Request) {
  const body = await readMutationBody(req);
  if (body instanceof NextResponse) return body;
  if (typeof body.enabled !== "boolean") return jsonError(400, "enabled must be a boolean");
  try {
    return NextResponse.json({ enabled: writeRestartRecoveryEnabled(body.enabled) });
  } catch (error) {
    return jsonError(500, error instanceof Error ? error.message : String(error));
  }
}
