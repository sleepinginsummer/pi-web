import { randomUUID } from "crypto";
import { execFile } from "child_process";
import { createReadStream, existsSync } from "fs";
import { mkdtemp, rm, stat } from "fs/promises";
import { tmpdir } from "os";
import { basename, dirname, join } from "path";
import { promisify } from "util";
import { fileURLToPath, pathToFileURL } from "url";
import { Readable } from "node:stream";
import { NextResponse } from "next/server";
import { resolveSessionPath } from "@/lib/session-reader";
import { contentDisposition } from "@/lib/content-disposition";

const execFileAsync = promisify(execFile);

export const runtime = "nodejs";

type PiCodingAgentModule = {
  getPackageDir: () => string;
};

type ExportHtmlModule = {
  exportFromFile: (inputPath: string, outputPath: string) => Promise<string>;
};

async function getPiPackageDir(): Promise<string | null> {
  try {
    const { getPackageDir } = (await import("@earendil-works/pi-coding-agent")) as PiCodingAgentModule;
    return getPackageDir();
  } catch {
    return null;
  }
}

async function getPiCliPath(): Promise<string | null> {
  const candidates = new Set<string>();
  const packageDir = await getPiPackageDir();

  if (packageDir) {
    candidates.add(join(packageDir, "dist", "cli.js"));
  }

  try {
    const resolver = (import.meta as ImportMeta & {
      resolve?: (specifier: string) => string | Promise<string>;
    }).resolve;
    if (typeof resolver === "function") {
      const indexUrl = await resolver("@earendil-works/pi-coding-agent");
      candidates.add(join(dirname(fileURLToPath(indexUrl)), "cli.js"));
    }
  } catch {
    // Next.js production bundles can strip import.meta.resolve.
  }

  candidates.add(
    join(
      process.cwd(),
      "node_modules",
      "@earendil-works",
      "pi-coding-agent",
      "dist",
      "cli.js"
    )
  );

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

async function exportSession(filePath: string, outputPath: string): Promise<void> {
  const cliPath = await getPiCliPath();
  if (cliPath) {
    await execFileAsync(process.execPath, [cliPath, "--export", filePath, outputPath], {
      cwd: process.cwd(),
      timeout: 30_000,
      env: {
        ...process.env,
        PI_OFFLINE: "1",
        PI_SKIP_VERSION_CHECK: "1",
      },
      maxBuffer: 1024 * 1024,
    });
    return;
  }

  const packageDir = await getPiPackageDir();
  if (!packageDir) throw new Error("pi CLI not found");

  const exporterUrl = pathToFileURL(join(packageDir, "dist", "core", "export-html", "index.js")).href;
  // The specifier is a runtime file URL, so webpack cannot analyze it and warns
  // "Critical dependency: the request of a dependency is an expression" (a
  // static context module that could never match). The target always exists on
  // disk at run time, so keep this import native for Node instead of bundling.
  const { exportFromFile } = (await import(/* webpackIgnore: true */ exporterUrl)) as ExportHtmlModule;
  await exportFromFile(filePath, outputPath);
}

export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const inline = new URL(req.url).searchParams.get("inline") === "1";

  try {
    const filePath = await resolveSessionPath(id);
    if (!filePath) {
      return NextResponse.json({ error: "Session not found" }, { status: 404 });
    }

    // Per-request private directory. A fixed /tmp/pi-web-export is created by
    // whichever OS user runs the first WebUI process; other users on the same
    // host then cannot write into it and history export fails.
    const tempDir = await mkdtemp(join(tmpdir(), "pi-web-export-"));
    const sessionBase = basename(filePath, ".jsonl");
    const fileName = `pi-session-${sessionBase}.html`;
    const outputPath = join(tempDir, `${randomUUID()}.html`);
    // 一份大会话的导出 HTML 可能几十 MB：整份读进堆内存既占峰值也卡住事件循环，
    // 所以导出完直接流式返还，流结束（或被客户端取消）后再删临时目录。
    // close 与 error 可能先后触发（取消时两者都会来），cleaned 守卫保证只删一次；
    // 删除本身走异步 rm，不在响应路径上同步阻塞。
    let tempDirRemoved = false;
    const removeTempDir = () => {
      if (tempDirRemoved) return;
      tempDirRemoved = true;
      void rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    };

    try {
      await exportSession(filePath, outputPath);
    } catch (error) {
      removeTempDir();
      throw error;
    }

    let size: number;
    try {
      size = (await stat(outputPath)).size;
    } catch (error) {
      removeTempDir();
      throw error;
    }
    const fileStream = createReadStream(outputPath);
    // 'close' 在正常读完与 destroy（客户端取消）时都会触发；和 error 一起都指向
    // 同一个幂等清理。
    fileStream.once("close", removeTempDir);
    fileStream.once("error", removeTempDir);
    return new Response(Readable.toWeb(fileStream) as ReadableStream<Uint8Array>, {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Length": String(size),
        "Content-Disposition": contentDisposition(inline ? "inline" : "attachment", fileName, "session.html"),
        "Cache-Control": "no-cache",
        "Content-Security-Policy": "frame-ancestors 'none'",
        "X-Content-Type-Options": "nosniff",
        "X-Frame-Options": "DENY",
      },
    });
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
