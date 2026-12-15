import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-write-route-")));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
const previousRoots = globalThis.__piAllowedRootsCache;
process.env.PI_CODING_AGENT_DIR = path.join(base, "agent");
fs.mkdirSync(process.env.PI_CODING_AGENT_DIR, { recursive: true });
test.after(() => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  globalThis.__piAllowedRootsCache = previousRoots;
  fs.rmSync(base, { recursive: true, force: true });
});

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true });
const { GET, POST } = await jiti.import("./[...path]/route.ts");
const { encodeFilePathForApi } = await jiti.import("../../../lib/file-paths.ts");
const { NextRequest } = await jiti.import("next/server");

const sha256 = (value) => crypto.createHash("sha256").update(value).digest("hex");

function fixture() {
  const root = fs.mkdtempSync(path.join(base, "project-"));
  fs.writeFileSync(path.join(root, "config.yaml"), "a: 1\r\nb: 2\r\n");
  globalThis.__piAllowedRootsCache = { roots: new Set([root]), expiresAt: Date.now() + 60_000 };
  return root;
}

function params(encoded) {
  return { params: Promise.resolve({ path: encoded.split("/").map(decodeURIComponent) }) };
}

async function read(target, sessionId) {
  const encoded = encodeFilePathForApi(target);
  const query = new URLSearchParams({ type: "read" });
  if (sessionId) query.set("sessionId", sessionId);
  const response = await GET(new NextRequest(`http://localhost/api/files/${encoded}?${query}`, {
    headers: { host: "localhost" },
  }), params(encoded));
  return response.json();
}

async function write(target, body, options = {}) {
  const encoded = encodeFilePathForApi(target);
  const response = await POST(new NextRequest(`http://localhost/api/files/${encoded}?type=write`, {
    method: "POST",
    headers: { host: "localhost", "content-type": "application/json", ...(options.headers ?? {}) },
    body: typeof options.rawBody === "string" ? options.rawBody : JSON.stringify(body),
  }), params(encoded));
  return { status: response.status, data: await response.json() };
}

test("完整读取返回保存所需的哈希，保存按磁盘原换行写回", async () => {
  const root = fixture();
  const file = path.join(root, "config.yaml");
  const data = await read(file);
  assert.deepEqual(data.edit, { editable: true, sha256: sha256(fs.readFileSync(file)) });

  const saved = await write(file, { text: "a: 1\nb: 3\n", base: data.edit.sha256 });
  assert.equal(saved.status, 200);
  // 原本 CRLF，写回仍为 CRLF。
  assert.equal(fs.readFileSync(file, "utf8"), "a: 1\r\nb: 3\r\n");
  assert.equal(saved.data.sha256, sha256(fs.readFileSync(file)));
});

test("读取后文件已变化时保存被拒绝且不写入", async () => {
  const root = fixture();
  const file = path.join(root, "config.yaml");
  const { edit } = await read(file);
  fs.writeFileSync(file, "a: 1\r\nb: 9\r\n");
  const saved = await write(file, { text: "a: 2\n", base: edit.sha256 });
  assert.equal(saved.status, 409);
  assert.equal(fs.readFileSync(file, "utf8"), "a: 1\r\nb: 9\r\n");
});

test("保存只能替换允许根内已存在的普通文件", async () => {
  const root = fixture();
  const hash = sha256("");
  assert.equal((await write(path.join(root, "missing.txt"), { text: "x", base: hash })).status, 404);
  assert.equal(fs.existsSync(path.join(root, "missing.txt")), false);

  fs.mkdirSync(path.join(root, ".git"));
  fs.writeFileSync(path.join(root, ".git", "config"), "");
  assert.equal((await write(path.join(root, ".git", "config"), { text: "x", base: hash })).status, 403);

  const outside = path.join(base, `outside-${Date.now()}.txt`);
  fs.writeFileSync(outside, "");
  assert.equal((await write(outside, { text: "x", base: hash })).status, 403);
  assert.equal(fs.readFileSync(outside, "utf8"), "");

  if (process.platform !== "win32") {
    fs.symlinkSync(outside, path.join(root, "link.txt"));
    assert.equal((await write(path.join(root, "link.txt"), { text: "x", base: hash })).status, 400);
    assert.equal(fs.readFileSync(outside, "utf8"), "");
    // 项目内的链接展示其目标，但绝不能通过链接编辑。
    fs.symlinkSync(path.join(root, "config.yaml"), path.join(root, "inner-link.yaml"));
    const data = await read(path.join(root, "inner-link.yaml"));
    assert.deepEqual(data.edit, { editable: false, reason: "access" });
  }
});

test("仅被会话引用的项目外文件可以读取，但标记为不可编辑且不能写入", async () => {
  const root = fixture();
  const outside = path.join(base, `referenced-${Date.now()}.txt`);
  fs.writeFileSync(outside, "outside text\n");
  const sessionId = `00000000-0000-4000-8000-${String(Date.now() % 0xffffffff).padStart(12, "0")}`;
  const projectDir = path.join(process.env.PI_CODING_AGENT_DIR, "sessions", "e2e-project");
  fs.mkdirSync(projectDir, { recursive: true });
  const sessionPath = path.join(projectDir, `2026-01-01T00-00-00-000Z_${sessionId}.jsonl`);
  fs.writeFileSync(sessionPath, [
    JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp: "2026-01-01T00:00:00.000Z", cwd: root }),
    JSON.stringify({
      type: "message",
      id: "m1",
      parentId: null,
      timestamp: "2026-01-01T00:00:01.000Z",
      message: { role: "user", content: `Please inspect ${outside}` },
    }),
  ].join("\n") + "\n");

  const data = await read(outside, sessionId);
  assert.equal(data.content, "outside text\n");
  assert.deepEqual(data.edit, { editable: false, reason: "access" });
  const saved = await write(outside, { text: "changed\n", base: sha256("outside text\n") });
  assert.equal(saved.status, 403);
  assert.equal(fs.readFileSync(outside, "utf8"), "outside text\n");
});

