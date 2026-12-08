import { readFileSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { serveStatic } from "next/dist/server/serve-static";

const STATIC_PREFIX = "/_next/static/";
let cachedManifest: { root: string; files: Set<string> } | undefined;

/** 尊重客户端的禁用与权重；其余请求继续使用 Next 原有传输。 */
export function prefersBrotli(acceptEncoding: string | null): boolean {
  if (!acceptEncoding) return false;
  const weights = new Map<string, number>();
  for (const part of acceptEncoding.split(",")) {
    const [name, ...parameters] = part.trim().toLowerCase().split(";").map((value) => value.trim());
    let quality = 1;
    if (parameters.length > 1) return false;
    for (const parameter of parameters) {
      const match = /^\s*q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?)\s*$/.exec(parameter);
      if (!match) return false;
      quality = Number(match[1]);
    }
    if (!name || weights.has(name)) return false;
    weights.set(name, quality);
  }
  const brotli = weights.get("br") ?? weights.get("*") ?? 0;
  const gzip = weights.get("gzip") ?? weights.get("*") ?? 0;
  const deflate = weights.get("deflate") ?? weights.get("*") ?? 0;
  const identity = weights.get("identity");
  return brotli > 0 && brotli >= gzip && brotli >= deflate && (identity === undefined || brotli >= identity);
}

function precompressedFiles(root: string): Set<string> {
  if (cachedManifest?.root === root) return cachedManifest.files;
  const files = new Set<string>();
  try {
    const manifest = JSON.parse(readFileSync(join(root, ".next", "brotli-manifest.json"), "utf8")) as { format?: unknown; files?: unknown };
    if (manifest.format !== 1 || !Array.isArray(manifest.files)) throw new Error("Brotli manifest format is invalid");
    for (const path of manifest.files) {
      if (typeof path !== "string" || !path.startsWith(STATIC_PREFIX) || !/\.(?:js|css)$/.test(path)
        || path.includes("..") || path.includes("\\") || path.includes("%")) throw new Error("Brotli manifest contains an invalid asset path");
      files.add(path);
    }
  } catch (error) {
    files.clear();
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn("[pi-web] 无法读取 Brotli 静态资源清单，保留 Next 原有传输", error);
  }
  cachedManifest = { root, files };
  return files;
}

/** 必须在原生 HTTP 边界执行；Next 的 Proxy/Response 适配器会过滤压缩响应头。 */
export async function serveStaticBrotli(request: IncomingMessage, response: ServerResponse, root: string): Promise<boolean> {
  if (process.env.NODE_ENV !== "production" || !["GET", "HEAD"].includes(request.method ?? "")
    || request.headers.range || !prefersBrotli(request.headers["accept-encoding"] ?? null)) return false;
  const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
  if (!precompressedFiles(root).has(pathname)) return false;
  const staticRoot = join(root, ".next", "static");
  const asset = pathname.slice(STATIC_PREFIX.length) + ".br";
  try {
    if (!statSync(join(staticRoot, asset)).isFile()) return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    console.warn("[pi-web] Brotli 构建副本缺失", { asset: pathname });
    precompressedFiles(root).delete(pathname);
    return false;
  }
  response.setHeader("Content-Encoding", "br");
  response.setHeader("Content-Type", pathname.endsWith(".css") ? "text/css; charset=utf-8" : "application/javascript; charset=utf-8");
  response.setHeader("Vary", "Accept-Encoding");
  // 复用当前锁定 Next 版本的静态传输器，保持 ETag、HEAD、304 与条件请求语义。
  await serveStatic(request, response, asset, { root: staticRoot, immutable: true, maxAge: 31536000000 });
  return true;
}
