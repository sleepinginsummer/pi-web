import { LatestRequestGate } from "./latest-request-gate";

export type LatestContextResult<T> =
  | { committed: true; value: T }
  | { committed: false };

/**
 * 管理按会话互斥的异步上下文加载。
 * 新任务会取消同一会话的旧任务，并在 finally 中统一释放请求和 generation。
 */
export class LatestContextLoader {
  private readonly gate = new LatestRequestGate();
  private readonly controllers = new Map<string, AbortController>();

  private readonly pending = new Map<string, Promise<void>>();
  async run<T, R>(
    key: string,
    task: (signal: AbortSignal) => Promise<T>,
    commit: (value: T) => R,
    // 只为编译期约束：commit 允许异步时这个 rest 参数是必填项，调用方就传不进来。
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- 编译期约束，运行时不读
    ...syncGuard: R extends PromiseLike<unknown> ? ["commit 回调必须同步"] : []
  ): Promise<LatestContextResult<R>> {
    this.controllers.get(key)?.abort();
    const controller = new AbortController();
    this.controllers.set(key, controller);
    const generation = this.gate.begin(key);
    const settled = Promise.withResolvers<void>();
    this.pending.set(key, settled.promise);

    try {
      const value = await task(controller.signal);
      if (controller.signal.aborted || !this.gate.isLatest(key, generation)) return { committed: false };
      // commit 不得异步；最新性检查与状态提交必须处于同一个同步执行段。
      return { committed: true, value: commit(value) };
    } catch (error) {
      if (controller.signal.aborted || !this.gate.isLatest(key, generation)) return { committed: false };
      throw error;
    } finally {
      if (this.controllers.get(key) === controller) this.controllers.delete(key);
      this.gate.finish(key);
      if (this.pending.get(key) === settled.promise) this.pending.delete(key);
      settled.resolve();
    }
  }

  whenIdle(key: string): Promise<void> | undefined {
    return this.pending.get(key);
  }
  cancel(key: string): void {
    this.controllers.get(key)?.abort();
    this.controllers.delete(key);
    this.gate.invalidate(key);
  }

  /** 诊断当前未释放的会话请求数量，不参与业务控制流。 */
  get activeCount(): number {
    return this.controllers.size;
  }
}
