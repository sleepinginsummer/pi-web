import { isRecord } from "./is-record";
import { MAX_TOOL_RESULT_IMAGE_BYTES, TOOL_RESULT_IMAGE_MIMES } from "./tool-result-images";

export interface LiveImageEntryReader {
  getLeafId(): string | null;
  getEntry(id: string): unknown;
}

function image(block: unknown) {
  if (!isRecord(block) || block.type !== "image") return null;
  const source = isRecord(block.source) && block.source.type === "base64" ? block.source : null;
  const data = source ? source.data : block.data;
  const mime = source ? source.media_type : block.mimeType;
  if (typeof data !== "string" || typeof mime !== "string" || !TOOL_RESULT_IMAGE_MIMES.has(mime)) return null;
  const bytes = data.length / 4 * 3 - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0);
  return bytes > 0 && bytes <= MAX_TOOL_RESULT_IMAGE_BYTES && data.length % 4 === 0 ? { data, mime } : null;
}

export function hasLiveImages(message: unknown): boolean {
  return isRecord(message) && (message.role === "user" || message.role === "toolResult")
    && Array.isArray(message.content) && message.content.some((block) => image(block) !== null);
}

/** Called after pi's synchronous append. Tool results are copied at persistence,
 * so check the stored bytes and index as well as the message identity. A missed
 * append, unknown shape or older wrapper always keeps the inline image. */
export function deferLiveImages(message: unknown, sessionId: string, reader?: LiveImageEntryReader): unknown {
  if (!reader || !isRecord(message) || !Array.isArray(message.content)) return message;
  try {
    let id = reader.getLeafId();
    for (let i = 0; id && i < 16; i++) {
      const entry = reader.getEntry(id);
      if (!isRecord(entry)) break;
      if (entry.type === "message") {
        const stored = entry.message;
        if (!isRecord(stored) || stored.role !== message.role || !Array.isArray(stored.content)) break;
        if (stored !== message && !(message.role === "toolResult" && typeof message.toolCallId === "string"
          && stored.toolCallId === message.toolCallId && stored.timestamp === message.timestamp)) break;
        const blocks = stored.content;
        const base = `/api/sessions/${encodeURIComponent(sessionId)}/entries/${encodeURIComponent(id)}/tool-result-image`;
        const content = message.content.map((block, index) => {
          const live = image(block);
          if (!live) return block;
          const saved = image(blocks[index]);
          if (saved?.mime !== live.mime || saved.data !== live.data || !/^[A-Za-z0-9+/]*={0,2}$/.test(live.data)) return block;
          return { type: "image", source: { type: "url", media_type: live.mime, url: `${base}?blockIndex=${index}` } };
        });
        return { ...message, content };
      }
      id = typeof entry.parentId === "string" ? entry.parentId : null;
    }
  } catch { /* Session closed during delivery. Keep the original. */ }
  return message;
}
