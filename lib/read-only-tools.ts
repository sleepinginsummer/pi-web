import { createCodemodeExtension, type AgentSession, type ExtensionAPI, type ToolDefinition, type ToolInfo } from "@earendil-works/pi-coding-agent";
import { readSessionToolSelection } from "./session-tool-selection";
import type { SessionEntry } from "./types";

const READ_TOOLS = new Set(["read", "grep", "find", "ls"]);
const SAFE_TOOLS = new Set([
  ...READ_TOOLS, "ffgrep", "fffind", "ask_user_question", "todo",
  "goal_complete", "goal_blocked", "goal_wait", "sec_list",
  "server_list", "server_logs", "bash_background_output", "schedule_list",
]);
const FORBIDDEN_TOOLS = new Set([
  "bash", "powershell", "edit", "write", "replace", "replace_match", "insert", "copy", "move", "undo_last_change",
  "server_start", "server_stop", "bash_background", "bash_background_stop",
  "schedule_create", "schedule_update", "schedule_delete", "sec_request", "sec_remark",
  "review_session", "js", "js_reset", "Agent", "get_subagent_result", "steer_subagent", "stop_subagent",
]);
const MAGPIE_READ_TARGETS = new Set([
  "magpie_web_search__web_search", "magpie_web_search__web_fetch",
  "magpie_artifacts__artifact_guide", "magpie_artifacts__read_artifact", "magpie_artifacts__list_artifacts",
]);
const FORBIDDEN_MCP_TARGETS = new Set([
  "run_code", "magpie_run_code", "publish_artifact", "share_artifact", "delete_artifact", "artifact_data", "open_artifact",
  "generate_image", "generate_video", "generation_result",
]);
const DISCOVERY_KEYS = new Set(["search", "describe", "instructions", "server", "includeSchemas", "limit", "offset", "regex", "searchMode"]);

type PolicyTool = Pick<ToolInfo, "name"> & Partial<Pick<ToolInfo, "sourceInfo" | "annotations" | "namespace" | "exposure">>;
const SESSION_POLICIES = new WeakMap<object, ReadOnlyToolPolicy>();

/** 存活 wrapper 已同步预设；工具调用不必为每一次读取复制大会话的全部历史。 */
export function sessionHasReadOnlyTools(manager: Pick<AgentSession["sessionManager"], "getEntries">): boolean {
  const policy = SESSION_POLICIES.get(manager);
  return policy ? policy.enabled : isReadOnlyToolSelection(readSessionToolSelection(manager.getEntries() as unknown as SessionEntry[]));
}

export function isReadOnlyToolSelection(tools: readonly string[] | undefined): boolean {
  return tools !== undefined && tools.length > 0 && tools.every((name) => READ_TOOLS.has(name));
}

function adapterTool(tool: PolicyTool): boolean {
  return /(?:^|\/)pi-mcp-adapter\/(?:src\/)?index\.[cm]?[jt]s$/.test(tool.sourceInfo?.path?.replaceAll("\\", "/") ?? "");
}

export function isReadOnlyGateway(tool: PolicyTool): boolean {
  return adapterTool(tool) && (tool.name === "mcp" || (tool.name.startsWith("mcp__") && !tool.name.slice(5).includes("__")));
}

function magpieTarget(name: string): string {
  // 适配原始 MCP 名字、代理前缀和 codemode 标识符；仅接受列出的完整工具名。
  return name.replace(/^mcp__magpie__/, "").replace(/^magpie_magpie-/, "magpie-").replaceAll("-", "_");
}

export function isAllowedReadOnlyTool(tool: PolicyTool): boolean {
  if (tool.exposure === "hidden") return false;
  if (FORBIDDEN_TOOLS.has(tool.name)) return false;
  if (SAFE_TOOLS.has(tool.name)) return true;
  if (tool.name === "codemode") return tool.sourceInfo?.path === "builtin:codemode";
  if (tool.name === "tool_search") return tool.sourceInfo?.path === "builtin:tool-search";
  if (isReadOnlyGateway(tool)) return true;
  const leaf = tool.name.split("__").at(-1)!;
  if (FORBIDDEN_MCP_TARGETS.has(leaf)) return false;
  if (tool.name.startsWith("mcp__magpie__") && MAGPIE_READ_TARGETS.has(magpieTarget(tool.name))) return true;
  return tool.annotations?.readOnlyHint === true;
}

export function readOnlyToolBlockReason(name: string): string {
  return `This session uses a read-only tool selection. Tool "${name}" is not allowed because it can change files, run commands, change external state, or has not been confirmed read-only.`;
}

