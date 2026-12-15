import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
import { MODEL_THINKING_LEVELS } from "@earendil-works/pi-ai/providers/model-schema";
import { clampThinkingLevel as piClampThinkingLevel, getSupportedThinkingLevels } from "@earendil-works/pi-ai";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const {
  THINKING_LEVELS,
  THINKING_LEVEL_OPTIONS,
  isThinkingLevel,
  isThinkingLevelOption,
  parseThinkingLevelOption,
  clampThinkingLevelToSupported,
  clampThinkingLevel,
  resolvePreferredThinkingLevel,
  resolveDisplayedThinkingLevel,
} = await jiti.import("./thinking-levels.ts");

const expected = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

test("the reasoning levels are pi's", () => {
  assert.deepEqual([...THINKING_LEVELS], [...MODEL_THINKING_LEVELS]);
});

test("暴露完整且唯一的 SDK 思考等级列表", () => {
  assert.deepEqual([...THINKING_LEVELS], expected);
  assert.equal(new Set(THINKING_LEVELS).size, THINKING_LEVELS.length);
});

test("auto 只存在于前端选项，不是 SDK 实际等级", () => {
  assert.deepEqual([...THINKING_LEVEL_OPTIONS], ["auto", ...expected]);
  assert.equal(isThinkingLevel("auto"), false);
  assert.equal(isThinkingLevel(undefined), false);
  assert.equal(isThinkingLevelOption("auto"), true);
});

test("未知选项回退到 auto，不穿透到 SDK", () => {
  assert.equal(parseThinkingLevelOption("future"), "auto");
  assert.equal(parseThinkingLevelOption("high"), "high");
});

test("运行时守卫拒绝未知值", () => {
  for (const level of MODEL_THINKING_LEVELS) {
    assert.equal(isThinkingLevel(level), true);
    assert.equal(isThinkingLevelOption(level), true);
  }
  for (const value of ["unknown", "", null, 1]) {
    assert.equal(isThinkingLevel(value), false);
    assert.equal(isThinkingLevelOption(value), false);
  }
});

test("不支持时按 pi 的限幅规则先往上找，再往下找", () => {
  const claude = ["off", "minimal", "low", "medium", "high"];
  assert.equal(clampThinkingLevelToSupported("max", claude), "high");
  assert.equal(clampThinkingLevelToSupported("xhigh", claude), "high");
  assert.equal(clampThinkingLevelToSupported("minimal", claude), "minimal", "受支持就原样返回");
  const noMedium = ["off", "low", "high"];
  assert.equal(clampThinkingLevelToSupported("medium", noMedium), "high", "先往上找");
  assert.equal(clampThinkingLevelToSupported("max", ["off", "low"]), "low");
  assert.equal(clampThinkingLevelToSupported("max", []), "max", "名单未知时不动");
  assert.equal(clampThinkingLevelToSupported("max", null), "max");
});

test("切模型的档位：pin → 众数 → 当前档位，再限幅", () => {
  const claude = ["off", "minimal", "low", "medium", "high"];
  assert.equal(resolvePreferredThinkingLevel({ pin: "low", recommendation: "max", supported: claude }), "low");
  assert.equal(resolvePreferredThinkingLevel({ recommendation: "max", supported: claude }), "high");
  // 没有 pin/众数：沿用当前档位，但不支持的档位要先落进新模型的列表。
  assert.equal(resolvePreferredThinkingLevel({ current: "medium", supported: claude }), "medium");
  assert.equal(resolvePreferredThinkingLevel({ current: "max", supported: claude }), "high");
  assert.equal(resolvePreferredThinkingLevel({ current: "auto", supported: claude }), null);
  assert.equal(resolvePreferredThinkingLevel({}), null);
});

test("clampThinkingLevel moves a level as pi does on the model", () => {
  const models = [
    { reasoning: false },
    { reasoning: true },
    // #1986: medium 与 minimal 不支持，xhigh 映射存在。
    { reasoning: true, thinkingLevelMap: { off: "off", minimal: null, low: "low", medium: null, high: "high", xhigh: "xhigh" } },
    { reasoning: true, thinkingLevelMap: { high: null, max: "max" } },
    { reasoning: true, thinkingLevelMap: { off: null, minimal: null, low: null } },
  ];
  for (const model of models) {
    const supported = getSupportedThinkingLevels(model);
    for (const level of MODEL_THINKING_LEVELS) {
      assert.equal(clampThinkingLevel(level, supported), piClampThinkingLevel(model, level), `${JSON.stringify(model)} ${level}`);
    }
  }
  assert.equal(clampThinkingLevel("medium", getSupportedThinkingLevels(models[2])), "high");
});

test("界面显示的档位：显式选择与 auto 默认值都按当前模型限幅", () => {
  const claude = ["off", "minimal", "low", "medium", "high"];
  // 模型不支持的显式档位也显示成 pi 实际会启动的那一档；未知列表时不限幅。
  assert.equal(resolveDisplayedThinkingLevel({ level: "max", fallback: "low", supported: claude }), "high");
  assert.equal(resolveDisplayedThinkingLevel({ level: "low", fallback: "max", supported: claude }), "low");
  assert.equal(resolveDisplayedThinkingLevel({ level: "max", fallback: "low", supported: null }), "max");
  // auto：显示 settings 的默认档位，但模型做不到时要落进它支持的列表。
  assert.equal(resolveDisplayedThinkingLevel({ level: "auto", fallback: "max", supported: claude }), "high");
  assert.equal(resolveDisplayedThinkingLevel({ level: "auto", fallback: "max", supported: null }), "max");
  assert.equal(resolveDisplayedThinkingLevel({ level: "auto", fallback: null, supported: claude }), "auto");
  // 活动会话的 auto 表示"跟随服务端"，不套新会话的默认值。
  assert.equal(resolveDisplayedThinkingLevel({ level: "auto", fallback: null }), "auto");
});
