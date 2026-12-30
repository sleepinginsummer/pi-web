"use strict";
/* eslint-disable @typescript-eslint/no-require-imports -- Node CLI 使用 CommonJS，与现有 bin 入口一致。 */

// 原生 HTTP 入口先传当前构建的 Brotli 副本，其余请求由 Next 官方自定义服务器处理。
process.env.NODE_ENV = "production";
require("./next-server");
const { createServer } = require("node:http");
const { once } = require("node:events");
const { join } = require("node:path");
const { parseArgs } = require("node:util");
const next = require("next");
// 保留 Next 服务的进程身份，让 status/stop 识别 launcher 退出后的短暂孤儿。
process.title = "next-server (pi-web)";
const root = join(__dirname, "..");
const { serveStaticBrotli } = require(join(root, ".next", "static-brotli.cjs"));

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    port: { type: "string", short: "p", default: process.env.PORT || "30141" },
    hostname: { type: "string", short: "H", default: "127.0.0.1" },
  } });
  if (positionals.length && (positionals.length !== 1 || positionals[0] !== "start")) throw new Error("Expected start command");
  const port = Number(values.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid port");
  const hostname = values.hostname;
  let handle;
  let ready;
  const prepared = new Promise((resolve) => { ready = resolve; });
  const server = createServer(async (request, response) => {
    try {
      await prepared;
      if (!await serveStaticBrotli(request, response, root)) await handle(request, response);
    } catch (error) {
      console.error("[pi-web] HTTP 请求处理失败", error);
      if (response.headersSent) { response.destroy(); return; }
      response.removeHeader("Content-Encoding");
      response.removeHeader("Content-Length");
      response.setHeader("Content-Type", "text/plain; charset=utf-8");
      response.setHeader("Cache-Control", "no-store");
      response.statusCode = 500;
      response.end("Internal Server Error");
    }
  });
  server.listen(port, hostname);
  await once(server, "listening");
  // port=0 时把操作系统实际分配的端口交给 Next，保持 URL/重定向语义。
  const actualPort = server.address().port;
  const app = next({ dev: false, dir: root, hostname, port: actualPort, httpServer: server });
  await app.prepare();
  handle = app.getRequestHandler();
  const upgrade = app.getUpgradeHandler();
  server.on("upgrade", (request, socket, head) => {
    void upgrade(request, socket, head).catch((error) => { console.error("[pi-web] HTTP upgrade 失败", error); socket.destroy(); });
  });
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    setTimeout(() => process.exit(0), 5000).unref();
    const closed = new Promise((resolve) => server.close(resolve));
    await Promise.all([closed, app.close()]);
    process.exit(0);
  };
  const stop = () => { void shutdown().catch((error) => { console.error("[pi-web] 关闭 HTTP 服务失败", error); process.exit(1); }); };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  ready();
  console.log(`Ready · http://${hostname.includes(":") ? `[${hostname}]` : hostname}:${actualPort}`);
}

main().catch((error) => { console.error("[pi-web] 启动 HTTP 服务失败", error); process.exit(1); });
