import test from "node:test";
import assert from "node:assert/strict";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { collectSessionArtifacts, countSessionFileMutations, extractWrittenPathsFromToolExecution } = await jiti.import("./session-artifacts.ts");

test("collects write outputs in reverse chronological order and skips failed calls", () => {
  const messages = [
    {
      role: "assistant",
      timestamp: 1000,
      content: [
        { type: "toolCall", toolCallId: "t1", toolName: "write", input: { path: "docs/plan.md" } },
        { type: "toolCall", toolCallId: "t2", toolName: "write", input: { path: "docs/failed.md" } },
        { type: "toolCall", toolCallId: "t3", toolName: "edit", input: { path: "src/index.ts" } },
      ],
    },
    {
      role: "assistant",
      timestamp: 2000,
      content: [
        { type: "toolCall", toolCallId: "t4", toolName: "write", input: { path: "/tmp/preview.png" } },
        { type: "toolCall", toolCallId: "t5", toolName: "write", input: { path: "docs/plan.md" } },
      ],
    },
  ];
  const toolResults = new Map([
    ["t1", { role: "toolResult", toolCallId: "t1", toolName: "write", content: [], isError: false, timestamp: 1100 }],
    ["t2", { role: "toolResult", toolCallId: "t2", toolName: "write", content: [], isError: true, timestamp: 1200 }],
    ["t3", { role: "toolResult", toolCallId: "t3", toolName: "edit", content: [], isError: false, timestamp: 1300 }],
    ["t4", { role: "toolResult", toolCallId: "t4", toolName: "write", content: [], isError: false, timestamp: 2100 }],
    ["t5", { role: "toolResult", toolCallId: "t5", toolName: "write", content: [], isError: false, timestamp: 2200 }],
  ]);

  const artifacts = collectSessionArtifacts(messages, toolResults, "/repo");
  assert.equal(artifacts.length, 2);
  // docs/plan.md 第二次写入时间最新，排第一位
  assert.equal(artifacts[0].path, "/repo/docs/plan.md");
  assert.equal(artifacts[0].kind, "doc");
  assert.equal(artifacts[1].path, "/tmp/preview.png");
  assert.equal(artifacts[1].kind, "image");
});

test("merges repeated magpie-artifacts publish calls by artifactId and respects hiddenIds", () => {
  const messages = [
    {
      role: "assistant",
      timestamp: 1000,
      content: [
        {
          type: "toolCall",
          toolCallId: "p1",
          toolName: "mcp",
          input: {
            tool: "magpie-artifacts_publish_artifact",
            args: { title: "HUD Demo", file_path: "/tmp/demo.html" },
          },
        },
        {
          type: "toolCall",
          toolCallId: "p2",
          toolName: "mcp",
          input: {
            tool: "magpie-artifacts_publish_artifact",
            args: { id: "abc123", version: 1, title: "HUD Demo", file_path: "/tmp/demo.html" },
          },
        },
      ],
    },
  ];
  const toolResults = new Map([
    [
      "p1",
      {
        role: "toolResult",
        toolCallId: "p1",
        toolName: "mcp",
        isError: false,
        content: [{ type: "text", text: 'Published "HUD Demo": http://127.0.0.1:3425/a/abc123/\nid: abc123, version 1.' }],
      },
    ],
    [
      "p2",
      {
        role: "toolResult",
        toolCallId: "p2",
        toolName: "mcp",
        isError: false,
        content: [{ type: "text", text: 'Published version 2 of "HUD Demo": http://127.0.0.1:3425/a/abc123/\nid: abc123, version 2.' }],
      },
    ],
  ]);

  const artifacts = collectSessionArtifacts(messages, toolResults, "/repo");
  assert.equal(artifacts.length, 1);
  assert.equal(artifacts[0].kind, "web");
  assert.equal(artifacts[0].name, "HUD Demo (v2)");
  assert.equal(artifacts[0].version, 2);
  assert.equal(artifacts[0].path, "http://127.0.0.1:3425/a/abc123/");
  assert.equal(artifacts[0].sourcePath, "/tmp/demo.html");

  const hidden = collectSessionArtifacts(messages, toolResults, "/repo", new Set(["web:abc123"]));
  assert.equal(hidden.length, 0);
});

