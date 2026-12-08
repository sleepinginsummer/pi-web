import type { InlineExtension, ToolInfo } from "@earendil-works/pi-coding-agent";
import { MCP_EXTENSION_PATH } from "./mcp-command";
import { SDK_BUILTIN_TOOLS } from "./subagents";
import { isAllowedReadOnlyGatewayCall, isAllowedReadOnlyTool, isReadOnlyGateway, isReadOnlyToolSelection, readOnlyToolBlockReason, sessionHasReadOnlyTools } from "./read-only-tools";

// 普通会话同时过滤声明和执行入口；子代理保留原有的 profile/MCP 策略。
// readOnlyHint 来自工具作者，仅约束模型可调用的工具，不隔离受信任扩展自身的代码。

const MCP_TOOL_PREFIX = "mcp__";

export const READ_ONLY_MCP_POLICY_EXTENSION_NAME = "pi-web-read-only-mcp";

/**
 * 只读预设及其非空子集；没有显式名单时继续遵循 configured。
 */
export function isReadOnlySelection(tools: readonly string[] | undefined): boolean {
  return isReadOnlyToolSelection(tools);
}

/** A tool the MCP extension registered, or one named like an MCP tool by another MCP extension. */
export function isMcpTool(tool: Pick<ToolInfo, "name"> & Partial<Pick<ToolInfo, "sourceInfo">>): boolean {
  return tool.sourceInfo?.path === MCP_EXTENSION_PATH || tool.name.startsWith(MCP_TOOL_PREFIX);
}

export function readOnlyMcpBlockReason(toolName: string): string {
  return `This session uses a read-only tool selection, and the MCP server does not mark "${toolName}" as read-only (readOnlyHint), so the call was blocked. Switch the session to a preset that allows changes to use it.`;
}

export const SUBAGENT_MCP_POLICY_EXTENSION_NAME = "pi-web-subagent-mcp-policy";

export function subagentReadOnlyMcpBlockReason(toolName: string): string {
  return `This subagent's profile gives it read-only tools, and the MCP server does not mark "${toolName}" as read-only (readOnlyHint), so the call was blocked.`;
}

export function unselectedMcpToolBlockReason(toolName: string): string {
  return `"${toolName}" comes from an extension this subagent's profile did not select, so the call was blocked.`;
}

/**
 * The MCP policy of a subagent with `mcp: on`, whose tools are its profile's, not a pin. While
 * its built-in tools are read-only (Explore, Plan), it blocks MCP tools without
 * `readOnlyHint: true` as the Read-only policy does; a profile of extension tools alone is not
 * read-only. An allowlist admits MCP tools by name alone (`mcp__*`, the SDK's only test), so
 * it would also admit those of an extension the profile's `ext:` selectors left out: only pi's
 * built-in MCP extension's tools and the ones the profile named may run. `scope` is read at
 * every call, so spawn can hand it over once the extension tools are resolved.
 */
export function createSubagentMcpPolicyExtension(
  scope: () => { tools: readonly string[]; allExtensionTools?: boolean },
): InlineExtension {
  return {
    name: SUBAGENT_MCP_POLICY_EXTENSION_NAME,
    hidden: true,
    factory: (pi) => {
      // Nested calls (a codemode script's) pass through tool_call as well.
      pi.on("tool_call", (event) => {
        const tool = pi.getAllTools().find((candidate) => candidate.name === event.toolName);
        if (!tool || !isMcpTool(tool)) return undefined;
        const { tools, allExtensionTools } = scope();
        if (!allExtensionTools && tool.sourceInfo?.path !== MCP_EXTENSION_PATH && !tools.includes(tool.name)) {
          return { block: true, reason: unselectedMcpToolBlockReason(event.toolName) };
        }
        if (tool.annotations?.readOnlyHint === true) return undefined;
        if (!isReadOnlySelection(tools.filter((name) => SDK_BUILTIN_TOOLS.includes(name)))) return undefined;
        return { block: true, reason: subagentReadOnlyMcpBlockReason(event.toolName) };
      });
    },
  };
}

export function createReadOnlyMcpPolicyExtension(): InlineExtension {
  return {
    name: READ_ONLY_MCP_POLICY_EXTENSION_NAME,
    hidden: true,
    factory: (pi) => {
      // Nested calls (a codemode script's) pass through tool_call as well, with parentToolCallId set.
      pi.on("tool_call", (event, ctx) => {
        if (!sessionHasReadOnlyTools(ctx.sessionManager)) return undefined;
        const tools = pi.getAllTools();
        const tool = tools.find((candidate) => candidate.name === event.toolName) ?? { name: event.toolName };
        const allowed = isReadOnlyGateway(tool)
          ? isAllowedReadOnlyGatewayCall(tool, event.input, tools) : isAllowedReadOnlyTool(tool);
        if (allowed) return undefined;
        console.warn("[pi-web] read-only tool blocked", { sessionId: ctx.sessionManager.getSessionId(), tool: event.toolName });
        return { block: true, reason: isMcpTool(tool) && !isReadOnlyGateway(tool)
          ? readOnlyMcpBlockReason(event.toolName) : readOnlyToolBlockReason(event.toolName) };
      });
    },
  };
}
