import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";
import { fileURLToPath } from "node:url";

process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "pi-web-bg-secret-"));
const jiti = createJiti(import.meta.url, { alias: { "@": fileURLToPath(new URL("../", import.meta.url)) } });
const bg = await jiti.import("./background-commands.ts");
const ext = await jiti.import("./background-command-extension.ts");

const REF_DEMO = ["{{sec:", "demo}}"].join("");
const REDACTED = ["{{sec:", "redacted}}"].join("");
const wakes = [];
let wakeBehavior = async (input) => {
  wakes.push(input);
};
bg.setBackgroundCommandWakeForTests((input) => wakeBehavior(input));
const cwd = mkdtempSync(join(tmpdir(), "pi-web-bg-secret-cwd-"));

function fakeEvents() {
  const listeners = new Map();
  const emitted = [];
  return {
    emitted,
    on(channel, handler) {
      const list = listeners.get(channel) ?? [];
      list.push(handler);
      listeners.set(channel, list);
      return () => {
        const current = listeners.get(channel) ?? [];
        const index = current.indexOf(handler);
        if (index >= 0) current.splice(index, 1);
      };
    },
    emit(channel, data) {
      emitted.push({ channel, data });
      for (const handler of [...(listeners.get(channel) ?? [])]) handler(data);
    },
  };
}

function loadExtension({ events, sessionId, extensionCwd = cwd } = {}) {
  const tools = new Map();
  const handlers = new Map();
  const pi = {
    registerTool: (tool) => tools.set(tool.name, tool),
    getActiveTools: () => ["bash"],
    ...(events ? { events } : {}),
    on(event, handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {};
    },
  };
  ext.createBackgroundCommandExtension({ cwd: extensionCwd, isEnabled: () => true }).factory(pi);
  const ctx = { sessionManager: { getSessionId: () => sessionId } };
  for (const handler of handlers.get("session_start") ?? []) {
    handler({ reason: "startup" }, ctx);
  }
  const call = (name, params) => tools.get(name).execute("call-id", params, undefined, undefined, ctx);
  return { tools, call, ctx };
}