test("collects codemode nested write calls", () => {
  const messages = [
    {
      role: "assistant",
      timestamp: 3000,
      content: [
        { type: "toolCall", toolCallId: "c1", toolName: "codemode", input: { code: "..." } },
      ],
    },
  ];
  const toolResults = new Map([
    [
      "c1",
      {
        role: "toolResult",
        toolCallId: "c1",
        toolName: "codemode",
        isError: false,
        content: [],
        nestedCalls: {
          calls: [
            { id: "n1", name: "write", arguments: { path: "out/report.html" }, status: "ok" },
            { id: "n2", name: "write", arguments: { path: "out/bad.html" }, status: "error", error: "EACCES" },
            { id: "n3", name: "write", arguments: { path: "out/partial.html" }, status: "unfinished" },
          ],
        },
      },
    ],
  ]);

  const artifacts = collectSessionArtifacts(messages, toolResults, "/repo");
  assert.equal(artifacts.length, 1);
  assert.equal(artifacts[0].path, "/repo/out/report.html");
  assert.equal(artifacts[0].kind, "html");
});


test("countSessionFileMutations counts successful direct and nested file edits while ignoring read/failed calls", () => {
  const messages = [
    {
      role: "assistant",
      timestamp: 4000,
      content: [
        { type: "toolCall", toolCallId: "r1", toolName: "read", input: { path: "a.ts" } },
        { type: "toolCall", toolCallId: "e1", toolName: "replace", input: { remove_from: "aaaaa", remove_to: "aaaaa", text: "x" } },
        { type: "toolCall", toolCallId: "e2", toolName: "edit", input: { path: "b.ts" } },
        { type: "toolCall", toolCallId: "c1", toolName: "codemode", input: { code: "..." } },
      ],
    },
  ];
  const toolResults = new Map([
    ["r1", { role: "toolResult", toolCallId: "r1", toolName: "read", isError: false, content: [] }],
    ["e1", { role: "toolResult", toolCallId: "e1", toolName: "replace", isError: false, content: [] }],
    ["e2", { role: "toolResult", toolCallId: "e2", toolName: "edit", isError: true, content: [] }],
    [
      "c1",
      {
        role: "toolResult",
        toolCallId: "c1",
        toolName: "codemode",
        isError: false,
        content: [],
        nestedCalls: {
          calls: [
            { id: "n1", name: "replace_match", arguments: {}, status: "ok" },
            { id: "n2", name: "edit", arguments: {}, status: "error", error: "fail" },
            { id: "n3", name: "read", arguments: {}, status: "ok" },
          ],
        },
      },
    ],
  ]);

  assert.equal(countSessionFileMutations(messages, toolResults), 2);
});


test("countSessionFileMutations still counts nested status=ok edits when outer codemode fails with isError=true", () => {
  const messages = [
    {
      role: "assistant",
      timestamp: 5000,
      content: [
        { type: "toolCall", toolCallId: "cm-err", toolName: "codemode", input: { code: "..." } },
      ],
    },
  ];
  const toolResults = new Map([
    [
      "cm-err",
      {
        role: "toolResult",
        toolCallId: "cm-err",
        toolName: "codemode",
        isError: true,
        content: [{ type: "text", text: "Error: script failed after replace" }],
        nestedCalls: {
          calls: [
            { id: "n1", name: "replace", arguments: { remove_from: "aaaaa", remove_to: "aaaaa", text: "x" }, status: "ok" },
            { id: "n2", name: "edit", arguments: { path: "b.ts" }, status: "error", error: "boom" },
            { id: "n3", name: "write", arguments: { path: "c.ts" }, status: "unfinished" },
            { id: "n4", name: "read", arguments: { path: "a.ts" }, status: "ok" },
          ],
        },
      },
    ],
  ]);

  assert.equal(countSessionFileMutations(messages, toolResults), 1);
});

