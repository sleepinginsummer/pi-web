export const SIGNED_OUT_CODE = "signed_out";

// 反向代理也可能返回 401，只有 Pi Web 自己声明登录失效才跳转。
export async function isSignedOutResponse(response: Response): Promise<boolean> {
  if (response.status !== 401) return false;
  const body = await response.clone().json().catch(() => null) as { code?: unknown } | null;
  return body?.code === SIGNED_OUT_CODE;
}

export function loginUrlFor({ pathname, search }: Pick<Location, "pathname" | "search">): string {
  return pathname === "/" && !search ? "/login" : `/login?next=${encodeURIComponent(pathname + search)}`;
}

export function getSafeInternalPath(value: string | null): string {
  if (!value || !value.startsWith("/") || value.startsWith("//")) return "/";
  try {
    const target = new URL(value, "http://localhost");
    if (target.origin !== "http://localhost") return "/";
    if (target.pathname === "/login") return "/";
    return `${target.pathname}${target.search}${target.hash}`;
  } catch {
    return "/";
  }
}