async function until(predicate, timeoutMs = 10_000) {
  const end = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function wakesFor(id) {
  return wakes.filter((wake) => wake.details.commandId === id);
}

test("重启 recovery 的带引用命令唤醒失败只记录固定无敏感原因", async () => {
  const id = "aaaa0001";
  writeFileSync(bg.getBackgroundCommandStorePath(), JSON.stringify({
    version: 1,
    commands: [{
      id,
      sessionId: "recover-ref",
      cwd,
      command: "echo '{{sec:demo}}'",
      status: "running",
      startedAt: Date.now() - 1000,
      delivery: "auto",
      checkIns: 0,
    }],
  }));
  const previous = wakeBehavior;
  wakeBehavior = async () => {
    throw new Error("recover-raw-leak-value");
  };
  try {
    bg.recoverBackgroundCommands();
    await until(() => bg.getBackgroundCommand(id)?.notifyError);
    const reason = bg.getBackgroundCommand(id).notifyError;
    assert.ok(reason);
    assert.ok(!reason.includes("recover-raw-leak-value"));
    assert.match(reason, /wake failed/i);
  } finally {
    wakeBehavior = previous;
  }
});

test("超过窗口且无换行时跳过当前行，后续分块的后缀不外露", async () => {
  const sessionId = "truncate-line-1";
  const events = fakeEvents();
  let releases = 0;
  events.on(ext.BACKGROUND_SECRET_RUNTIME_EVENT, (request) => {
    request.accept({
      expand: () => ({
        command: "printf '%*s' 600000 '' | tr ' ' a; sleep 0.2; printf 'suffix-leak-value\\n'; printf 'after-line\\n'",
        env: {},
      }),
      scrub: (value) => value,
      release: () => {
        releases += 1;
      },
    });
  });
  const { call } = loadExtension({ events, sessionId });
  const started = await call("bash_background", { command: "echo '{{sec:demo}}'" });
  assert.equal(started.isError, undefined);
  const id = started.content[0].text.match(/\[([0-9a-f]{8})\]/)[1];
  await until(() => bg.getBackgroundCommand(id).status === "exited");
  await until(() => wakesFor(id).length === 1);
  const lines = bg.readBackgroundCommandOutput(id) ?? [];
  assert.deepEqual(lines, ["after-line"]);
  assert.ok(!lines.join("\n").includes("suffix-leak-value"));
  assert.ok(!wakesFor(id)[0].content.includes("suffix-leak-value"));
  assert.equal(releases, 1);
});

test("带引用命令唤醒失败与 late error 只记录固定原因，无引用保留原错误", async () => {
  const SECRET = "synthetic-wake-failure-secret";
  const events = fakeEvents();
  const sessionRef = "wake-fail-ref";
  events.on(ext.BACKGROUND_SECRET_RUNTIME_EVENT, (request) => {
    request.accept({
      expand: () => ({ command: "true", env: {} }),
      scrub: (value) => value,
      release: () => {},
    });
  });
  const { call } = loadExtension({ events, sessionId: sessionRef });
  const previous = wakeBehavior;
  try {
    wakeBehavior = async () => {
      throw new Error(`raw-wake-error-${SECRET}`);
    };
    const failed = await call("bash_background", { command: "echo '{{sec:demo}}'" });
    const failedId = failed.content[0].text.match(/\[([0-9a-f]{8})\]/)[1];
    await until(() => bg.getBackgroundCommand(failedId).status === "exited");
    await until(() => bg.getBackgroundCommand(failedId).notifyError);
    const failedReason = bg.getBackgroundCommand(failedId).notifyError;
    assert.ok(!failedReason.includes(SECRET));
    assert.ok(!failedReason.includes("raw-wake-error"));
    assert.match(failedReason, /wake failed/i);

    wakeBehavior = async (input) => {
      setTimeout(() => input.onLateError?.(new Error(`raw-late-error-${SECRET}`)), 20);
    };
    const late = await call("bash_background", { command: "echo '{{sec:demo}}'" });
    const lateId = late.content[0].text.match(/\[([0-9a-f]{8})\]/)[1];
    await until(() => bg.getBackgroundCommand(lateId).status === "exited");
    await until(() => bg.getBackgroundCommand(lateId).notifyError);
    const lateReason = bg.getBackgroundCommand(lateId).notifyError;
    assert.ok(!lateReason.includes(SECRET));
    assert.ok(!lateReason.includes("raw-late-error"));
    assert.match(lateReason, /wake failed/i);

    wakeBehavior = async () => {
      throw new Error("plain wake failure");
    };
    const plain = await call("bash_background", { command: "true" });
    const plainId = plain.content[0].text.match(/\[([0-9a-f]{8})\]/)[1];
    await until(() => bg.getBackgroundCommand(plainId).status === "exited");
    await until(() => bg.getBackgroundCommand(plainId).notifyError);
    assert.match(bg.getBackgroundCommand(plainId).notifyError, /plain wake failure/);
  } finally {
    wakeBehavior = previous;
  }
});

test("带引用后台命令：运行中不暴露未完成行，完成时固化脱敏结果并立即释放", async () => {
  const SECRET = "hidden-value-7c9d2f";
  const sessionId = "secret-run-1";
  const events = fakeEvents();
  let releases = 0;
  events.on(ext.BACKGROUND_SECRET_RUNTIME_EVENT, (request) => {
    request.accept({
      expand: () => ({
        command: "printf 'safe-line\\n'; printf 'hidden-'; sleep 0.45; printf 'value-7c9d2f\\n'",
        env: {},
      }),
      scrub: (value) => typeof value === "string" ? value.split(SECRET).join(REF_DEMO) : value,
      release: () => {
        releases += 1;
      },
    });
  });
  const { call } = loadExtension({ events, sessionId });
  const started = await call("bash_background", { command: "echo '{{sec:demo}}' # {{sec:demo}}" });
  assert.equal(started.isError, undefined);
  const id = started.content[0].text.match(/\[([0-9a-f]{8})\]/)[1];

  await until(() => (bg.readBackgroundCommandOutput(id) ?? []).includes("safe-line"));
  const running = bg.readBackgroundCommandOutput(id) ?? [];
  assert.deepEqual(running, ["safe-line"]);
  assert.ok(!running.join("\n").includes("hidden-"));
  const internal = globalThis.__piWebBackgroundCommands.get(id);
  assert.deepEqual(internal.lines, []);
  assert.equal(internal.partial, "");
  assert.equal(internal.snapshot.command, "echo '{{sec:demo}}' # {{sec:demo}}");
  assert.ok(!JSON.stringify(internal.snapshot).includes(SECRET));

  await until(() => bg.getBackgroundCommand(id).status === "exited");
  assert.equal(releases, 1);
  const finished = bg.readBackgroundCommandOutput(id) ?? [];
  assert.deepEqual(finished, ["safe-line", REF_DEMO]);
  assert.ok(!finished.join("\n").includes(SECRET));
  const outputView = await call("bash_background_output", { id });
  assert.ok(!outputView.content[0].text.includes(SECRET));
  assert.ok(outputView.content[0].text.includes(REF_DEMO));
  await until(() => wakesFor(id).length === 1);
  assert.ok(!wakesFor(id)[0].content.includes(SECRET));
  assert.ok(wakesFor(id)[0].content.includes(REF_DEMO));
  assert.equal(releases, 1, "完成后立即释放，不等记录淘汰");
});

test("无可用 runtime 的旧宿主明确拒绝，不执行模板", async () => {
  const sessionId = "old-vault-1";
  const events = fakeEvents();
  const before = bg.listBackgroundCommands({ sessionId }).length;
  const { call } = loadExtension({ events, sessionId });
  const result = await call("bash_background", { command: "echo '{{sec:demo}}'" });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Refusing to run the literal template/);
  assert.equal(bg.listBackgroundCommands({ sessionId }).length, before);
  assert.ok(events.emitted.some((item) => item.channel === ext.BACKGROUND_SECRET_RUNTIME_EVENT));
});

