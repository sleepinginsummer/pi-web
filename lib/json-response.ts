/**
 * 返回 JSON，HTTP 压缩交给 Next.js 统一处理。
 * Next.js 16.4 的发送层会移除路由响应的 Content-Encoding，手工 gzip 会因此被再次压缩，
 * 客户端解压一次后仍拿到 gzip 字节。保留 request 参数，兼容现有调用方。
 */
export function jsonResponse(
  _request: Request,
  data: unknown,
  init: ResponseInit = {},
): Response {
  const headers = new Headers(init.headers);
  headers.set("Content-Type", "application/json; charset=utf-8");
  return new Response(JSON.stringify(data), { ...init, headers });
}
