import assert from "node:assert/strict";
import test from "node:test";
import { runConcurrentCases, shardCases } from "./concurrent-cases.mjs";

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("视口用例不超过并发上限，空出名额后才派发下一组", async () => {
  const gates = Array.from({ length: 4 }, () => Promise.withResolvers());
  const started = [];
  let active = 0;
  let peak = 0;
  const finished = runConcurrentCases([0, 1, 2, 3], 2, async (id) => {
    started.push(id);
    peak = Math.max(peak, ++active);
    await gates[id].promise;
    active--;
  });
  assert.deepEqual(started, [0, 1]);
  gates[0].resolve();
  await tick();
  assert.deepEqual(started, [0, 1, 2]);
  gates[1].resolve();
  await tick();
  assert.deepEqual(started, [0, 1, 2, 3]);
  gates[2].resolve();
  gates[3].resolve();
  await finished;
  assert.equal(peak, 2);
  assert.equal(active, 0);
});

test("失败后不再派发用例，等待另一组收尾后才抛出首个错误", async () => {
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const started = [];
  const original = new Error("首组失败");
  let settled = false;
  const finished = runConcurrentCases([0, 1, 2], 2, async (id) => {
    started.push(id);
    await (id === 0 ? first.promise : second.promise);
  });
  const rejected = assert.rejects(finished, (error) => error === original).finally(() => { settled = true; });
  first.reject(original);
  await tick();
  assert.deepEqual(started, [0, 1]);
  assert.equal(settled, false, "在途组仍需使用模型服务，不能提前结束并发调度");
  second.resolve();
  await rejected;
  assert.equal(settled, true);
  assert.deepEqual(started, [0, 1]);
});

test("并发数 1 可串行复现，空列表不调用用例，非法并发数直接拒绝", async () => {
  let active = 0;
  let count = 0;
  await runConcurrentCases([1, 2, 3], 1, async () => {
    assert.equal(++active, 1);
    await tick();
    count++;
    active--;
  });
  assert.equal(count, 3);
  await runConcurrentCases([], 2, () => assert.fail("空列表不应执行"));
  for (const concurrency of [0, -1, 1.5, NaN, Infinity]) {
    await assert.rejects(runConcurrentCases([1], concurrency, () => assert.fail("非法并发数不应执行")), /正整数/);
  }
});

test("独立进程分片完整覆盖全部视口，互不重复，非法分片直接拒绝", () => {
  const cases = Array.from({ length: 11 }, (_, index) => index);
  assert.equal(shardCases(cases, undefined), cases);
  const first = shardCases(cases, "1/2");
  const second = shardCases(cases, "2/2");
  assert.deepEqual(first, [0, 2, 4, 6, 8, 10]);
  assert.deepEqual(second, [1, 3, 5, 7, 9]);
  assert.deepEqual([...first, ...second].sort((a, b) => a - b), cases);
  assert.equal(new Set([...first, ...second]).size, cases.length);
  for (const shard of ["", "0/2", "3/2", "1/0", "1/12", "1.5/2", "1/Infinity", "1/9007199254740992"]) {
    assert.throws(() => shardCases(cases, shard), /编号\/总数/);
  }
});