test("无引用不查询 runtime，有引用时才取回并使用环境变量展开", async () => {
  const SECRET = "background-secret-4f8a1c";
  const sessionId = "env-expand-1";
  const events = fakeEvents();
  let requests = 0;
  let releases = 0;
  events.on(ext.BACKGROUND_SECRET_RUNTIME_EVENT, (request) => {
    requests += 1;
    assert.ok(!JSON.stringify(request).includes(SECRET));
    request.accept({
      expand: () => ({
        command: "printf '%s\\n' \"$BG_TEST_SECRET\"",
        env: { BG_TEST_SECRET: SECRET },
      }),
      scrub: (value) => typeof value === "string" ? value.split(SECRET).join(REF_DEMO) : value,
      release: () => {
        releases += 1;
      },
    });
  });
  const { call } = loadExtension({ events, sessionId });
  const plain = await call("bash_background", { command: "true" });
  assert.equal(plain.isError, undefined);
  assert.equal(requests, 0);
  const plainId = plain.content[0].text.match(/\[([0-9a-f]{8})\]/)[1];
  await until(() => bg.getBackgroundCommand(plainId).status === "exited");

  const started = await call("bash_background", { command: "echo '{{sec:demo}}'", label: `run ${SECRET}` });
  assert.equal(started.isError, undefined);
  assert.equal(requests, 1);
  const id = started.content[0].text.match(/\[([0-9a-f]{8})\]/)[1];
  await until(() => bg.getBackgroundCommand(id).status === "exited");
  await until(() => wakesFor(id).length === 1);
  const snapshot = bg.getBackgroundCommand(id);
  assert.equal(snapshot.command, "echo '{{sec:demo}}'");
  assert.ok(!(snapshot.label ?? "").includes(SECRET));
  assert.ok(!JSON.stringify(snapshot).includes(SECRET));
  const stored = readFileSync(bg.getBackgroundCommandStorePath(), "utf8");
  assert.ok(!stored.includes(SECRET));
  assert.ok(!stored.includes("$BG_TEST_SECRET"));
  assert.equal(releases, 1);
  const output = bg.readBackgroundCommandOutput(id) ?? [];
  assert.deepEqual(output, [REF_DEMO]);
  assert.ok(!wakesFor(id)[0].content.includes(SECRET));
  assert.ok(wakesFor(id)[0].content.includes(REF_DEMO));
});

