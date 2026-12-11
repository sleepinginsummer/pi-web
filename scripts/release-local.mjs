#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const RELEASE_WORKFLOWS = ["release-package.yml", "publish.yml"];
const REQUIRED_FILES = [
  ".next/BUILD_ID", ".next/server/app/page.js", "bin/pi-web.js", "bin/production-server.js",
  "bin/prepare-terminal.js", "scripts/patch-pi-sdk-extension-cache.mjs", "scripts/patch-pi-sdk-entry-storage.mjs",
  "lib/pi-sdk-extension-cache-patch.mjs", "lib/pi-sdk-entry-storage-patch.mjs",
];

export function githubRepoFromRemote(url) {
  const match = /^(?:https:\/\/github\.com\/|git@github\.com:)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(url.trim());
  assert.ok(match, "发布 remote 必须是 GitHub HTTPS 或 SSH 地址");
  return match[1];
}

export function releaseVersion(pkg, lock) {
  assert.equal(pkg.name, "@agegr/pi-web", "只能发布 pi-web 包");
  assert.match(pkg.version, /^\d+\.\d+\.\d+-merge\.\d+$/, "只能发布 fork 的 merge 版本");
  assert.equal(lock.version, pkg.version, "锁文件顶层版本不一致");
  assert.equal(lock.packages?.[""]?.version, pkg.version, "锁文件包版本不一致");
  return pkg.version;
}

export function assertPassingCI(run, sha) {
  assert.equal(run.headSha, sha, "CI 必须对应发布的完整提交，不能拿另一轮成功顶替");
  assert.equal(run.status, "completed", "CI 尚未完成");
  assert.equal(run.conclusion, "success", "CI 未通过");
  assert.ok(run.jobs?.some((job) => job.name === "checks"), "CI 缺少 checks 关卡");
  assert.ok(run.jobs?.some((job) => job.name === "e2e"), "CI 缺少完整 e2e 关卡");
  assert.ok(run.jobs.every((job) => job.conclusion === "success"), "CI 存在失败、取消或跳过的 job");
}

export function releaseEnvironment(source, agentDir) {
  const env = { ...source };
  // 从 pi-web 的 next dev 会话启动时会继承 TURBOPACK=auto，与发布脚本的 --webpack 冲突。
  delete env.TURBOPACK;
  // 英文只是历史 e2e 的构建夹具，正式发布必须恢复正常词典。
  delete env.PI_WEB_E2E_ENGLISH_FIXTURE;
  delete env.PI_WEB_RUNTIME_PACKAGE_ROOT;
  return { ...env, NODE_ENV: "production", NEXT_TELEMETRY_DISABLED: "1", PI_CODING_AGENT_DIR: agentDir };
}

export function assertReleasePack(pack, version) {
  assert.equal(pack.version, version, "打包版本与发布版本不一致");
  assert.equal(basename(pack.filename), pack.filename, "npm 包文件名不能包含目录");
  assert.ok(pack.filename.endsWith(".tgz"), "npm pack 未返回 tgz");
  const files = new Set(pack.files.map((file) => file.path));
  for (const file of REQUIRED_FILES) assert.ok(files.has(file), `发布包缺少 ${file}`);
  for (const file of files) {
    assert.ok(!/^\.next\/(cache|dev)\//.test(file), `发布包混入构建缓存：${file}`);
    assert.ok(!/(^|\/)\.env(?:$|\.)/.test(file), `发布包混入环境文件：${file}`);
    assert.ok(!file.startsWith("node_modules/"), "发布包不得携带本机 node_modules");
  }
}

export function assertUploadedAsset(release, filename, digest) {
  const asset = release.assets?.find((candidate) => candidate.name === filename);
  assert.equal(asset?.state, "uploaded", "Release 资源未完成上传");
  assert.equal(asset.digest, `sha256:${digest}`, "GitHub 上的包哈希与本机不一致，保留草稿并停止发布");
}

/** 草稿的网页地址可能是 untagged，按标签 REST 查询也可能 404；必须使用稳定的 Release ID。 */
export function releaseApiPath(release, repo) {
  const prefix = `https://api.github.com/repos/${repo}/releases/`;
  assert.ok(typeof release.apiUrl === "string" && release.apiUrl.startsWith(prefix), "Release API 地址与仓库不一致");
  const id = release.apiUrl.slice(prefix.length);
  assert.match(id, /^\d+$/, "Release API 地址缺少稳定 ID");
  return `repos/${repo}/releases/${id}`;
}

/** 仅临时停用原本开启的发布工作流，成功、失败或部分禁用后都恢复原状态。 */
export async function withSuspendedWorkflows(workflows, { disable, enable }, publish) {
  const restore = [];
  let failure = null;
  try {
    for (const workflow of workflows) {
      if (workflow.state !== "active") continue;
      // 先记恢复项：请求已生效但应答丢失时，也必须尝试恢复。
      restore.push(workflow.name);
      await disable(workflow.name);
    }
    await publish();
  } catch (error) {
    failure = { error };
  } finally {
    const errors = [];
    for (const name of restore.reverse()) {
      try { await enable(name); }
      catch (error) { errors.push(error); }
    }
    if (errors.length) {
      throw new AggregateError([...(failure === null ? [] : [failure.error]), ...errors], "发布流程结束，但恢复发布工作流失败，请手工检查");
    }
  }
  if (failure !== null) throw failure.error;
}

function options(argv) {
  const result = { commit: "HEAD", remote: "fork", publish: false, workRoot: tmpdir() };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--publish") result.publish = true;
    else if (arg === "--help") result.help = true;
    else {
      const key = { "--commit": "commit", "--remote": "remote", "--repo": "repo", "--notes": "notes", "--work-root": "workRoot" }[arg];
      assert.ok(key && argv[index + 1] && !argv[index + 1].startsWith("--"), `未知参数或缺少值：${arg}`);
      result[key] = argv[++index];
    }
  }
  if (result.publish) assert.ok(result.notes, "--publish 必须指定 --notes <发布说明.md>");
  return result;
}

