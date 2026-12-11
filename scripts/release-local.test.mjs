import assert from "node:assert/strict";
import test from "node:test";
import { assertPassingCI, assertReleasePack, assertUploadedAsset, githubRepoFromRemote, releaseApiPath, releaseEnvironment, releaseVersion, withSuspendedWorkflows } from "./release-local.mjs";

const sha = "1".repeat(40);
const version = "0.20.0-merge.26";
const pack = () => ({ version, filename: `agegr-pi-web-${version}.tgz`, files: [
  ".next/BUILD_ID", ".next/server/app/page.js", "bin/pi-web.js", "bin/production-server.js", "bin/prepare-terminal.js",
  "scripts/patch-pi-sdk-extension-cache.mjs", "scripts/patch-pi-sdk-entry-storage.mjs",
  "lib/pi-sdk-extension-cache-patch.mjs", "lib/pi-sdk-entry-storage-patch.mjs",
].map((path) => ({ path })) });

test("发布必须核对同一完整提交的 checks 和 e2e，失败、取消、未完成均拒绝", () => {
  const run = { headSha: sha, status: "completed", conclusion: "success", jobs: [{ name: "checks", conclusion: "success" }, { name: "e2e", conclusion: "success" }] };
  assert.doesNotThrow(() => assertPassingCI(run, sha));
  assert.throws(() => assertPassingCI(run, "2".repeat(40)), /完整提交/);
  assert.throws(() => assertPassingCI({ ...run, status: "in_progress" }, sha), /尚未完成/);
  assert.throws(() => assertPassingCI({ ...run, conclusion: "failure" }, sha), /未通过/);
  assert.throws(() => assertPassingCI({ ...run, jobs: [run.jobs[0]] }, sha), /e2e/);
  for (const conclusion of ["failure", "cancelled", "skipped"]) {
    assert.throws(() => assertPassingCI({ ...run, jobs: [run.jobs[0], { name: "e2e", conclusion }] }, sha), /失败、取消或跳过/);
  }
});

test("隔离构建清掉继承的 Turbopack 和英文夹具，原进程环境与普通代理变量不变", () => {
  const source = { TURBOPACK: "auto", PI_WEB_E2E_ENGLISH_FIXTURE: "1", PI_WEB_RUNTIME_PACKAGE_ROOT: "/runtime", PI_CODING_AGENT_DIR: "/real-agent", NODE_ENV: "development", HTTPS_PROXY: "http://127.0.0.1:7890" };
  const env = releaseEnvironment(source, "/isolated-agent");
  assert.equal(env.TURBOPACK, undefined);
  assert.equal(env.PI_WEB_E2E_ENGLISH_FIXTURE, undefined);
  assert.equal(env.PI_WEB_RUNTIME_PACKAGE_ROOT, undefined);
  assert.equal(env.PI_CODING_AGENT_DIR, "/isolated-agent");
  assert.equal(env.NODE_ENV, "production");
  assert.equal(env.HTTPS_PROXY, source.HTTPS_PROXY);
  assert.equal(source.TURBOPACK, "auto");
  assert.equal(source.PI_CODING_AGENT_DIR, "/real-agent");
});

test("发布包必须包含实际服务产物，并拒绝开发缓存、环境文件和本机依赖", () => {
  assert.doesNotThrow(() => assertReleasePack(pack(), version));
  assert.throws(() => assertReleasePack({ ...pack(), version: "0.20.0-merge.25" }, version), /版本/);
  assert.throws(() => assertReleasePack({ ...pack(), files: [] }, version), /缺少/);
  for (const path of [".next/cache/trace", ".next/dev/lock", ".env.local", "bin/.env", "node_modules/native.node"]) {
    assert.throws(() => assertReleasePack({ ...pack(), files: [...pack().files, { path }] }, version), /混入|不得携带/);
  }
});