test("运行失败的错误与唤醒内容同样脱敏", async () => {
  const SECRET = "error-secret-9d4e2a";
  const sessionId = "error-run-1";
  const events = fakeEvents();
  let releases = 0;
  events.on(ext.BACKGROUND_SECRET_RUNTIME_EVENT, (request) => {
    request.accept({
      expand: () => ({ command: "true", env: {} }),
      scrub: (value) => typeof value === "string"
        ? value.split(SECRET).join(REF_DEMO).split("ENOENT").join(REDACTED)
        : value,
      release: () => {
        releases += 1;
      },
    });
  });
  const missingCwd = join(cwd, `missing-${SECRET}`);
  const { call } = loadExtension({ events, sessionId, extensionCwd: missingCwd });
  const started = await call("bash_background", { command: "echo '{{sec:demo}}'" });
  assert.equal(started.isError, undefined);
  const id = started.content[0].text.match(/\[([0-9a-f]{8})\]/)[1];
  await until(() => bg.getBackgroundCommand(id).status === "failed");
  const snapshot = bg.getBackgroundCommand(id);
  assert.ok(snapshot.error);
  assert.ok(!snapshot.error.includes(SECRET));
  assert.ok(!snapshot.error.includes("ENOENT"));
  assert.equal(releases, 1);
  await until(() => wakesFor(id).length === 1);
  assert.ok(!wakesFor(id)[0].content.includes(SECRET));
  assert.ok(!wakesFor(id)[0].content.includes("ENOENT"));
});

test("宿主同步回应无数据能力查询，且只回应同会话", () => {
  const events = fakeEvents();
  const sessionId = "caps-1";
  loadExtension({ events, sessionId });
  let reply;
  let answered = false;
  events.emit(ext.BACKGROUND_SECRET_CAPABILITY_EVENT, {
    sessionId,
    accept(value) {
      answered = true;
      reply = value;
    },
  });
  assert.equal(answered, true);
  assert.deepEqual(reply, { version: 1 });

  let wrong;
  events.emit(ext.BACKGROUND_SECRET_CAPABILITY_EVENT, {
    sessionId: "other",
    accept(value) {
      wrong = value;
    },
  });
  assert.equal(wrong, undefined);
});

test("startBackgroundCommand 直接拒绝带引用但没有 runtime 的命令，也拒绝被阻止的展开", () => {
  assert.throws(
    () => bg.startBackgroundCommand({ sessionId: "direct-1", cwd, command: "echo '{{sec:demo}}'" }),
    /Refusing to run the literal template/,
  );
  assert.throws(
    () => bg.startBackgroundCommand({
      sessionId: "direct-2",
      cwd,
      command: "echo '{{sec:demo}}'",
      secretRuntime: {
        expand: () => ({ blocked: "sec:demo not found" }),
        scrub: (value) => value,
      },
    }),
    /sec:demo not found/,
  );
  assert.equal(bg.listBackgroundCommands({ sessionId: "direct-2" }).length, 0);
});
