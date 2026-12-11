// Mermaid 是一个带全局单例配置的库：`initialize` 改的是模块级状态，
// `render` 还会插入临时 DOM 节点做 SVG 排版测量。同一条消息里的多张图
// （以及渲染途中切换深浅色）如果各自 `initialize` + `render`，配置会互相
// 覆盖、测量容器也可能撞在一起，于是出现随机的渲染失败。
//
// 因此这里把加载、主题初始化和渲染都串成一条队列：同一时刻只有一次渲染，
// 主题只在真正变化时重新 `initialize`，模块本身只 import 一次。

type MermaidTheme = "dark" | "default";

export interface MermaidApi {
  initialize(config: Record<string, unknown>): void;
  parse(code: string, options: { suppressErrors: boolean }): Promise<unknown>;
  render(id: string, code: string): Promise<{ svg: string }>;
}

/** 渲染一张图，返回 SVG 字符串；失败时 reject。 */
export type MermaidRenderer = (code: string, isDark: boolean) => Promise<string>;

function diagramId(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? `mermaid-${crypto.randomUUID()}`
    : `mermaid-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/**
 * 用给定的模块加载器创建渲染入口（测试可注入假实现）。
 * 队列与主题状态属于这个入口，调用之间共享。
 */
export function createMermaidRenderer(load: () => Promise<MermaidApi>): MermaidRenderer {
  let loaded: Promise<MermaidApi> | null = null;
  let initializedTheme: MermaidTheme | null = null;
  // 队列只表示「上一次渲染结束了」，它的结果不影响下一个任务。
  let queue: Promise<unknown> = Promise.resolve();

  return (code: string, isDark: boolean) => {
    const task = queue.then(async () => {
      if (!loaded) {
        // 失败不缓存：chunk 加载失败后，下一张图还能再试一次。
        const pending = load();
        loaded = pending;
        pending.catch(() => {
          if (loaded === pending) loaded = null;
        });
      }
      const mermaid = await loaded;
      const theme: MermaidTheme = isDark ? "dark" : "default";
      if (initializedTheme !== theme) {
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: "strict",
          suppressErrorRendering: true,
          theme,
        });
        initializedTheme = theme;
      }

      const parsed = await mermaid.parse(code, { suppressErrors: true });
      if (!parsed) throw new Error("Invalid Mermaid diagram");

      const result = await mermaid.render(diagramId(), code);
      return result.svg;
    });
    // 一张图失败不能让排在它后面的图一起失败。
    queue = task.catch(() => undefined);
    return task;
  };
}

export const renderMermaidDiagram: MermaidRenderer = createMermaidRenderer(
  async () => (await import("mermaid")).default,
);
