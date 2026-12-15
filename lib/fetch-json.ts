/**
 * Pi Web 路由返回的 JSON。若路由返回了 `error` 字段或状态非 OK，则抛出该错误；
 * 响应体不是 JSON（例如代理返回的 HTML 错误页）时抛 `HTTP <status>`，
 * 避免调用方直接展示 JSON 解析器的报错。
 */
export async function readJsonOrThrow<T>(response: Pick<Response, "ok" | "status" | "json">): Promise<T> {
  const data = await readJsonBody<unknown>(response);
  const error = data !== null && typeof data === "object" ? (data as { error?: unknown }).error : undefined;
  if (typeof error === "string" && error) throw new Error(error);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return data as T;
}

/**
 * 读取路由响应体（无论状态码），供调用方自行读取失败时的业务字段。
 * 响应体不是 JSON（代理返回的 HTML 错误页等）时抛 `HTTP <status>`，
 * 而不是 JSON 解析器的报错。
 */
export async function readJsonBody<T>(response: Pick<Response, "status" | "json">): Promise<T> {
  try {
    return await response.json() as T;
  } catch (cause) {
    // 只有非 JSON 响应体才转换成 HTTP 状态：abort 或连接中断保留自己的错误，
    // 调用方仍能识别 AbortError。
    if (!(cause instanceof SyntaxError)) throw cause;
    throw new Error(`HTTP ${response.status}`);
  }
}