test("版本与 remote 校验拒绝混用锁文件、上游版本和非 GitHub 地址", () => {
  const pkg = { name: "@agegr/pi-web", version };
  const lock = { version, packages: { "": { version } } };
  assert.equal(releaseVersion(pkg, lock), version);
  assert.throws(() => releaseVersion({ ...pkg, version: "0.20.0" }, lock), /merge/);
  assert.throws(() => releaseVersion(pkg, { ...lock, version: "different" }), /锁文件/);
  assert.throws(() => releaseVersion(pkg, { version, packages: {} }), /锁文件包版本/);
  for (const url of ["https://github.com/sleepinginsummer/pi-web.git", "git@github.com:sleepinginsummer/pi-web.git", "https://github.com/sleepinginsummer/pi-web"]) {
    assert.equal(githubRepoFromRemote(url), "sleepinginsummer/pi-web");
  }
  assert.throws(() => githubRepoFromRemote("https://example.invalid/pi-web.git"), /GitHub/);
});

test("发布失败也恢复两个原本开启的工作流，原本关闭的保持关闭", async () => {
  const events = [];
  const workflows = [{ name: "package", state: "active" }, { name: "upstream", state: "disabled_manually" }, { name: "other", state: "active" }];
  const error = new Error("上传失败");
  await assert.rejects(withSuspendedWorkflows(workflows, {
    disable: async (name) => { events.push(`disable:${name}`); },
    enable: async (name) => { events.push(`enable:${name}`); },
  }, async () => { events.push("publish"); throw error; }), (actual) => actual === error);
  assert.deepEqual(events, ["disable:package", "disable:other", "publish", "enable:other", "enable:package"]);
});

test("禁用请求应答丢失时也恢复；一次恢复失败不阻止恢复其余工作流", async () => {
  const events = [];
  const workflows = [{ name: "first", state: "active" }, { name: "second", state: "active" }];
  const network = new Error("应答丢失");
  await assert.rejects(withSuspendedWorkflows(workflows, {
    disable: async (name) => { events.push(`disable:${name}`); if (name === "second") throw network; },
    enable: async (name) => { events.push(`enable:${name}`); if (name === "second") throw new Error("恢复失败"); },
  }, async () => assert.fail("不能继续发布")), (error) => error instanceof AggregateError && error.errors.includes(network));
  assert.deepEqual(events, ["disable:first", "disable:second", "enable:second", "enable:first"]);
});

test("成功发布后同样恢复工作流", async () => {
  const events = [];
  await withSuspendedWorkflows([{ name: "package", state: "active" }], {
    disable: async (name) => { events.push(`disable:${name}`); },
    enable: async (name) => { events.push(`enable:${name}`); },
  }, async () => { events.push("published"); });
  assert.deepEqual(events, ["disable:package", "published", "enable:package"]);
});

test("上传资源必须完成且哈希相同，缺失、上传中或不匹配都不能发布草稿", () => {
  const filename = "pi-web.tgz";
  const digest = "a".repeat(64);
  const asset = { name: filename, state: "uploaded", digest: `sha256:${digest}` };
  assert.doesNotThrow(() => assertUploadedAsset({ assets: [asset] }, filename, digest));
  assert.throws(() => assertUploadedAsset({ assets: [] }, filename, digest), /未完成上传/);
  assert.throws(() => assertUploadedAsset({ assets: [{ ...asset, state: "new" }] }, filename, digest), /未完成上传/);
  assert.throws(() => assertUploadedAsset({ assets: [asset] }, filename, "b".repeat(64)), /哈希/);
});

test("草稿核验使用 Release API 的稳定 ID，不从 tag 或 untagged 网页地址推导接口", () => {
  const repo = "sleepinginsummer/pi-web";
  const draft = { isDraft: true, url: "https://github.com/sleepinginsummer/pi-web/releases/tag/untagged-example", apiUrl: "https://api.github.com/repos/sleepinginsummer/pi-web/releases/477791812" };
  assert.equal(releaseApiPath(draft, repo), "repos/sleepinginsummer/pi-web/releases/477791812");
  assert.throws(() => releaseApiPath({ apiUrl: "https://api.github.com/repos/another/repo/releases/1" }, repo), /仓库不一致/);
  assert.throws(() => releaseApiPath({ apiUrl: "https://api.github.com/repos/sleepinginsummer/pi-web/releases/tags/v0.20.0-merge.26" }, repo), /稳定 ID/);
  assert.throws(() => releaseApiPath({ apiUrl: draft.apiUrl + "?unexpected=1" }, repo), /稳定 ID/);
});
