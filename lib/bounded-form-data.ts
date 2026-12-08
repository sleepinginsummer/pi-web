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