/** 代理本身可查目录，但每次执行都必须检查目标；不能把任意代码或混合读写工具交给远端执行。 */
export function isAllowedReadOnlyGatewayCall(tool: PolicyTool, input: Record<string, unknown>, tools: readonly PolicyTool[]): boolean {
  if (!isReadOnlyGateway(tool)) return false;
  if (typeof input.tool !== "string") {
    return tool.name === "mcp" && Object.keys(input).every((key) => DISCOVERY_KEYS.has(key));
  }
  if (Object.keys(input).some((key) => !["tool", "args", "server"].includes(key))) return false;
  const server = tool.name === "mcp" ? input.server : tool.name.slice("mcp__".length);
  if (server !== undefined && typeof server !== "string") return false;
  // Magpie 的代理模式可能尚未注册单项工具，使用已核对过的完整目标名单。
  if (server === "magpie" && MAGPIE_READ_TARGETS.has(magpieTarget(input.tool))) return true;
  const candidates = tools.filter((candidate) => {
    if (isReadOnlyGateway(candidate)) return false;
    if (server && candidate.namespace?.name !== `mcp__${server}` && !candidate.name.startsWith(`mcp__${server}__`)) return false;
    return candidate.name === input.tool || (typeof server === "string" && candidate.name === `mcp__${server}__${input.tool}`);
  });
  return candidates.length === 1 && isAllowedReadOnlyTool(candidates[0]);
}

function readOnlyGatewayParameters(definition: ToolDefinition, tool: PolicyTool): ToolDefinition["parameters"] {
  const schema = definition.parameters as { properties?: Record<string, unknown>; required?: string[] };
  const keys = tool.name === "mcp" ? new Set([...DISCOVERY_KEYS, "tool", "args"]) : new Set(["tool", "args"]);
  return {
    ...definition.parameters,
    properties: Object.fromEntries(Object.entries(schema.properties ?? {}).filter(([key]) => keys.has(key))),
    required: (schema.required ?? []).filter((key) => keys.has(key)),
    additionalProperties: false,
  } as ToolDefinition["parameters"];
}

/**
 * 只使用 SDK 导出的扩展注册表和公共工具 setter。
 * exposure=hidden 同时移除声明与嵌套调用；仅隐藏声明仍可被 codemode 调用，不足以限制只读模式。
 */
export class ReadOnlyToolPolicy {
  private readOnly = false;
  private readonly suppressed = new Set<string>();
  private readonly decorated = new WeakSet<ToolDefinition>();
  private readonly runtimes = new WeakMap<object, Set<string>>();
  private readonly setActive: AgentSession["setActiveToolsByName"];
  private refreshing = false;

  constructor(private readonly session: AgentSession) {
    SESSION_POLICIES.set(session.sessionManager, this);
    this.setActive = session.setActiveToolsByName.bind(session);
    session.setActiveToolsByName = (names) => {
      const tools = new Map(session.getAllTools().map((tool) => [tool.name, tool]));
      this.setActive(this.readOnly ? names.filter((name) => isAllowedReadOnlyTool(tools.get(name) ?? { name })) : names);
    };
    this.refresh();
  }