test("collects local files saved by generate_image, generate_video, and generation_result MCP calls", () => {
  const messages = [
    {
      role: "assistant",
      timestamp: 6000,
      content: [
        {
          type: "toolCall",
          toolCallId: "img-missing",
          toolName: "mcp",
          input: { tool: "magpie__magpie-image__generate_image", args: { path: "/tmp/wx-demo/img/not-found.png" } },
        },
        {
          type: "toolCall",
          toolCallId: "img-pending",
          toolName: "mcp__magpie",
          input: { tool: "magpie_magpie-image__generate_image", args: { path: "/tmp/wx-demo/img/pending.png" } },
        },
        {
          type: "toolCall",
          toolCallId: "img-direct",
          toolName: "mcp__magpie",
          input: { tool: "magpie_magpie-image__generate_image", args: { path: "/tmp/wx-demo/img/svc-points.png" } },
        },
        {
          type: "toolCall",
          toolCallId: "img-async",
          toolName: "mcp__magpie",
          input: { tool: "magpie_magpie-image__generation_result", args: { id: "image-1" } },
        },
        {
          type: "toolCall",
          toolCallId: "vid-direct",
          toolName: "generate_video",
          input: { prompt: "demo" },
        },
      ],
    },
  ];
  const toolResults = new Map([
    [
      "img-missing",
      {
        role: "toolResult",
        toolCallId: "img-missing",
        toolName: "mcp",
        isError: false,
        content: [{ type: "text", text: 'Tool "magpie__magpie-image__generate_image" not found.' }],
      },
    ],
    [
      "img-pending",
      {
        role: "toolResult",
        toolCallId: "img-pending",
        toolName: "mcp__magpie",
        isError: false,
        content: [{ type: "text", text: "The image is still being made (20 s so far). Call generation_result later." }],
      },
    ],
    [
      "img-direct",
      {
        role: "toolResult",
        toolCallId: "img-direct",
        toolName: "mcp__magpie",
        isError: false,
        timestamp: 6100,
        content: [{ type: "text", text: "Generated with codex/gpt-image-2, saved to:\n- /tmp/wx-demo/img/svc-points.png\nThe image is 1536x1024 pixels." }],
      },
    ],
    [
      "img-async",
      {
        role: "toolResult",
        toolCallId: "img-async",
        toolName: "mcp__magpie",
        isError: false,
        timestamp: 6200,
        content: [{ type: "text", text: "Generated with codex/gpt-image-2, saved to:\n- /tmp/wx-demo/img/hero.png\n- generated-images/alt.webp\n" }],
      },
    ],
    [
      "vid-direct",
      {
        role: "toolResult",
        toolCallId: "vid-direct",
        toolName: "generate_video",
        isError: false,
        timestamp: 6300,
        content: [{ type: "text", text: "Saved to: /tmp/wx-demo/clip.mp4" }],
      },
    ],
  ]);

  const artifacts = collectSessionArtifacts(messages, toolResults, "/repo");
  assert.deepEqual(
    artifacts.map((a) => ({ path: a.path, kind: a.kind })),
    [
      { path: "/tmp/wx-demo/clip.mp4", kind: "file" },
      { path: "/repo/generated-images/alt.webp", kind: "image" },
      { path: "/tmp/wx-demo/img/hero.png", kind: "image" },
      { path: "/tmp/wx-demo/img/svc-points.png", kind: "image" },
    ],
  );

  assert.deepEqual(
    extractWrittenPathsFromToolExecution(
      "mcp__magpie",
      { tool: "magpie_magpie-image__generation_result", args: { id: "image-1" } },
      toolResults.get("img-async"),
      "/repo",
    ),
    ["/tmp/wx-demo/img/hero.png", "/repo/generated-images/alt.webp"],
  );
});


