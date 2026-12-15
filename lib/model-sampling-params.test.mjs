import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
  checkSamplingParams,
  parseSamplingParamsText,
  SAMPLING_PARAMS_APIS,
  samplingParamsApply,
  SamplingParamsError,
  samplingParamsText,
  syncSamplingParamsText,
  validSamplingParams,
} = await jiti.import("./model-sampling-params.ts");

test("JSON 对象直接保存，空白删除该键，其余内容保留为输入文本", () => {
  assert.deepEqual(parseSamplingParamsText('{ "temperature": 0.7, "top_p": 0.8 }'), { temperature: 0.7, top_p: 0.8 });
  assert.deepEqual(parseSamplingParamsText("{}"), {});
  assert.equal(parseSamplingParamsText("  \n"), undefined);
  for (const text of ['{ "temperature": ', "[1, 2]", "0.7", "null", '"x"']) {
    assert.equal(parseSamplingParamsText(text), text);
  }
});

test("已存对象按缩进展示，草稿字符串按原样展示", () => {
  assert.equal(samplingParamsText(undefined), "");
  assert.equal(samplingParamsText({ top_k: 20 }), '{\n  "top_k": 20\n}');
  assert.equal(samplingParamsText("{ bad"), "{ bad");
});

test("输入时保留自己的文本；外部变化（清空或撤销）才替换", () => {
  const typed = '{"temperature":0.7}';
  assert.equal(syncSamplingParamsText(typed, parseSamplingParamsText(typed)), typed);
  assert.equal(syncSamplingParamsText("{ bad", "{ bad"), "{ bad");
  assert.equal(syncSamplingParamsText(typed, undefined), "", "Clear 清空输入框");
  assert.equal(syncSamplingParamsText(typed, { top_p: 0.9 }), '{\n  "top_p": 0.9\n}', "撤销后恢复旧值");
});

test("pi 的 schema：本体是对象，分等级字段是每个思考等级对应一个对象", () => {
  assert.equal(validSamplingParams("samplingParams", undefined), true);
  assert.equal(validSamplingParams("samplingParams", { temperature: 1, extra_body: { min_p: 0.05 } }), true);
  assert.equal(validSamplingParams("samplingParams", "{ bad"), false);
  assert.equal(validSamplingParams("samplingParamsByThinkingLevel", { off: { temperature: 0.7 }, high: { top_k: 20 } }), true);
  assert.equal(validSamplingParams("samplingParamsByThinkingLevel", { off: 0.7 }), false);
  assert.equal(validSamplingParams("samplingParamsByThinkingLevel", { high: [] }), false);
  assert.equal(validSamplingParams("samplingParamsByThinkingLevel", "[]"), false);
});

test("保存拒绝 pi 会拒绝的第一个模型，并指出模型与字段", () => {
  assert.throws(
    () => checkSamplingParams({ providers: { gateway: { models: [{ id: "ok", samplingParams: { top_p: 1 } }, { id: "qwen", samplingParams: "{ bad" }] } } }),
    (error) => error instanceof SamplingParamsError && error.model === "gateway/qwen" && error.field === "samplingParams",
  );
  assert.throws(
    () => checkSamplingParams({ providers: { gateway: { models: [{ id: "qwen", samplingParamsByThinkingLevel: { off: 1 } }] } } }),
    (error) => error instanceof SamplingParamsError && error.field === "samplingParamsByThinkingLevel",
  );
});

test("保存放行合法参数、未设置的模型以及存储层会丢弃的空白 id 模型", () => {
  assert.doesNotThrow(() => checkSamplingParams({
    providers: {
      gateway: {
        models: [
          { id: "a", samplingParams: { temperature: 0.6 }, samplingParamsByThinkingLevel: { off: { temperature: 0.7 } } },
          { id: "b" },
          { id: " ", samplingParams: "{ half-typed" },
        ],
      },
      "openai-codex": { modelOverrides: { "gpt-6-astra": { samplingParams: { top_p: 1 } } } },
    },
  }));
  assert.doesNotThrow(() => checkSamplingParams({}));
});

test("pi 会发送采样参数的 API", () => {
  assert.deepEqual([...SAMPLING_PARAMS_APIS].sort(), ["azure-openai-responses", "openai-completions", "openai-responses"]);
  assert.equal(samplingParamsApply("openai-responses"), true);
  assert.equal(samplingParamsApply("anthropic-messages"), false);
  assert.equal(samplingParamsApply("google-generative-ai"), false);
});

test("models.json 未指定 API 的模型可继承同 id 内置 provider 的 API", async () => {
  // pi 给 `openrouter` 条目的自定义模型设为 `openai-completions`，并会发送 samplingParams。
  const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "pi-web-sampling-api-"));
  const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    const modelsPath = join(dir, "models.json");
    await writeFile(modelsPath, JSON.stringify({ providers: { openrouter: { models: [{ id: "custom/qwen", samplingParams: { top_k: 20 } }] } } }));
    const { ModelRuntime } = await import("@earendil-works/pi-coding-agent");
    const runtime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath, modelsStorePath: join(dir, "models-store.json"), refreshOnCreate: false });
    assert.equal(runtime.getError(), undefined);
    const model = runtime.getModel("openrouter", "custom/qwen");
    assert.ok(SAMPLING_PARAMS_APIS.has(model.api));
    assert.deepEqual(model.samplingParams, { top_k: 20 });
    assert.equal(samplingParamsApply(undefined), true);
  } finally {
    if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
    await rm(dir, { recursive: true, force: true });
  }
});
