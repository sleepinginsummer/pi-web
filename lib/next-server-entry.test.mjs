import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const HEADER = "x-prerender-revalidate";
const PREVIEW_ID = "187a04243912e842766b031c8ae4e039";

// An install whose Next CLI is a server that answers with what the installed
// Next's own check (`runMiddleware` skips proxy.ts on true) says of a request.
function makeInstall(t) {
  const pkg = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-entry-"));
  t.after(() => {
    fs.chmodSync(path.join(pkg, ".next"), 0o700);
    fs.rmSync(pkg, { recursive: true, force: true });
  });
  fs.cpSync(fileURLToPath(new URL("../bin/", import.meta.url)), path.join(pkg, "bin"), { recursive: true });
  fs.copyFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), path.join(pkg, "package.json"));
  fs.mkdirSync(path.join(pkg, ".next"));
  const nextBin = path.join(pkg, "node_modules/next/dist/bin");
  fs.mkdirSync(nextBin, { recursive: true });
  fs.writeFileSync(path.join(nextBin, "next"), `
    const { checkIsOnDemandRevalidate } = require(${JSON.stringify(require.resolve("next/dist/server/api-utils"))});
    const server = require("node:http").createServer((request, response) => {
      const skipsProxy = checkIsOnDemandRevalidate(request.headers, { previewModeId: ${JSON.stringify(PREVIEW_ID)} }).isOnDemandRevalidate;
      response.end(JSON.stringify({ skipsProxy, other: request.headers["x-other"], args: process.argv.slice(2) }));
    });
    server.listen(0, "127.0.0.1", () => console.log("port=" + server.address().port));
  `);
  return pkg;
}

async function start(t, pkg, args) {
  const child = spawn(process.execPath, args, {
    cwd: pkg, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, PI_WEB_LOG_FILE: "" },
  });
  const exited = once(child, "exit");
  t.after(async () => {
    child.kill();
    await exited;
  });
  let output = "";
  child.stderr.on("data", (chunk) => { output += chunk; });
  const port = await new Promise((resolve, reject) => {
    child.stdout.on("data", (chunk) => {
      output += chunk;
      const match = /(?:port=|Ready · http:\/\/127\.0\.0\.1:)(\d+)/.exec(output);
      if (match) resolve(match[1]);
    });
    exited.then(() => reject(new Error(`exited before listening: ${output}`)));
  });
  return (headers) => new Promise((resolve, reject) => {
    http.get(`http://127.0.0.1:${port}/`, { headers, agent: false }, (response) => {
      let body = "";
      response.on("data", chunk => { body += chunk; });
      response.on("end", () => resolve(JSON.parse(body)));
    }).on("error", reject);
  });
}

test("the published preview id does not get a request past proxy.ts", async (t) => {
  const pkg = makeInstall(t);
  // The bare CLI is open to it: the check above is the one Next makes.
  const bare = await start(t, pkg, ["node_modules/next/dist/bin/next", "start"]);
  assert.equal((await bare({ [HEADER]: PREVIEW_ID })).skipsProxy, true);

  const served = await start(t, pkg, ["bin/next-server.js", "start", "-p", "0"]);
  for (const name of [HEADER, HEADER.toUpperCase()]) {
    assert.deepEqual(await served({ [name]: PREVIEW_ID, "x-other": "kept" }), {
      skipsProxy: false, other: "kept", args: ["start", "-p", "0"],
    });
  }
});

test("the launcher starts from an install it cannot write to, without the bypass", async (t) => {
  const pkg = makeInstall(t);
  fs.chmodSync(path.join(pkg, ".next"), 0o500);
  const served = await start(t, pkg, ["bin/pi-web.js", "--no-open", "-H", "127.0.0.1", "-p", "0"]);
  assert.equal((await served({ [HEADER]: PREVIEW_ID })).skipsProxy, false);
  assert.deepEqual(fs.readdirSync(path.join(pkg, ".next")), []);
});

test("the Brotli launcher filters requests and upgrades before Next handles them", async (t) => {
  const pkg = makeInstall(t);
  fs.writeFileSync(path.join(pkg, ".next/static-brotli.cjs"), "exports.serveStaticBrotli = () => false;");
  fs.writeFileSync(path.join(pkg, "node_modules/next/index.js"), `
    const inspect = (req, upgrade) => JSON.stringify({ upgrade, header: req.headers[${JSON.stringify(HEADER)}] });
    module.exports = () => ({
      prepare: async () => {}, close: async () => {},
      getRequestHandler: () => (req, res) => res.end(inspect(req, false)),
      getUpgradeHandler: () => async (req, socket) => {
        socket.end('HTTP/1.1 200 OK\\r\\nConnection: close\\r\\n\\r\\n' + inspect(req, true));
      },
    });
  `);
  const served = await start(t, pkg, ["bin/pi-web.js", "--no-open", "-H", "127.0.0.1", "-p", "0"]);
  assert.deepEqual(await served({ [HEADER]: PREVIEW_ID }), { upgrade: false });
  assert.deepEqual(await served({ [HEADER]: PREVIEW_ID, Connection: "Upgrade", Upgrade: "websocket" }), { upgrade: true });
});

test("both npm start scripts go through the same entry", () => {
  const { scripts } = require("../package.json");
  for (const name of ["start", "start:lan"]) assert.match(scripts[name], /^node bin\/pi-web\.js\b/);
});
