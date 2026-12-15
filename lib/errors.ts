export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A Node.js system error's `code`, such as `ENOENT`. */
export function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

/** 只有本地明确拒绝的请求才沿用状态码。模型服务的 404 不代表会话不存在。 */
export function sessionNotFoundError() {
  return Object.assign(new Error("Session not found"), { status: 404 as const, refusal: true as const });
}

// 路由和会话实例可能来自不同的打包模块，不能用 instanceof 判断。
export function sessionRequestErrorStatus(error: unknown): 404 | 500 {
  const fields = error as { refusal?: unknown; status?: unknown } | null;
  return fields?.refusal === true && fields.status === 404 ? 404 : 500;
}