  get enabled(): boolean { return this.readOnly; }
  refresh(): void {
    if (this.refreshing) return;
    this.refreshing = true;
    try {
      const entries = this.session.sessionManager.getEntries() as unknown as SessionEntry[];
      const wasReadOnly = this.readOnly;
      const active = this.session.getActiveToolNames();
      const before = new Map(this.session.getAllTools().map((tool) => [tool.name, tool]));
      this.readOnly = isReadOnlyToolSelection(readSessionToolSelection(entries));
      if (this.readOnly) for (const name of active) {
        if (!isAllowedReadOnlyTool(before.get(name) ?? { name })) this.suppressed.add(name);
      }
      const resources = this.session.resourceLoader.getExtensions();
      const { runtime, extensions } = resources;
      // 首次接管（含重载）以 SDK 已恢复的激活状态为准，不能用默认值复活历史上关闭的工具。
      const knownNames = this.runtimes.get(runtime)
        ?? new Set(extensions.flatMap((extension) => [...extension.tools.keys()]));
      const decorate = () => {
        const activeNames = new Set(this.session.getActiveToolNames());
        const presentNames = new Set<string>();
        for (const extension of extensions) {
          for (const [name, registered] of extension.tools) {
            presentNames.add(name);
            const newlyRegistered = !knownNames.has(name);
            knownNames.add(name);
            const definition = registered.definition;
            if (this.decorated.has(definition)) continue;
            const info: PolicyTool = { ...definition, sourceInfo: registered.sourceInfo };
            if (this.readOnly && !isAllowedReadOnlyTool(info)
              && (activeNames.has(name) || (newlyRegistered && definition.defaultActive !== false && ["direct", "model-only"].includes(definition.exposure ?? "direct")))) {
              this.suppressed.add(name);
            }
            const safeCodemode = name === "codemode" && info.sourceInfo?.path === "builtin:codemode"
              ? this.readOnlyCodemode(runtime) : undefined;
            const gatewayParameters = isReadOnlyGateway(info) ? readOnlyGatewayParameters(definition, info) : undefined;
            const isReadOnly = () => this.readOnly;
            const wrapped: ToolDefinition = {
              ...definition,
              get exposure() { return isReadOnly() && !isAllowedReadOnlyTool(info) ? "hidden" : definition.exposure; },
              get description() {
                if (!isReadOnly()) return definition.description;
                return safeCodemode?.description ?? (gatewayParameters
                  ? "Read-only MCP gateway: view server status, search and describe tools, or call an approved read-only target."
                  : definition.description);
              },
              get parameters() { return isReadOnly() && gatewayParameters ? gatewayParameters : definition.parameters; },
              // 保留原扩展的 prepareLoadout，复用它在本轮开始时记录的工具列表。
              execute: (id, params, signal, update, ctx) => {
                if (isReadOnly() && (!isAllowedReadOnlyTool(info)
                  || (isReadOnlyGateway(info) && !isAllowedReadOnlyGatewayCall(info, params as Record<string, unknown>, this.session.getAllTools())))) {
                  console.warn("[pi-web] read-only tool blocked", { sessionId: this.session.sessionId, tool: name });
                  throw new Error(readOnlyToolBlockReason(name));
                }
                return (isReadOnly() && safeCodemode ? safeCodemode : definition).execute(id, params, signal, update, ctx);
              },
            };
            this.decorated.add(wrapped);
            extension.tools.set(name, { ...registered, definition: wrapped });
          }
        }
        for (const name of knownNames) if (!presentNames.has(name)) knownNames.delete(name);
      };
      if (!this.runtimes.has(runtime)) {
        // SDK 绑定时可能再次赋值 refreshTools；accessor 保留最新回调，动态注册不能越过过滤。
        let refreshTools = runtime.refreshTools;
        Object.defineProperty(runtime, "refreshTools", {
          configurable: true,
          get: () => () => {
            decorate();
            refreshTools.call(runtime);
            this.clamp();
          },
          set: (next: typeof runtime.refreshTools) => { refreshTools = next; },
        });
        this.runtimes.set(runtime, knownNames);
      }
      decorate();
      runtime.refreshTools();
      if (wasReadOnly && !this.readOnly) {
        const registered = new Set(this.session.getAllTools().map((tool) => tool.name));
        this.setActive([...this.session.getActiveToolNames(), ...[...this.suppressed].filter((name) => registered.has(name))]);
        this.suppressed.clear();
      }
      this.clamp();
    } finally {
      this.refreshing = false;
    }
  }

  private clamp(): void {
    if (!this.readOnly) return;
    const allowed = new Map(this.session.getAllTools().map((tool) => [tool.name, tool]));
    const active = this.session.getActiveToolNames();
    const next = active.filter((name) => isAllowedReadOnlyTool(allowed.get(name) ?? { name }));
    for (const name of active) if (!next.includes(name)) this.suppressed.add(name);
    if (next.length !== active.length) this.setActive(next);
  }

  private readOnlyCodemode(runtime: ReturnType<AgentSession["resourceLoader"]["getExtensions"]>["runtime"]): ToolDefinition {
    let definition: ToolDefinition | undefined;
    const api: Pick<ExtensionAPI, "on" | "getPendingNamespaces" | "getSettings" | "getAllTools" | "appendEntry" | "registerTool"> = {
      // 原扩展已注册 before_agent_start。这里仅取禁止模型调用的执行器，避免重复写提示词。
      on: () => () => undefined,
      getPendingNamespaces: () => [...runtime.pendingNamespaces.values()],
      getSettings: () => runtime.getSettings(),
      getAllTools: () => runtime.getAllTools(),
      appendEntry: (type, data) => runtime.appendEntry(type, data),
      registerTool: (tool) => { definition = tool as unknown as ToolDefinition; },
    };
    createCodemodeExtension({ models: false })(api as ExtensionAPI);
    if (!definition) throw new Error("无法创建只读 codemode");
    return definition;
  }
}