export async function main(argv = process.argv.slice(2)) {
  const opts = options(argv);
  if (opts.help) {
    console.log("用法：node scripts/release-local.mjs [--commit HEAD] [--remote fork] [--repo owner/repo] [--work-root 目录] [--notes 说明.md] [--publish]\n默认只构建并验证；--publish 才推送标签并发布 GitHub Release。只支持 macOS/Linux，要求 git、gh、npm 和 Node.js >=22.19.0。");
    return;
  }
  assert.notEqual(process.platform, "win32", "请在 macOS/Linux 上发布；Windows 测试机只用于 e2e");
  const [major, minor] = process.versions.node.split(".").map(Number);
  assert.ok(major > 22 || (major === 22 && minor >= 19), "需要 Node.js >=22.19.0");
  const active = new Set();
  let interrupted = false;
  let log;
  let workDir;
  const interrupt = () => {
    interrupted = true;
    process.exitCode = 1;
    for (const child of active) {
      try { process.kill(-child.pid, "SIGTERM"); }
      catch (error) { if (error.code !== "ESRCH") console.error("停止发布子进程失败", error.message); }
    }
  };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);

  const run = async (command, args, { cwd, env = process.env, input, capture = false, allowFailure = false, restoring = false, logOutput = true } = {}) => {
    if (interrupted && !restoring) throw new Error("发布已被中止");
    const line = `$ ${command} ${args.join(" ")}\n`;
    process.stdout.write(line);
    log?.write(line);
    return new Promise((resolveResult, reject) => {
      const child = spawn(command, args, { cwd, env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
      active.add(child);
      const output = [];
      child.stdout.on("data", (chunk) => {
        if (capture) output.push(chunk);
        else process.stdout.write(chunk);
        if (logOutput) log?.write(chunk);
      });
      child.stderr.on("data", (chunk) => { process.stderr.write(chunk); log?.write(chunk); });
      child.once("error", (error) => { active.delete(child); reject(error); });
      child.once("close", (code, signal) => {
        active.delete(child);
        const stdout = Buffer.concat(output);
        if (code !== 0 && !allowFailure) reject(new Error(`${command} 失败：${signal ?? code}`));
        else resolveResult({ code, stdout });
      });
      child.stdin.on("error", (error) => { if (error.code !== "EPIPE") console.error("发布子进程输入失败", error.message); });
      child.stdin.end(input);
    });
  };
  const text = async (command, args, opts) => (await run(command, args, { ...opts, capture: true })).stdout.toString("utf8").trim();
  const json = async (command, args, opts) => JSON.parse(await text(command, args, opts));

  try {
    const source = await text("git", ["rev-parse", "--show-toplevel"]);
    const sha = await text("git", ["rev-parse", `${opts.commit}^{commit}`], { cwd: source });
    const remoteRepo = githubRepoFromRemote(await text("git", ["remote", "get-url", opts.remote], { cwd: source }));
    const repo = opts.repo || remoteRepo;
    assert.equal(repo, remoteRepo, "--repo 与推送 remote 不一致，拒绝向其它仓库发布");
    const pkg = JSON.parse(await text("git", ["show", `${sha}:package.json`], { cwd: source }));
    const lock = JSON.parse(await text("git", ["show", `${sha}:package-lock.json`], { cwd: source }));
    const version = releaseVersion(pkg, lock);
    const tag = `v${version}`;
    const notes = opts.notes ? resolve(opts.notes) : undefined;
    if (notes) await readFile(notes, "utf8");
    console.log(`固定发布提交：${sha}；版本：${version}；仓库：${repo}`);
    const runs = await json("gh", ["run", "list", "--repo", repo, "--workflow", "ci.yml", "--commit", sha, "--limit", "5", "--json", "databaseId,headSha,status,conclusion"]);
    const ci = runs.find((candidate) => candidate.headSha === sha);
    assert.ok(ci, "该提交没有 CI 记录，请先推送 main 并触发 CI");
    if (ci.status !== "completed") {
      // watch 偶尔会因网络错误提前退出，最终判断仍以同一 run 的实时结果为准。
      await run("gh", ["run", "watch", String(ci.databaseId), "--repo", repo, "--exit-status", "--interval", "30"], { allowFailure: true });
    }
    const verifiedCI = await json("gh", ["run", "view", String(ci.databaseId), "--repo", repo, "--json", "headSha,status,conclusion,jobs,url"]);
    assertPassingCI(verifiedCI, sha);

    await mkdir(resolve(opts.workRoot), { recursive: true });
    workDir = await mkdtemp(join(resolve(opts.workRoot), `pi-web-release-${version}-`));
    const app = join(workDir, "app");
    const artifacts = join(workDir, "artifacts");
    await mkdir(app);
    await mkdir(artifacts);
    log = createWriteStream(join(workDir, "release.log"));
    log.on("error", (error) => {
      console.error("发布日志写入失败：", error.message);
      log = undefined;
      interrupt();
    });
    console.log(`发布工作目录（保留）：${workDir}`);
    // 从不可变提交导出；不复制当前 node_modules、.next、未提交改动或被忽略的 .env.local。
    const archive = await run("git", ["archive", "--format=tar", sha], { cwd: source, capture: true, logOutput: false });
    await run("tar", ["-xf", "-", "-C", app], { input: archive.stdout });
    const env = releaseEnvironment(process.env, join(workDir, "agent"));
    await run("npm", ["ci", "--no-audit", "--no-fund"], { cwd: app, env: { ...env, NODE_ENV: "development" } });
    await run("npm", ["run", "build"], { cwd: app, env });
    const [pack] = await json("npm", ["pack", "--pack-destination", artifacts, "--json"], { cwd: app, env });
    assertReleasePack(pack, version);
    const tarball = join(artifacts, pack.filename);
    const digest = createHash("sha256").update(await readFile(tarball)).digest("hex");
    await run(process.execPath, [join(app, "scripts/verify-release.mjs"), tarball], { cwd: app, env });
    const result = { version, tag, commit: sha, ci: verifiedCI.url, tarball, sha256: digest, workDir, published: false };
    await writeFile(join(artifacts, "release.json"), JSON.stringify(result, null, 2) + "\n");

    if (opts.publish) {
      // 列表接口包含有权限查看的草稿；按标签的 REST 404 不能证明没有同名草稿。
      const existingIds = await text("gh", ["api", "--paginate", `repos/${repo}/releases?per_page=100`, "--jq", `.[] | select(.tag_name == "${tag}") | .id`]);
      assert.equal(existingIds, "", "该 Release 或草稿已存在，拒绝覆盖既有发布包");
      const localTag = await run("git", ["rev-parse", "--verify", `refs/tags/${tag}^{commit}`], { cwd: source, capture: true, allowFailure: true });
      if (localTag.code === 0) assert.equal(localTag.stdout.toString("utf8").trim(), sha, "本地版本标签指向另一提交");
      else await run("git", ["tag", "-a", tag, sha, "-m", `Release ${tag}`], { cwd: source });
      const workflows = await Promise.all(RELEASE_WORKFLOWS.map(async (name) => ({ name, state: (await json("gh", ["api", `repos/${repo}/actions/workflows/${name}`])).state })));
      await writeFile(join(artifacts, "workflow-state.json"), JSON.stringify({ commit: sha, tag, workflows }, null, 2) + "\n");
      await withSuspendedWorkflows(workflows, {
        disable: (name) => run("gh", ["workflow", "disable", name, "--repo", repo]),
        enable: (name) => run("gh", ["workflow", "enable", name, "--repo", repo], { restoring: true }),
      }, async () => {
        await run("git", ["push", opts.remote, `refs/tags/${tag}`], { cwd: source });
        await run("gh", ["release", "create", tag, tarball, "--repo", repo, "--verify-tag", "--title", tag, "--notes-file", notes, "--draft", "--prerelease"]);
        const draft = await json("gh", ["release", "view", tag, "--repo", repo, "--json", "apiUrl"]);
        const uploaded = await json("gh", ["api", releaseApiPath(draft, repo)]);
        assertUploadedAsset(uploaded, pack.filename, digest);
        await run("gh", ["release", "edit", tag, "--repo", repo, "--draft=false"]);
        result.published = true;
        result.url = `https://github.com/${repo}/releases/tag/${tag}`;
        // 即使随后恢复工作流失败，记录也必须反映 Release 已发布，不能引导人重复发包。
        await writeFile(join(artifacts, "release.json"), JSON.stringify(result, null, 2) + "\n");
      });
    }
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    if (workDir) console.error(`发布现场和日志已保留：${workDir}`);
    throw error;
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
    if (log) await new Promise((done) => log.end(done));
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error(error); process.exitCode = 1; });
}