function shellDelivery(command, finalText = "文档：`docs/report.md`", { isError = false, stopReason = "stop", beforeFinal = [] } = {}) {
  const messages = [
    { role: "assistant", timestamp: 1000, stopReason: "toolUse", content: [
      { type: "toolCall", toolCallId: "shell", toolName: "bash", input: { command } },
    ] },
    ...beforeFinal,
    { role: "assistant", timestamp: 1200, stopReason, content: [{ type: "text", text: finalText }] },
  ];
  const results = new Map([["shell", { role: "toolResult", toolCallId: "shell", toolName: "bash",
    timestamp: 1100, isError, content: [{ type: "text", text: "ok" }] }]]);
  return { messages, results };
}

for (const command of [
  "cat > docs/report.md <<'EOF'\n报告\nEOF",
  'cat <<"EOF" > "docs/report.md"\n报告\nEOF',
  "cat>docs/report.md<<EOF\n报告\nEOF\n# 仅有注释\n",
  "tee docs/report.md <<'EOF'\n报告\nEOF",
  "tee <<'EOF' -- docs/report.md\n报告\nEOF",
  "cd /repo/docs && cat > report.md <<'EOF'\n报告\nEOF",
  "cat <<-'EOF' > docs/report.md\n\t报告\n\tEOF",
]) {
  test(`交付最终回答中明确引用的 shell heredoc 文件：${command.split("\n")[0]}`, () => {
    const { messages, results } = shellDelivery(command);
    const artifacts = collectSessionArtifacts(messages, results, "/repo");
    assert.deepEqual(artifacts.map(({ path, kind, timestamp }) => ({ path, kind, timestamp })),
      [{ path: "/repo/docs/report.md", kind: "doc", timestamp: 1100 }]);
    assert.deepEqual(collectSessionArtifacts(messages, results, "/repo", new Set(["file:/repo/docs/report.md"])), []);
  });
}

for (const command of [
  "cat docs/report.md",
  "printf '%s' 'cat > docs/report.md <<EOF'",
  "cat > $TARGET <<'EOF'\n报告\nEOF",
  'cat > "${TARGET}" <<\'EOF\'\n报告\nEOF',
  "cat > $(pwd)/docs/report.md <<'EOF'\n报告\nEOF",
  "cat > docs/*.md <<'EOF'\n报告\nEOF",
  "cat >> docs/report.md <<'EOF'\n追加\nEOF",
  "false && cat > docs/report.md <<'EOF'\n报告\nEOF",
  "if false; then cat > docs/report.md <<'EOF'\n报告\nEOF\nfi",
  "cat > docs/report.md <<'EOF'\n没有结束标记",
  "cat > docs/report.md <<'EOF'\n报告\n EOF",
  "cat > docs/report.md <<'EOF'\n报告\nEOF ",
  "cat > /tmp/example.md <<'OUTER'\ncat > docs/report.md <<'EOF'\n报告\nEOF\nOUTER",
]) {
  test(`不把读取、动态路径或正文中的命令当产物：${command.split("\n")[0]}`, () => {
    const { messages, results } = shellDelivery(command);
    assert.deepEqual(collectSessionArtifacts(messages, results, "/repo"), []);
  });
}

test("shell 写入必须成功且由同一轮最终回答明确交付", () => {
  const command = "cat > docs/report.md <<'EOF'\n报告\nEOF";
  for (const [text, options] of [
    ["文档：`docs/report.md`", { isError: true }],
    ["文档：`docs/report.md`", { stopReason: "toolUse" }],
    ["文档：`docs/report.md`", { stopReason: "aborted" }],
    ["仅引用 `src/main.ts`", {}],
    ["文档在 docs/report.md", {}],
    ["```sh\ncat docs/report.md\n```", {}],
    ["文档：`docs/report.md`", { beforeFinal: [{ role: "user", content: "下一轮的问题" }] }],
    ["文档：`docs/report.md`", { beforeFinal: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "上一轮结束" }] }] }],
  ]) {
    const { messages, results } = shellDelivery(command, text, options);
    assert.deepEqual(collectSessionArtifacts(messages, results, "/repo"), [], JSON.stringify({ text, options }));
  }
});

