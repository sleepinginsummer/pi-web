/** 侧栏、批量归档和侧聊共用同一删除接口。请求中断时结果未知，不能自动重发。 */
import { withRequestDeadline } from "./request-deadline";

export type SessionDeleteMode = "archive" | "permanent";

export async function requestSessionDelete(id: string, mode: SessionDeleteMode = "archive") {
  const query = mode === "permanent" ? "?mode=permanent" : "";
  return withRequestDeadline(45_000, async (signal) => {
    const response = await fetch(`/api/sessions/${encodeURIComponent(id)}${query}`, {
      method: "DELETE", cache: "no-store", signal,
    });
    if (response.ok) return null;
    const data = await response.json().catch(() => null) as { error?: string } | null;
    return { status: response.status, error: data?.error ?? `HTTP ${response.status}` };
  });
}
