export class RequestBodyTooLargeError extends Error {
  constructor() {
    super("Request body exceeds the allowed size");
  }
}

function declaredContentLength(request: Request): number | null {
  const value = request.headers.get("content-length");
  if (!value || !/^\d+$/.test(value)) return null;
  const length = Number(value);
  return Number.isSafeInteger(length) ? length : null;
}

/** 同时限制声明长度和真实流量，再交给原生 multipart 解析器，避免额外组装整份 Blob。 */
export async function parseFormDataWithinLimit(request: Request, maxBytes: number): Promise<FormData> {
  const declared = declaredContentLength(request);
  if (declared !== null && declared > maxBytes) throw new RequestBodyTooLargeError();
  if (!request.body) return request.formData();
  let size = 0;
  const bounded = request.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      size += chunk.byteLength;
      if (size > maxBytes) throw new RequestBodyTooLargeError();
      controller.enqueue(chunk);
    },
  }));
  const contentType = request.headers.get("content-type");
  const headers = contentType ? { "content-type": contentType } : undefined;
  return new Response(bounded, { headers }).formData();
}

/**
 * 读取完整请求体字节，声明长度与真实流量都限制在 `maxBytes` 内；
 * 超限时取消尚未读完的流，避免无界缓冲。
 */
export async function readBodyWithinLimit(request: Request, maxBytes: number): Promise<Uint8Array<ArrayBuffer>> {
  const declared = declaredContentLength(request);
  if (declared !== null && declared > maxBytes) throw new RequestBodyTooLargeError();
  if (!request.body) return new Uint8Array(await request.arrayBuffer());

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.byteLength) continue;
      size += value.byteLength;
      if (size > maxBytes) throw new RequestBodyTooLargeError();
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }

  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body as Uint8Array<ArrayBuffer>;
}
