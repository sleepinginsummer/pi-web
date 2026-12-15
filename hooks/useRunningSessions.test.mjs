import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("./useRunningSessions.ts", import.meta.url), "utf8");

test("commits running snapshots through the stable Set helper", () => {
  assert.match(source, /import \{ stabilizeStringSet \} from "@\/lib\/stable-string-set"/);
  assert.match(source, /setRunningSessionIds\(\(current\) => stabilizeStringSet\(current, ids\)\)/);
});

test("pauses polling while the document is hidden", () => {
  assert.match(source, /document\.visibilityState !== "visible"/);
  assert.match(source, /document\.addEventListener\("visibilitychange", handleVisibilityChange\)/);
  assert.match(source, /controller\?\.abort\(\)/);
});

test("reads the sessions parked on an extension dialog from the same poll", () => {
  assert.match(source, /setAwaitingInputSessionIds\(\(current\) => stabilizeStringSet\(current, awaitingIds\)\)/);
  assert.ok(/commitSnapshot\(\s*data\.runningSessionIds \?\? \[\],\s*data\.awaitingInputSessionIds \?\? \[\],\s*data\.subagentsActiveSessionIds \?\? \[\],\s*data\.completionNotificationSuppressedSessionIds \?\? \[\],?\s*\)/.test(source), "同一次轮询应同步运行、等待输入、子代理和通知抑制集合");
  assert.ok(source.includes("setSuppressedCompletionSessionIds((current) => stabilizeStringSet(current, suppressedIds))"));
  assert.ok(source.includes("return { runningSessionIds, awaitingInputSessionIds, startingSessions, subagentsActiveSessionIds, recentSubagentSessionIds, suppressedCompletionSessionIds, backgroundActivity, sessionListVersion, getCompletionSummary, readAt, getUnreadMarkTime, getServerNow }"));
});