test("读取说明文件不可编辑的原因（编码、换行、大小）", async () => {
  const root = fixture();
  fs.writeFileSync(path.join(root, "mixed.txt"), "a\r\nb\n");
  assert.deepEqual((await read(path.join(root, "mixed.txt"))).edit, { editable: false, reason: "lineEndings" });
  fs.writeFileSync(path.join(root, "latin1.txt"), Buffer.from([0x63, 0x61, 0x66, 0xe9]));
  assert.deepEqual((await read(path.join(root, "latin1.txt"))).edit, { editable: false, reason: "encoding" });
  fs.writeFileSync(path.join(root, "big.txt"), "x".repeat(300 * 1024));
  assert.deepEqual((await read(path.join(root, "big.txt"))).edit, { editable: false, reason: "size" });
  // UTF-16 有 BOM、预览仍按文本显示，但不允许原地保存。
  fs.writeFileSync(path.join(root, "utf16.txt"), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("hi", "utf16le")]));
  assert.deepEqual((await read(path.join(root, "utf16.txt"))).edit, { editable: false, reason: "encoding" });
});

test("保存拒绝畸形请求、非 JSON Content-Type 与过大的请求体", async () => {
  const root = fixture();
  const file = path.join(root, "config.yaml");
  assert.equal((await write(file, { text: 1, base: sha256("") })).status, 400);
  assert.equal((await write(file, { text: "x", base: "nope" })).status, 400);
  assert.equal((await write(file, null, { headers: { "content-type": "text/plain" } })).status, 415);
  assert.equal((await write(file, null, { rawBody: "{bad" })).status, 400);
  // 超过 4MiB 的 JSON 请求体在解析前被拒绝。
  const huge = JSON.stringify({ text: "x".repeat(4 * 1024 * 1024), base: sha256("") });
  const tooLarge = await write(file, null, { rawBody: huge });
  assert.equal(tooLarge.status, 413);
  assert.equal(fs.readFileSync(file, "utf8"), "a: 1\r\nb: 2\r\n");
});

test("保存不会读入超过 base 可描述上限的大文件", async () => {
  const root = fixture();
  const file = path.join(root, "huge.txt");
  fs.writeFileSync(file, Buffer.alloc(8 * 1024 * 1024 + 1, 0x61));
  const saved = await write(file, { text: "small\n", base: sha256("") });
  assert.equal(saved.status, 409);
  assert.equal(fs.statSync(file).size, 8 * 1024 * 1024 + 1);
});

test("保存等待队列期间父目录被替换成链接时不会写到允许根之外", { skip: process.platform === "win32" }, async () => {
  const { withFileMutationQueue } = await jiti.import("@earendil-works/pi-coding-agent");
  const root = fixture();
  fs.mkdirSync(path.join(root, "sub"));
  const file = path.join(root, "sub", "a.txt");
  fs.writeFileSync(file, "same\n");
  // 允许根外的同名文件字节完全一致：光靠哈希会通过。
  const outside = fs.mkdtempSync(path.join(base, "outside-"));
  fs.writeFileSync(path.join(outside, "a.txt"), "same\n");

  let release;
  const held = new Promise((resolve) => { release = resolve; });
  let entered;
  const holding = new Promise((resolve) => { entered = resolve; });
  const holder = withFileMutationQueue(file, async () => {
    entered();
    await held;
  });
  await holding;

  const saving = write(file, { text: "mine\n", base: sha256("same\n") });
  // 让保存请求进入队列，排在 holder 后面。
  await new Promise((resolve) => setTimeout(resolve, 50));
  fs.renameSync(path.join(root, "sub"), path.join(root, "sub-old"));
  fs.symlinkSync(outside, path.join(root, "sub"));
  release();
  await holder;

  const saved = await saving;
  assert.notEqual(saved.status, 200);
  assert.equal(fs.readFileSync(path.join(outside, "a.txt"), "utf8"), "same\n");
  assert.equal(fs.readFileSync(path.join(root, "sub-old", "a.txt"), "utf8"), "same\n");
});

test("同步替换在回调失败时保留原文件并清理暂存，且保留权限", { skip: process.platform === "win32" }, async () => {
  const { replaceFileContentsSync } = await jiti.import("../../../lib/file-upload.ts");
  const root = fixture();
  const file = path.join(root, "config.yaml");
  fs.chmodSync(file, 0o640);
  const before = fs.readFileSync(file, "utf8");
  assert.throws(() => replaceFileContentsSync(file, Buffer.from("changed\n"), () => {
    throw new Error("refused");
  }), /refused/);
  assert.equal(fs.readFileSync(file, "utf8"), before);
  assert.deepEqual(fs.readdirSync(root).sort(), ["config.yaml"]);
  replaceFileContentsSync(file, Buffer.from("changed\n"));
  assert.equal(fs.readFileSync(file, "utf8"), "changed\n");
  assert.equal(fs.statSync(file).mode & 0o777, 0o640);
});
