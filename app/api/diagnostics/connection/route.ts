import { NextResponse } from "next/server";
import { describeStreamClient } from "@/lib/stream-client";

/** 只接受固定字段，浏览器上报不能把任意正文或凭据写进日志。 */
export async function POST(req: Request): Promise<Response> {
  const text = await req.text();
  if (Buffer.byteLength(text) > 2_048) return new Response(null, { status: 413 });
  let body: Record<string, unknown>;
  try { body = JSON.parse(text); } catch { return new Response(null, { status: 400 }); }
  if (!body || typeof body !== "object"
    || typeof body.sessionId !== "string" || !/^[a-f0-9-]{36}$/i.test(body.sessionId)
    || typeof body.pageId !== "string" || !/^[a-z0-9-]{1,64}$/i.test(body.pageId)
    || !["connected", "timeout", "closed", "startup_error"].includes(body.outcome as string)
    || typeof body.startedAt !== "number" || !Number.isFinite(body.startedAt) || body.startedAt < 0
    || typeof body.elapsedMs !== "number" || !Number.isFinite(body.elapsedMs) || body.elapsedMs < 0 || body.elapsedMs > 86_400_000
    || ![0, 1, 2].includes(body.readyState as number)
    || !["broker", "direct", "closed", "unknown"].includes(body.transport as string)
    || !["visible", "hidden"].includes(body.visibility as string)
    || typeof body.online !== "boolean" || typeof body.sharedWorkerSupported !== "boolean") {
    return new Response(null, { status: 400 });
  }
  console.info("[pi-web] event_connection_client " + JSON.stringify({
    at: new Date().toISOString(), sessionId: body.sessionId, pageId: body.pageId,
    startedAt: body.startedAt, elapsedMs: body.elapsedMs, outcome: body.outcome,
    readyState: body.readyState, transport: body.transport, visibility: body.visibility, online: body.online,
    sharedWorkerSupported: body.sharedWorkerSupported, ...describeStreamClient(req.headers),
  }));
  return NextResponse.json({ success: true });
}
