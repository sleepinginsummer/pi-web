import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { isAllowedReadOnlyTool, isAllowedReadOnlyGatewayCall, isReadOnlyToolSelection } =
  await createJiti(import.meta.url).import("./read-only-tools.ts");
const source = (path) => ({ path, source: "extension", scope: "user", origin: "top-level" });
const proxy = { name: "mcp", sourceInfo: source("/agent/npm/node_modules/pi-mcp-adapter/index.ts") };

test("只读选择只认读取工具的非空子集，任意自定义写工具不能误判成只读", () => {
  assert.equal(isReadOnlyToolSelection(["read", "grep", "find", "ls"]), true);
  assert.equal(isReadOnlyToolSelection(["read"]), true);
  for (const selection of [undefined, [], ["replace"], ["read", "bash"], ["read", "unknown"]]) {
    assert.equal(isReadOnlyToolSelection(selection), false);
  }
});

test("本机读取、问答、会话管理工具保留；写入、执行、生成和未知工具关闭", () => {
  for (const name of ["read", "grep", "find", "ls", "ffgrep", "fffind", "ask_user_question", "todo", "goal_complete", "goal_blocked", "goal_wait", "sec_list", "server_list", "server_logs", "bash_background_output", "schedule_list"]) {
    assert.equal(isAllowedReadOnlyTool({ name }), true, name);
  }
  for (const name of ["bash", "powershell", "edit", "write", "replace", "replace_match", "insert", "copy", "move", "undo_last_change", "server_start", "server_stop", "bash_background", "bash_background_stop", "schedule_create", "schedule_update", "schedule_delete", "sec_request", "sec_remark", "review_session", "js", "js_reset", "Agent", "unknown"]) {
    assert.equal(isAllowedReadOnlyTool({ name }), false, name);
  }
  assert.equal(isAllowedReadOnlyTool({ name: "extension_read", annotations: { readOnlyHint: true } }), true);
  assert.equal(isAllowedReadOnlyTool({ name: "bash", annotations: { readOnlyHint: true } }), false);
  assert.equal(isAllowedReadOnlyTool({ name: "codemode", sourceInfo: source("builtin:codemode") }), true);
  assert.equal(isAllowedReadOnlyTool({ name: "codemode", sourceInfo: source("/unreviewed.ts") }), false);
  assert.equal(isAllowedReadOnlyTool({ name: "read", exposure: "hidden" }), false);
});

test("Magpie 只开放已核对的搜索和读取工具，混合读写及远端代码工具拒绝", () => {
  for (const name of ["magpie_web_search__web_search", "magpie-web-search__web_fetch", "magpie_artifacts__read_artifact", "magpie_artifacts__list_artifacts", "magpie_artifacts__artifact_guide"]) {
    assert.equal(isAllowedReadOnlyTool({ name: `mcp__magpie__${name}` }), true, name);
  }
  for (const name of ["publish_artifact", "share_artifact", "delete_artifact", "artifact_data", "open_artifact", "generate_image", "generate_video", "generation_result", "run_code"]) {
    assert.equal(isAllowedReadOnlyTool({ name: `mcp__magpie__${name}`, annotations: { readOnlyHint: true } }), false, name);
  }
});

test("MCP 代理按实际目标和动作检查，不能夹带安装、鉴权、脚本和取消动作", () => {
  for (const input of [{}, { search: "docs" }, { describe: "read" }, { instructions: "magpie" }, { server: "magpie" }]) {
    assert.equal(isAllowedReadOnlyGatewayCall(proxy, input, []), true, JSON.stringify(input));
  }
  for (const input of [{ action: "install" }, { connect: "magpie" }, { action: "auth-start" }, { action: "save-script" }, { cancelTask: "magpie/1" }, { search: "docs", action: "install" }]) {
    assert.equal(isAllowedReadOnlyGatewayCall(proxy, input, []), false, JSON.stringify(input));
  }
  assert.equal(isAllowedReadOnlyGatewayCall(proxy, { server: "magpie", tool: "magpie_magpie-web-search__web_search", args: { query: "docs" } }, []), true);
  assert.equal(isAllowedReadOnlyGatewayCall(proxy, { tool: "magpie_magpie-web-search__web_search" }, []), false);
  assert.equal(isAllowedReadOnlyGatewayCall(proxy, { server: "other", tool: "magpie_magpie-web-search__web_search" }, []), false);
  assert.equal(isAllowedReadOnlyGatewayCall(proxy, { server: "magpie", tool: "magpie_run_code" }, []), false);
  assert.equal(isAllowedReadOnlyGatewayCall(proxy, { server: "magpie", tool: "magpie_magpie-artifacts__artifact_data", args: { action: "read" } }, []), false);
  const namespace = { ...proxy, name: "mcp__magpie" };
  assert.equal(isAllowedReadOnlyGatewayCall(namespace, { tool: "magpie_magpie-web-search__web_fetch", args: { url: "https://example.com" } }, []), true);
  assert.equal(isAllowedReadOnlyGatewayCall(namespace, { tool: "magpie_run_code" }, []), false);
});
