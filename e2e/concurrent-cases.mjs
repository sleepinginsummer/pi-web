/** 有限并发执行独立用例；失败后不再派发新用例，并等在途用例结束后才向上报错。 */
export async function runConcurrentCases(items, concurrency, run) {
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
    throw new Error("e2e 并发数必须是正整数");
  }
  let next = 0;
  let failure = null;
  const worker = async () => {
    while (failure === null) {
      const index = next++;
      if (index >= items.length) return;
      try {
        await run(items[index], index);
      } catch (error) {
        // 不能让 Promise.all 提前拒绝，否则调用方的 finally 会关掉其他用例仍在使用的模型服务。
        failure ??= { error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  if (failure !== null) throw failure.error;
}

/** 按固定序号分片，每个视口恰好归属一个独立后端进程。分片编号从 1 开始。 */
export function shardCases(items, shard) {
  if (shard === undefined) return items;
  const match = /^(\d+)\/(\d+)$/.exec(shard);
  const index = Number(match?.[1]);
  const total = Number(match?.[2]);
  if (!Number.isSafeInteger(index) || !Number.isSafeInteger(total) || index < 1 || total < 1 || index > total || total > items.length) {
    throw new Error("E2E_LAYOUT_SHARD 必须是有效的编号/总数，且分片数不能多于视口数");
  }
  return items.filter((_, position) => position % total === index - 1);
}
