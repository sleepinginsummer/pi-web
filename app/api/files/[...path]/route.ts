import { NextRequest, NextResponse } from "next/server";
import fs from "fs";
import path from "path";
import { homedir } from "os";
import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import {
  allowFileRoot,
  getAllowedFileRoots,
  isExistingFilePathAllowed,
  isFilePathAllowed,
} from "@/lib/file-access";
import { checkLinkedDirectoryApproval, withOutsideLinkTargets } from "@/lib/linked-directory";
import {
  DOCX_PREVIEW_MAX_BYTES,
  HTML_PREVIEW_MAX_BYTES,
  IMAGE_PREVIEW_MAX_BYTES,
  documentPreviewKind,
  getAudioMime,
  getDocumentMime,
  getInlineFileMime,
  getFileExt,
  getImageMime,
  getVideoMime,
} from "@/lib/file-types";
import { resolveDirentIsDirectory } from "@/lib/file-dirent";
import { getFileTreeHiddenReasons } from "@/lib/file-tree-visibility";
import { isFilePathReferencedBySession } from "@/lib/session-file-references";
import { RAW_FILE_PATH_SEGMENT, hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import {
  inspectUploadTargets,
  parseUploadConflictStrategy,
  prepareUploadDestination,
  replaceUploadFile,
  uniqueUploadName,
  validateUploadPaths,
} from "@/lib/file-upload";
import { parseFormDataWithinLimit, readBodyWithinLimit, RequestBodyTooLargeError } from "@/lib/bounded-form-data";
import { filePathFromApiSegments, samePath } from "@/lib/paths";
import { hasParentDirectorySegment } from "@/lib/path-security";
import { readTextPreviewChunk } from "@/lib/text-preview";
import { getFileWatchVersion } from "@/lib/file-watch-version";
import { injectSandboxedHtmlPolyfill } from "@/lib/html-sandbox-polyfill";
import { getPreviewDocumentRedirect, isRawPreviewCredentialAllowed, rawPreviewFileSegments } from "@/lib/html-preview-auth";
import { registerFileWatch } from "@/lib/file-watch-registry";
import { FILE_WATCH_HEARTBEAT_MS } from "@/lib/file-version";
import { pageStreamLabel, registerPageStream } from "@/lib/page-stream-registry";
import { contentDisposition } from "@/lib/content-disposition";
import { frameAncestorsDirective } from "@/lib/frame-ancestors";
import { errorMessage } from "@/lib/errors";
import { createDirectory, deleteEntry, FileManageError, moveEntry, resolveManagedDirectory } from "@/lib/file-manage";
import { MAX_TEXT_EDIT_REQUEST_BYTES, TextEditError } from "@/lib/text-edit";
import { resolveEditableFile, writeEditedTextFile } from "@/lib/text-edit-write";

const FILE_REQUEST_TYPES = ["list", "read", "download", "meta", "preview", "raw", "watch"] as const;
type FileRequestType = typeof FILE_REQUEST_TYPES[number];
const FILE_REQUEST_TYPE_SET = new Set<string>(FILE_REQUEST_TYPES);
// `/api/files/raw/<path>` serves the file as a document. The path-based form
// exists because a previewed HTML page loads its stylesheets, scripts, and
// images over relative URLs: those requests carry no query string, so a `type`
// parameter cannot select the mode for them. A real top-level `/raw` directory
// is therefore unreachable, the same trade-off `/api/files/reveal` makes. The
// origin guard in lib/request-security.ts admits those subresource loads and
// shares the segment constant.
const MAX_UPLOAD_TOTAL_BYTES = 100 * 1024 * 1024;
/** 并发上传同名文件时，`wx` 撞上 EEXIST 就换个空闲名字重试的次数上限。 */
const MAX_RENAME_ATTEMPTS = 5;
// Multipart boundaries and headers are not file bytes, but must be bounded too.
// A folder adds a part per file for its path, so thousands of files need room.
const MAX_UPLOAD_REQUEST_BYTES = MAX_UPLOAD_TOTAL_BYTES + 16 * 1024 * 1024;

// The source view highlights every language here but text, pdf and word with
// the Prism grammar of that name (refractor/all); a name it lacks renders
// plain. "html" and "markdown" also turn on FileViewer's Preview, so templates
// that are not pages take "markup". `.m` stays plain: Objective-C and MATLAB
// both use it.
const EXT_TO_LANGUAGE: Record<string, string> = {
  ts: "typescript", tsx: "tsx", mts: "typescript", cts: "typescript",
  js: "javascript", jsx: "jsx", mjs: "javascript", cjs: "javascript",
  py: "python", rb: "ruby", php: "php", lua: "lua", pl: "perl", r: "r",
  go: "go", rs: "rust", java: "java", kt: "kotlin", kts: "kotlin", swift: "swift",
  scala: "scala", groovy: "groovy", gradle: "groovy", dart: "dart", zig: "zig",
  c: "c", cpp: "cpp", h: "c", hpp: "cpp", cs: "csharp", mm: "objectivec",
  ex: "elixir", exs: "elixir", hs: "haskell", ml: "ocaml", clj: "clojure", nix: "nix",
  html: "html", htm: "html", vue: "markup", svelte: "markup", astro: "markup",
  css: "css", scss: "scss", less: "less",
  json: "json", jsonl: "json", yaml: "yaml", yml: "yaml",
  toml: "toml", ini: "ini", cfg: "ini", properties: "properties",
  xml: "xml", md: "markdown", mdx: "markdown", tex: "latex",
  sh: "bash", bash: "bash", zsh: "bash", fish: "bash",
  ps1: "powershell", psm1: "powershell", bat: "batch", cmd: "batch",
  sql: "sql", graphql: "graphql", gql: "graphql", proto: "protobuf",
  dockerfile: "dockerfile", tf: "hcl", hcl: "hcl", diff: "diff", patch: "diff",
  env: "bash", gitignore: "bash", txt: "text",
  pdf: "pdf", docx: "word",
};

function getLanguage(filePath: string): string {
  const base = path.basename(filePath).toLowerCase();
  // Special full-name matches
  if (base === "dockerfile" || base.startsWith("dockerfile.")) return "dockerfile";
  if (base === ".env" || base.startsWith(".env.")) return "bash";
  if (base === "makefile" || base === "gnumakefile") return "makefile";
  const ext = base.split(".").pop() ?? "";
  return EXT_TO_LANGUAGE[ext] ?? "text";
}

function parseFileRequestType(value: string): FileRequestType | null {
  return FILE_REQUEST_TYPE_SET.has(value) ? (value as FileRequestType) : null;
}

async function getUploadDirectory(
  segments: string[],
  options: { allowDownloadsWrite?: boolean } = {},
): Promise<{ directory: string } | { response: NextResponse }> {
  const directory = filePathFromApiSegments(segments);
  // 聊天附件落在系统下载目录。它不是任何会话的 cwd，因此不在允许根里；只有 `rename`
  // 上传（聊天那条路径）能写它，而且这里不授予读取权限 —— 真写下文件之后才给（见上传分支）。
  const downloadsDirectory = path.join(homedir(), "Downloads");
  const isDownloadsTarget = samePath(directory, downloadsDirectory);
  const writesDownloads = options.allowDownloadsWrite === true && isDownloadsTarget;
  if (writesDownloads) {
    // 精简镜像里可能没有下载目录（Dockerfile 的 /home/node 就只有 agent 目录）：
    // 第一次真正上传时由服务端建出来，而不是让用户去建。
    try {
      fs.mkdirSync(downloadsDirectory, { recursive: true });
      const realDirectory = fs.realpathSync(directory);
      if (!samePath(realDirectory, fs.realpathSync(downloadsDirectory))) {
        return { response: NextResponse.json({ error: "Access denied" }, { status: 403 }) };
      }
      return { directory: realDirectory };
    } catch (error) {
      return {
        response: NextResponse.json({
          error: `Upload directory could not be created: ${errorMessage(error)}`,
        }, { status: 500 }),
      };
    }
  }
  if (isDownloadsTarget) {
    // 下载目录只接受聊天那条 `rename` 上传。读权限在第一次写成功后授予，但那是为了预览；
    // 不能让 `overwrite` 之类的策略借这份授权替换目录里原有的文件。
    return { response: NextResponse.json({ error: "Access denied" }, { status: 403 }) };
  }
  try {
    return { directory: resolveManagedDirectory(directory, await getAllowedFileRoots()) };
  } catch (error) {
    if (error instanceof FileManageError) {
      return { response: NextResponse.json({ error: error.message }, { status: error.status }) };
    }
    throw error;
  }
}

// A directory link whose target is outside the allowed roots is listed but not
// browsable. Allowing it is the operator's explicit choice, the same one as
// selecting that directory as a workspace, and lasts until the server restarts.
async function allowLinkedDirectory(
  request: NextRequest,
  segments: string[],
): Promise<NextResponse> {
  if (!hasJsonContentType(request)) {
    return NextResponse.json({ error: "Content-Type must be application/json" }, { status: 415 });
  }
  const body = await request.json().catch(() => null) as { target?: unknown } | null;
  if (typeof body?.target !== "string" || !body.target) {
    return NextResponse.json({ error: "target must be the link target shown in the listing" }, { status: 400 });
  }
  const approval = checkLinkedDirectoryApproval(
    filePathFromApiSegments(segments),
    body.target,
    await getAllowedFileRoots(),
  );
  if (!approval.ok) {
    return NextResponse.json({ error: approval.error }, { status: approval.status });
  }
  if (!approval.alreadyAllowed) allowFileRoot(approval.target);
  return NextResponse.json({ path: approval.target });
}

const MANAGE_TYPES = new Set(["mkdir", "move", "delete"]);

// mkdir: the path is the parent folder, body { name }. move: the path is the
// entry, body { destination, name } (a rename keeps its folder). delete: the
// path is the entry. The explorer refreshes itself afterwards.
async function manageEntry(request: NextRequest, segments: string[], type: string): Promise<NextResponse> {
  if (!hasJsonContentType(request)) {
    return NextResponse.json({ error: "Content-Type must be application/json" }, { status: 415 });
  }
  const body = await request.json().catch(() => null) as { name?: unknown; destination?: unknown } | null;
  const target = filePathFromApiSegments(segments);
  const roots = await getAllowedFileRoots();
  try {
    if (type === "mkdir") {
      return NextResponse.json({ path: await createDirectory(target, body?.name, roots) });
    }
    if (type === "move") {
      if (typeof body?.destination !== "string" || !body.destination) {
        return NextResponse.json({ error: "destination must be a folder path" }, { status: 400 });
      }
      return NextResponse.json({ path: await moveEntry(target, body.destination, body.name, roots) });
    }
    await deleteEntry(target, roots);
    return NextResponse.json({ ok: true });
  } catch (error) {
    if (error instanceof FileManageError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}

// 文件查看器保存（ADR 0009）：路径必须是已有文件，请求体 { text, base }
// 是编辑后的文本以及编辑器起始字节的哈希。
async function writeTextFile(request: NextRequest, segments: string[]): Promise<NextResponse> {
  if (!hasJsonContentType(request)) {
    return NextResponse.json({ error: "Content-Type must be application/json" }, { status: 415 });
  }
  let body: { text?: unknown; base?: unknown } | null;
  try {
    const bytes = await readBodyWithinLimit(request, MAX_TEXT_EDIT_REQUEST_BYTES);
    body = JSON.parse(new TextDecoder().decode(bytes)) as { text?: unknown; base?: unknown } | null;
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) {
      return NextResponse.json({ error: "File too large to edit here" }, { status: 413 });
    }
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }
  try {
    const result = await writeEditedTextFile(
      filePathFromApiSegments(segments),
      body?.text,
      body?.base,
      await getAllowedFileRoots(),
    );
    return NextResponse.json(result);
  } catch (error) {
    if (error instanceof FileManageError || error instanceof TextEditError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}

function parseUploadPaths(value: unknown): string[] | null {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) return null;
  return value;
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ path: string[] }> }
) {
  if (!isApiRequestAllowed(request)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }

  try {
    const { path: segments } = await params;
    const type = request.nextUrl.searchParams.get("type") ?? "upload";
    if (type === "allow-link") return allowLinkedDirectory(request, segments);
    if (MANAGE_TYPES.has(type)) return manageEntry(request, segments, type);
    if (type === "write") return await writeTextFile(request, segments);
    if (type !== "upload" && type !== "upload-check") {
      return NextResponse.json({ error: "Invalid upload request type" }, { status: 400 });
    }

    // 策略先定：只有聊天的 `rename` 上传可以写下载目录，其它类型/策略照常走允许根。
    const strategy = parseUploadConflictStrategy(request.nextUrl.searchParams.get("conflict"));
    if (!strategy) {
      return NextResponse.json({ error: "Invalid conflict strategy" }, { status: 400 });
    }

    const uploadDirectory = await getUploadDirectory(segments, {
      allowDownloadsWrite: type === "upload" && strategy === "rename",
    });
    if ("response" in uploadDirectory) return uploadDirectory.response;
    const { directory } = uploadDirectory;

    // Each file's path is relative to the upload folder: its name, or
    // `folder/sub/name` for a file of an uploaded folder.
    if (type === "upload-check") {
      const body = await request.json().catch(() => null) as { paths?: unknown } | null;
      const uploadPaths = parseUploadPaths(body?.paths);
      if (!uploadPaths) {
        return NextResponse.json({ error: "paths must be an array of strings" }, { status: 400 });
      }
      const validationError = validateUploadPaths(uploadPaths);
      if (validationError) {
        return NextResponse.json({ error: validationError }, { status: 400 });
      }
      return NextResponse.json(inspectUploadTargets(directory, uploadPaths));
    }

    let formData: FormData;
    try {
      formData = await parseFormDataWithinLimit(request, MAX_UPLOAD_REQUEST_BYTES);
    } catch (error) {
      if (error instanceof RequestBodyTooLargeError) {
        return NextResponse.json({ error: "Uploads must total 100MB or less" }, { status: 413 });
      }
      throw error;
    }
    const files = formData.getAll("files").filter((entry): entry is File => typeof entry !== "string");
    if (files.reduce((total, file) => total + file.size, 0) > MAX_UPLOAD_TOTAL_BYTES) {
      return NextResponse.json({ error: "Uploads must total 100MB or less" }, { status: 413 });
    }
    // A `paths` entry beside each file; without them, each file's own name.
    const pathEntries = formData.getAll("paths");
    if (pathEntries.length > 0 && (pathEntries.length !== files.length || pathEntries.some((entry) => typeof entry !== "string"))) {
      return NextResponse.json({ error: "paths must name each file" }, { status: 400 });
    }
    const uploadPaths = pathEntries.length > 0 ? pathEntries as string[] : files.map((file) => file.name);
    const validationError = validateUploadPaths(uploadPaths);
    if (validationError) {
      return NextResponse.json({ error: validationError }, { status: 400 });
    }

    // `rename` 自己挑空闲名字、写入用 `wx` 独占，冲突预检对它没有用处（每次 lstat 都是同步 IO）。
    const inspection = strategy === "rename"
      ? { conflicts: [] as string[], nonReplaceable: [] as string[] }
      : inspectUploadTargets(directory, uploadPaths);
    if (strategy === "error" && inspection.conflicts.length > 0) {
      return NextResponse.json({
        error: "One or more files already exist",
        conflicts: inspection.conflicts,
        nonReplaceable: inspection.nonReplaceable,
      }, { status: 409 });
    }

    const conflictSet = new Set(inspection.conflicts);
    const nonReplaceableSet = new Set(inspection.nonReplaceable);
    const uploaded: string[] = [];
    const paths: string[] = [];
    const skipped: string[] = [];
    const errors: Array<{ name: string; error: string }> = [];
    // 本次上传已经写过的文件（按设备号与 inode 标识）：在大小写不敏感磁盘上
    // `a.txt` 与 `A.txt` 是同一个文件，第二个绝不能覆盖第一个写入的内容。
    const written = new Set<string>();
    // 检查之后名字已被删除时拿不到 key：照旧重新写入，只拒绝本次上传自己写出的文件。
    const fileKey = (target: string): string | undefined => {
      try {
        const stat = fs.lstatSync(target);
        return `${stat.dev}:${stat.ino}`;
      } catch {
        return undefined;
      }
    };

    for (const [index, file] of files.entries()) {
      const uploadPath = uploadPaths[index];
      if (conflictSet.has(uploadPath) && strategy === "skip") {
        skipped.push(uploadPath);
        continue;
      }
      if (strategy === "overwrite" && conflictSet.has(uploadPath) && nonReplaceableSet.has(uploadPath)) {
        errors.push({ name: uploadPath, error: "Cannot replace a directory or symbolic link" });
        continue;
      }

      // 每次重试重新打开 Blob 流，避免 arrayBuffer 再复制整份 100MiB 文件。
      const content = () => Readable.fromWeb(file.stream() as NodeReadableStream<Uint8Array>);

      try {
        const destination = prepareUploadDestination(directory, uploadPath);
        // Async writes: a 100MB file written synchronously would stall every
        // stream and request this process serves until the disk catches up.
        if (strategy === "rename") {
          // 并发上传同名文件会同时选到同一个空闲名字。写入仍是独占的（wx），
          // 撞上 EEXIST 就重新选一个名字再试，绝不覆盖。
          let written: string | null = null;
          for (let attempt = 0; attempt < MAX_RENAME_ATTEMPTS && written === null; attempt += 1) {
            const candidate = uniqueUploadName(directory, file.name);
            try {
              await fs.promises.writeFile(path.join(directory, candidate), content(), { flag: "wx" });
              written = candidate;
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
            }
          }
          if (written === null) throw new Error("Could not find a free file name");
          uploaded.push(written);
          paths.push(path.join(directory, written));
          continue;
        }

        // `wx` refuses whatever appeared there since, a link included.
        if (strategy === "overwrite" && conflictSet.has(uploadPath)) {
          const existingKey = fileKey(destination);
          if (existingKey && written.has(existingKey)) {
            throw Object.assign(new Error("Already exists"), { code: "EEXIST" });
          }
          await replaceUploadFile(destination, content());
        } else {
          await fs.promises.writeFile(destination, content(), { flag: "wx" });
        }
        const writtenKey = fileKey(destination);
        if (writtenKey) written.add(writtenKey);
        uploaded.push(uploadPath);
        paths.push(destination);
      } catch (error) {
        // Something took the name since the check, or another file of this
        // upload did on a case-insensitive disk (`A/x` and `a/x`): said
        // without the errno text, which carries the server's absolute path.
        const exists = (error as NodeJS.ErrnoException).code === "EEXIST";
        errors.push({ name: uploadPath, error: exists ? "Already exists" : errorMessage(error) });
      }
    }

    // 真的写进下载目录之后才授予读取权限：聊天里的路径要能点开预览。
    // 请求失败、只做 upload-check、或用别的策略时都不会走到这里。
    if (paths.length > 0 && samePath(directory, path.join(homedir(), "Downloads"))) {
      allowFileRoot(directory);
    }

    return NextResponse.json(
      { uploaded, paths, skipped, errors },
      { status: errors.length > 0 ? 207 : 200 },
    );
  } catch (error) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}

function createFileBodyStream(filePath: string, range?: { start: number; end: number }): ReadableStream<Uint8Array> {
  const fileStream = fs.createReadStream(filePath, range);
  let closed = false;

  return new ReadableStream<Uint8Array>({
    start(controller) {
      fileStream.on("data", (chunk: Buffer) => {
        if (closed) return;
        try {
          controller.enqueue(new Uint8Array(chunk));
          // A client slower than the disk must not make the whole file pile up in memory.
          if ((controller.desiredSize ?? 1) <= 0) fileStream.pause();
        } catch {
          closed = true;
          fileStream.destroy();
        }
      });
      fileStream.once("end", () => {
        if (closed) return;
        closed = true;
        try {
          controller.close();
        } catch {
          // The browser may cancel media probes before the file stream ends.
        }
      });
      fileStream.once("error", (error) => {
        if (closed) return;
        closed = true;
        try {
          controller.error(error);
        } catch {
          // The response was already abandoned by the client.
        }
      });
    },
    pull() {
      if (!closed) fileStream.resume();
    },
    cancel() {
      closed = true;
      fileStream.destroy();
    },
  });
}

async function streamFile(filePath: string, stat: fs.Stats, contentType: string, rangeHeader: string | null, asDownload = false): Promise<Response> {
  const headers: Record<string, string> = {
    "Content-Type": contentType,
    // no-transform: Next gzips compressible route responses (SVG among them), a 206 included,
    // which turns a byte range into the range of a different body; file bytes go out as stored.
    "Cache-Control": "no-cache, no-transform",
    "Accept-Ranges": "bytes",
    "Content-Disposition": contentDisposition(asDownload ? "attachment" : "inline", path.basename(filePath), "download"),
    "X-Content-Type-Options": "nosniff",
  };
  // SVG and HTML are the two inline preview types a browser executes as a
  // document. A repo-controlled file navigated to directly (for example
  // through a link in a transcript) would otherwise run script in the Pi Web
  // origin, where it can call any /api route. These headers only affect
  // document rendering; <img> preview embedding ignores them.
  if (contentType === "image/svg+xml") {
    headers["Content-Security-Policy"] =
      `default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; ${frameAncestorsDirective()}`;
    headers["Referrer-Policy"] = "no-referrer";
  } else if (contentType.startsWith("text/html")) {
    // `sandbox` keeps the document in an opaque origin even when it is opened
    // as a top-level tab, so page scripts cannot reach Pi Web's session. It
    // still permits script and subresources, which a rendered preview needs.
    headers["Content-Security-Policy"] = `sandbox allow-scripts; ${frameAncestorsDirective()}`;
    headers["Referrer-Policy"] = "no-referrer";
  }

  // 沙箱文档访问 localStorage/sessionStorage 会抛 SecurityError：预览时注入内存实现（#1494），不改磁盘文件。
  // 注入需要把整份文档读进内存再拼接，几千万字节的页面会同步卡住事件循环并抬高堆峰值，
  // 所以超过 HTML_PREVIEW_MAX_BYTES 的文件退回流式原样返回（CSP 沙箱照旧，只是没有 polyfill）。
  if (!rangeHeader && contentType.startsWith("text/html") && stat.size <= HTML_PREVIEW_MAX_BYTES) {
    const html = injectSandboxedHtmlPolyfill(await fs.promises.readFile(filePath, "utf8"));
    return new Response(html, {
      status: 200,
      headers: { ...headers, "Content-Length": String(Buffer.byteLength(html)) },
    });
  }

  if (!rangeHeader) {
    return new Response(createFileBodyStream(filePath), {
      headers: {
        ...headers,
        "Content-Length": String(stat.size),
      },
    });
  }

  const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
  if (!match || (!match[1] && !match[2])) {
    return new Response(null, {
      status: 416,
      headers: {
        ...headers,
        "Content-Range": `bytes */${stat.size}`,
      },
    });
  }

  let start = match[1] ? Number(match[1]) : 0;
  let end = match[2] ? Number(match[2]) : stat.size - 1;
  if (!match[1] && match[2]) {
    const suffixLength = Number(match[2]);
    start = Math.max(stat.size - suffixLength, 0);
    end = stat.size - 1;
  }

  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start || start >= stat.size) {
    return new Response(null, {
      status: 416,
      headers: {
        ...headers,
        "Content-Range": `bytes */${stat.size}`,
      },
    });
  }

  end = Math.min(end, stat.size - 1);
  const chunkSize = end - start + 1;
  return new Response(createFileBodyStream(filePath, { start, end }), {
    status: 206,
    headers: {
      ...headers,
      "Content-Length": String(chunkSize),
      "Content-Range": `bytes ${start}-${end}/${stat.size}`,
    },
  });
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function wrapDocxPreviewHtml(bodyHtml: string, fileName: string): string {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  :root { color-scheme: light; }
  html, body { margin: 0; min-height: 100%; background: #eef1f5; color: #171717; }
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; padding: 28px; }
  main {
    box-sizing: border-box;
    max-width: 840px;
    min-height: calc(100vh - 56px);
    margin: 0 auto;
    padding: 56px 64px;
    background: #fff;
    box-shadow: 0 8px 28px rgba(15, 23, 42, 0.14);
  }
  .file-title {
    margin: 0 0 28px;
    padding-bottom: 10px;
    border-bottom: 1px solid #e5e7eb;
    color: #6b7280;
    font: 12px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    word-break: break-word;
  }
  h1, h2, h3, h4, h5, h6 { line-height: 1.3; margin: 1.1em 0 0.45em; color: #111827; }
  p { margin: 0.65em 0; line-height: 1.7; }
  table { border-collapse: collapse; max-width: 100%; margin: 1em 0; }
  th, td { border: 1px solid #d1d5db; padding: 6px 9px; vertical-align: top; }
  img { max-width: 100%; height: auto; }
  pre { white-space: pre-wrap; overflow-wrap: anywhere; }
  a { color: #2563eb; }
  @media (max-width: 720px) {
    body { padding: 0; background: #fff; }
    main { min-height: 100vh; padding: 28px 22px; box-shadow: none; }
  }
</style>
</head>
<body>
<main>
<div class="file-title">${escapeHtml(fileName)}</div>
${bodyHtml}
</main>
</body>
</html>`;
}

function isEditableFile(filePath: string, allowedRoots: Set<string>): boolean {
  try {
    resolveEditableFile(filePath, allowedRoots);
    return true;
  } catch {
    return false;
  }
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ path: string[] }> }
) {
  try {
    const { path: segments } = await params;
    const isRawDocument = segments[0] === RAW_FILE_PATH_SEGMENT;
    const filePath = filePathFromApiSegments(isRawDocument ? rawPreviewFileSegments(segments) : segments);
    if (isRawDocument && !isRawPreviewCredentialAllowed(request)) {
      return NextResponse.json({ error: "Invalid preview credential" }, { status: 403 });
    }
    // Authorization collapses `..` lexically, but the filesystem applies it
    // after following links, so `link/../x` names a file beside the link's
    // target, outside the roots. URL parsing already drops real `..` segments;
    // only an encoded slash inside a segment still carries one here. The
    // existing-path check refuses them too, but a file referenced by the
    // session skips that check.
    if (hasParentDirectorySegment(filePath)) {
      return NextResponse.json({ error: "Access denied" }, { status: 403 });
    }
    const rawType = request.nextUrl.searchParams.get("type") ?? "list";
    const type = isRawDocument ? "raw" : parseFileRequestType(rawType);
    if (!type) {
      return NextResponse.json({ error: "Invalid file request type" }, { status: 400 });
    }
    const sessionId = request.nextUrl.searchParams.get("sessionId");

    const allowedRoots = await getAllowedFileRoots();
    const allowedByRoot = isFilePathAllowed(filePath, allowedRoots);
    const allowedBySessionReference =
      !allowedByRoot &&
      type !== "list" &&
      await isFilePathReferencedBySession(filePath, sessionId);
    if (!allowedByRoot && !allowedBySessionReference) {
      return NextResponse.json({ error: "Access denied" }, { status: 403 });
    }

    let stat: fs.Stats | undefined;
    try {
      stat = await fs.promises.stat(filePath);
    } catch {
      if (type !== "watch") {
        return NextResponse.json({ error: "Not found" }, { status: 404 });
      }
    }

    const existingAuthorizationPath = stat ? filePath : path.dirname(filePath);
    if (
      !allowedBySessionReference
      && !isExistingFilePathAllowed(existingAuthorizationPath, allowedRoots)
    ) {
      return NextResponse.json({ error: "Access denied" }, { status: 403 });
    }

    if (type === "raw") {
      if (!stat?.isFile()) {
        return NextResponse.json({ error: "Not a file" }, { status: 400 });
      }
      const previewRedirect = getPreviewDocumentRedirect(request, filePath);
      if (previewRedirect) {
        return new Response(null, { status: 307, headers: { Location: previewRedirect, "Cache-Control": "no-store" } });
      }
      // Served inline with the file's own content type, so a previewed page is
      // a real document and reaches its sibling assets through the same route.
      // streamFile keeps HTML in a sandboxed opaque origin.
      return await streamFile(filePath, stat, getInlineFileMime(filePath), request.headers.get("range"));
    }

    if (type === "read") {
      if (!stat?.isFile()) {
        return NextResponse.json({ error: "Not a file" }, { status: 400 });
      }
      const imageMime = getImageMime(filePath);
      if (imageMime) {
        if (stat.size > IMAGE_PREVIEW_MAX_BYTES) {
          return NextResponse.json({ error: "Image too large (>10MB)" }, { status: 413 });
        }
        return await streamFile(filePath, stat, imageMime, request.headers.get("range"));
      }
      const audioMime = getAudioMime(filePath);
      if (audioMime) {
        return await streamFile(filePath, stat, audioMime, request.headers.get("range"));
      }
      const videoMime = getVideoMime(filePath);
      if (videoMime) {
        return await streamFile(filePath, stat, videoMime, request.headers.get("range"));
      }
      const documentMime = getDocumentMime(filePath);
      if (documentMime) {
        return await streamFile(filePath, stat, documentMime, request.headers.get("range"));
      }
      const rawOffset = request.nextUrl.searchParams.get("offset");
      if (rawOffset !== null && !/^\d+$/.test(rawOffset)) {
        return NextResponse.json({ error: "Invalid text preview offset" }, { status: 400 });
      }
      const offset = Number(rawOffset ?? 0);
      if (!Number.isSafeInteger(offset) || offset > stat.size) {
        return NextResponse.json({ error: "Invalid text preview offset" }, { status: 400 });
      }
      const chunk = readTextPreviewChunk(filePath, stat.size, offset);
      const language = getLanguage(filePath);
      // 编辑沿用资源管理器的写入检查：仅被会话引用的项目外文件、符号链接
      // 或 .git 内文件可以展示，但不能编辑。
      if (chunk.edit?.editable && !isEditableFile(filePath, allowedRoots)) {
        chunk.edit = { editable: false, reason: "access" };
      }
      return NextResponse.json({ ...chunk, language, size: stat.size, mtime: stat.mtime.toISOString() });
    }

    if (type === "download") {
      if (!stat?.isFile()) {
        return NextResponse.json({ error: "Not a file" }, { status: 400 });
      }
      const mime = getImageMime(filePath) || getAudioMime(filePath) || getVideoMime(filePath) || getDocumentMime(filePath) || "application/octet-stream";
      return await streamFile(filePath, stat, mime, request.headers.get("range"), true);
    }

    if (type === "meta") {
      if (!stat?.isFile()) {
        return NextResponse.json({ error: "Not a file" }, { status: 400 });
      }
      const imageMime = getImageMime(filePath);
      const audioMime = getAudioMime(filePath);
      const videoMime = getVideoMime(filePath);
      const documentMime = getDocumentMime(filePath);
      return NextResponse.json({
        size: stat.size,
        version: getFileWatchVersion(stat),
        // The watch's `change` events carry the same pair (lib/file-version.ts).
        mtime: stat.mtime.toISOString(),
        language: getLanguage(filePath),
        mime: imageMime || audioMime || videoMime || documentMime || "text/plain",
        previewKind: documentPreviewKind(filePath),
      });
    }

    if (type === "preview") {
      if (!stat?.isFile()) {
        return NextResponse.json({ error: "Not a file" }, { status: 400 });
      }
      if (getFileExt(filePath) !== "docx") {
        return NextResponse.json({ error: "Preview not available for this file type" }, { status: 400 });
      }
      if (stat.size > DOCX_PREVIEW_MAX_BYTES) {
        return NextResponse.json({ error: "DOCX too large for preview (>10MB)" }, { status: 413 });
      }

      const mammoth = await import("mammoth");
      const result = await mammoth.convertToHtml(
        { path: filePath },
        {
          externalFileAccess: false,
          convertImage: mammoth.images.dataUri,
        }
      );
      const html = wrapDocxPreviewHtml(result.value, path.basename(filePath));
      return new Response(html, {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-cache",
          "Content-Security-Policy": `default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; ${frameAncestorsDirective()}`,
          "Referrer-Policy": "no-referrer",
          "X-Content-Type-Options": "nosniff",
        },
      });
    }

    if (type === "watch") {
      if (stat && !stat.isFile()) {
        return NextResponse.json({ error: "Not a file" }, { status: 400 });
      }
      let watcher: fs.FSWatcher | null = null;
      // The debug panel's count of open watches; released when the watcher fails or the client cancels.
      let releaseWatch: (() => void) | null = null;
      let lastMtimeMs = stat?.mtimeMs ?? 0;
      let lastCtimeMs = stat?.ctimeMs ?? 0;
      let lastIno = stat?.ino ?? 0;
      let lastSize = stat?.size ?? 0;
      let lastExists = stat !== undefined;
      let heartbeat: ReturnType<typeof setInterval> | undefined;
      const stream = new ReadableStream({
        start(controller) {
          const send = (eventName: string, data: Record<string, unknown>) => {
            const payload = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
            try {
              controller.enqueue(new TextEncoder().encode(payload));
            } catch {
              // client disconnected
              clearInterval(heartbeat);
            }
          };
          try {
            const watchedDirectory = path.dirname(filePath);
            // 事件回调里不能同步 stat：目录高频变动时会把主线程排满。
            // 上一个 stat 还没回来就只记一笔待办，回来后再跑一次（合并成一次读取）。
            let checking = false;
            let checkAgain = false;
            const checkFile = async () => {
              if (checking) {
                checkAgain = true;
                return;
              }
              checking = true;
              try {
                do {
                  checkAgain = false;
                  let current: fs.Stats | null = null;
                  try {
                    current = await fs.promises.stat(filePath);
                  } catch {
                    current = null;
                  }
                  if (current) {
                    // Some platforms emit watch events for file reads/attribute
                    // access. Ignore those or the client's refresh read loops.
                    if (
                      lastExists
                      && current.mtimeMs === lastMtimeMs
                      && current.ctimeMs === lastCtimeMs
                      && current.ino === lastIno
                      && current.size === lastSize
                    ) continue;
                    lastExists = true;
                    lastMtimeMs = current.mtimeMs;
                    lastCtimeMs = current.ctimeMs;
                    lastIno = current.ino;
                    lastSize = current.size;
                    send("change", { mtime: current.mtime.toISOString(), size: current.size, version: getFileWatchVersion(current) });
                  } else {
                    if (!lastExists) continue;
                    lastExists = false;
                    send("change", { mtime: new Date().toISOString(), size: 0, version: null });
                  }
                } while (checkAgain);
              } finally {
                checking = false;
              }
            };
            watcher = fs.watch(watchedDirectory, (_eventType, changedName) => {
              if (
                changedName != null
                && !samePath(path.join(watchedDirectory, changedName.toString()), filePath)
              ) return;
              void checkFile();
            });
            watcher.on("error", () => {
              clearInterval(heartbeat);
              try { watcher?.close(); } catch { /* ignore */ }
              watcher = null;
              releaseWatch?.();
              try { controller.close(); } catch { /* ignore */ }
            });
            // Counted, and listed under the page that opened it (`?holder=`).
            const releaseCount = registerFileWatch();
            const releasePage = registerPageStream(pageStreamLabel("file-watch", request));
            releaseWatch = () => {
              releaseCount();
              releasePage();
            };
            // A client gone without a cancel (a phone off the network) would keep
            // the watcher, and its place in the debug panel's count, forever.
            const onAbort = () => {
              clearInterval(heartbeat);
              try { watcher?.close(); } catch { /* ignore */ }
              watcher = null;
              releaseWatch?.();
              try { controller.close(); } catch { /* ignore */ }
            };
            if (request.signal.aborted) {
              onAbort();
              return;
            }
            request.signal.addEventListener("abort", onAbort, { once: true });
            // The client snapshots only after this event, so emit it after the
            // watcher exists to avoid dropping changes between those steps.
            send("connected", { filePath });
            heartbeat = setInterval(() => send("ping", {}), FILE_WATCH_HEARTBEAT_MS);
          } catch {
            send("error", { message: "Failed to watch file" });
            controller.close();
          }
        },
        cancel() {
          clearInterval(heartbeat);
          try { watcher?.close(); } catch { /* ignore */ }
          releaseWatch?.();
        },
      });
      return new Response(stream, {
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        },
      });
    }

    // type === "list"
    if (!stat?.isDirectory()) {
      return NextResponse.json({ error: "Not a directory" }, { status: 400 });
    }

    // `hidden=1` (the explorer's "show hidden" switch) also lists what Git
    // ignores and what the name list hides, marked with the reason; `.git`
    // and `.DS_Store` stay out either way.
    const showHidden = request.nextUrl.searchParams.get("hidden") === "1";
    // Avoid per-entry stat calls for normal files and directories. Symlinks and
    // filesystems without directory type information use the stat fallback.
    const dirents = await fs.promises.readdir(filePath, { withFileTypes: true });
    const hiddenReason = await getFileTreeHiddenReasons(filePath, dirents.map((d) => d.name));
    const entries = dirents
      .flatMap((d) => {
        const hidden = hiddenReason(d.name);
        if (hidden === "always" || (hidden && !showHidden)) return [];
        const isDir = resolveDirentIsDirectory(d, path.join(filePath, d.name));
        if (isDir === null) return [];
        const entry = { name: d.name, isDir, size: 0, modified: "" };
        return [hidden ? { ...entry, hidden } : entry];
      })
      .sort((a, b) => {
        // Dirs first, then files, both alphabetically
        if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
        return a.name.localeCompare(b.name);
      });

    return NextResponse.json({
      entries: withOutsideLinkTargets(filePath, entries, dirents, allowedRoots),
      path: filePath,
    });
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
