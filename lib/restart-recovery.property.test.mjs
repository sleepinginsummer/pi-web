import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createJiti } from 'jiti';

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const recovery = await jiti.import('./restart-recovery.ts');

function isolatedRun(t) {
  const dir = mkdtempSync(join(tmpdir(), 'pi-recovery-property-'));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => {
    recovery.resetInterruptedRunsForTests();
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  assert.equal(recovery.getInterruptedRunsPath(), recovery.getInterruptedRunsPath(dir));
  t.mock.method(Date, 'now', () => 1_700_000_000_000);
  return sessionId => recovery.markSessionRunStarted({ sessionId, cwd: dir, sessionFile: fileURLToPath(import.meta.url) });
}

test('616d66f3 caf08ca7 同毫秒未结算的连续接管中，仅最新轮次能被认领一次', t => {
  const start = isolatedRun(t);
  for (const length of [1, 2, 3, 5, 8]) {
    for (const order of ['oldest', 'newest']) {
      const snapshots = [];
      for (let i = 0; i < length; i++) {
        start('A');
        snapshots.push(recovery.snapshotInterruptedRuns()[0]);
      }
      const latest = snapshots.at(-1);
      assert.equal(new Set(snapshots.map(run => run.startedAt)).size, length);
      recovery.resetInterruptedRunsForTests();
      if (order === 'newest') snapshots.reverse();
      for (const run of snapshots) {
        assert.deepEqual(recovery.claimInterruptedRun(run), run === latest ? latest : null);
        assert.equal(recovery.claimInterruptedRun(run), null);
      }
      assert.deepEqual(recovery.readInterruptedRuns(), []);
    }
  }
});

test('616d66f3 过期清理在 24 小时边界前后保持会话独立', t => {
  const start = isolatedRun(t);
  for (const delta of [-1, 0, 1]) {
    start('A');
    start('B');
    const now = Date.now() + recovery.MAX_RECOVERY_AGE_MS + delta;
    const records = recovery.snapshotInterruptedRuns({ now });
    assert.deepEqual(records.map(r => r.sessionId).sort(), delta > 0 ? [] : ['A', 'B']);
    recovery.markSessionRunSettled('A');
    assert.deepEqual(recovery.readInterruptedRuns().map(r => r.sessionId), delta > 0 ? [] : ['B']);
    recovery.markSessionRunSettled('B');
  }
});

test('caf08ca7 旧格式快照可恢复，但不能认领同时间的新格式标记', t => {
  const start = isolatedRun(t);
  const legacy = {
    sessionId: 'A', cwd: process.env.PI_CODING_AGENT_DIR,
    sessionFile: fileURLToPath(import.meta.url), startedAt: new Date(Date.now()).toISOString(),
  };
  writeFileSync(recovery.getInterruptedRunsPath(), JSON.stringify({ version: 1, runs: { A: legacy } }));
  assert.deepEqual(recovery.currentInterruptedRun(legacy), legacy);
  assert.deepEqual(recovery.claimInterruptedRun(legacy), legacy);
  start('A');
  const [current] = recovery.snapshotInterruptedRuns();
  assert.equal(current.startedAt, legacy.startedAt);
  assert.equal(recovery.claimInterruptedRun(legacy), null);
  assert.deepEqual(recovery.claimInterruptedRun(current), current);
});

test('caf08ca7 结算后同毫秒重启，旧快照不应认领新轮次', t => {
  const start = isolatedRun(t);
  start('A');
  const [old] = recovery.snapshotInterruptedRuns();
  recovery.markSessionRunSettled('A');
  start('A');
  const [next] = recovery.readInterruptedRuns();
  recovery.resetInterruptedRunsForTests();
  assert.equal(recovery.currentInterruptedRun(old), null);
  const claimed = recovery.claimInterruptedRun(old);
  assert.equal(claimed, null);
  assert.deepEqual(recovery.readInterruptedRuns(), [next]);
});