test("交付链接支持行号、锚点、file URL、空格路径与 Windows 工作目录", () => {
  for (const [cwd, target, finalText, expected] of [
    ["/repo", "docs/report.md", "[报告](/repo/docs/report.md:12#L12)", "/repo/docs/report.md"],
    ["/repo", "docs/report.md", "[报告](file:///repo/docs/report.md#L12)", "/repo/docs/report.md"],
    ["/repo", "docs/报告 方案.md", "[报告](</repo/docs/报告 方案.md>)", "/repo/docs/报告 方案.md"],
    ["/repo", "docs/报告 方案.md", "方案：`docs/报告 方案.md`", "/repo/docs/报告 方案.md"],
    ["C:/repo", "docs/report.md", "[报告](C:/repo/docs/report.md:12)", "C:/repo/docs/report.md"],
  ]) {
    const command = `cat > '${target}' <<'EOF'\n报告\nEOF`;
    const { messages, results } = shellDelivery(command, finalText);
    assert.deepEqual(collectSessionArtifacts(messages, results, cwd).map((a) => a.path), [expected]);
    assert.deepEqual(extractWrittenPathsFromToolExecution("bash", { command }, { isError: false }, cwd), [expected]);
    assert.deepEqual(extractWrittenPathsFromToolExecution("bash", { command }, { isError: true }, cwd), []);
  }
});

test("shell 交付与已有 write 产物去重且按实际写入时刻排序", () => {
  const { messages, results } = shellDelivery("cat > docs/report.md <<'EOF'\n报告\nEOF");
  messages.splice(1, 0, { role: "assistant", timestamp: 1150, content: [
    { type: "toolCall", toolCallId: "later", toolName: "write", input: { path: "later.md" } },
  ] });
  results.set("later", { role: "toolResult", toolCallId: "later", isError: false, timestamp: 1160, content: [] });
  assert.deepEqual(collectSessionArtifacts(messages, results, "/repo").map((a) => a.path),
    ["/repo/later.md", "/repo/docs/report.md"]);
  messages.splice(2, 0, { role: "assistant", content: [
    { type: "toolCall", toolCallId: "rewrite", toolName: "write", input: { path: "docs/report.md" } },
  ] });
  results.set("rewrite", { role: "toolResult", toolCallId: "rewrite", timestamp: 1170, content: [] });
  assert.deepEqual(collectSessionArtifacts(messages, results, "/repo").map((a) => a.path),
    ["/repo/docs/report.md", "/repo/later.md"]);
});


test("独立尾随命令会掩盖写入失败，不能据整体成功收录或绑定目标", () => {
  for (const tail of ["wc -l docs/report.md", "true", "# 注释\ntrue", "&& true"]) {
    const command = `cat > docs/report.md <<'EOF'\n新报告\nEOF\n${tail}`;
    const { messages, results } = shellDelivery(command);
    assert.deepEqual(collectSessionArtifacts(messages, results, "/repo"), []);
    assert.deepEqual(extractWrittenPathsFromToolExecution("bash", { command }, { isError: false }, "/repo"), []);
  }
});

test("引用或转义的 heredoc delimiter 保留正文行尾反斜杠", () => {
  for (const delimiter of ["'EOF'", '"EOF"', "\\EOF", "E'OF'"]) {
    const command = `cat > docs/report.md <<${delimiter}\n命令示例 \\\n下一行\nEOF`;
    const { messages, results } = shellDelivery(command);
    assert.deepEqual(collectSessionArtifacts(messages, results, "/repo").map((a) => a.path), ["/repo/docs/report.md"]);
  }
  const command = "cat > docs/report.md <<EOF\n续行 \\\nEOF";
  const { messages, results } = shellDelivery(command);
  assert.deepEqual(collectSessionArtifacts(messages, results, "/repo"), []);
});
