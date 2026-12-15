import type { ThinkingLevel } from "@earendil-works/pi-agent-core";

export type { ThinkingLevel };

/** SDK 接受的实际思考等级；auto 不是运行等级。 */
export const THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const satisfies readonly ThinkingLevel[];

const THINKING_LEVEL_SET: ReadonlySet<string> = new Set(THINKING_LEVELS);

// SDK 扩展 ThinkingLevel union 时强制此处同步，避免合法等级在 UI/API 中缺失。
type MissingThinkingLevel = Exclude<ThinkingLevel, (typeof THINKING_LEVELS)[number]>;
const allThinkingLevelsCovered: MissingThinkingLevel extends never ? true : never = true;
void allThinkingLevelsCovered;

/** auto 仅表示前端不显式覆盖，让 Pi 按模型 pin 或默认配置解析。 */
export type ThinkingLevelOption = "auto" | ThinkingLevel;

export const THINKING_LEVEL_OPTIONS = [
  "auto",
  ...THINKING_LEVELS,
] as const satisfies readonly ThinkingLevelOption[];

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return typeof value === "string" && THINKING_LEVEL_SET.has(value);
}

export function isThinkingLevelOption(value: unknown): value is ThinkingLevelOption {
  return value === "auto" || isThinkingLevel(value);
}

export function parseThinkingLevelOption(
  value: unknown,
  fallback: ThinkingLevelOption = "auto",
): ThinkingLevelOption {
  return isThinkingLevelOption(value) ? value : fallback;
}

/**
 * 按 pi-ai `clampThinkingLevel` 的规则，把 `level` 落到模型提供的 `supported`
 * 档位（即 `getSupportedThinkingLevels` 的结果）：本身支持则原样返回，否则先往
 * 更高档位找，再往更低档位找，都没有时回退到 `off`。
 */
export function clampThinkingLevel(level: ThinkingLevel, supported: readonly string[]): ThinkingLevel {
  if (supported.includes(level)) return level;
  const index = THINKING_LEVELS.indexOf(level);
  return THINKING_LEVELS.slice(index + 1).find((candidate) => supported.includes(candidate))
    ?? THINKING_LEVELS.slice(0, index).findLast((candidate) => supported.includes(candidate))
    ?? "off";
}

/**
 * 把档位落进模型支持的列表：规则与 pi 的 `clampThinkingLevel` 一致——先往上找（更高的档位），
 * 再往下找，都没有就用 `off`。`supported` 未知（null/空）时原样返回。
 */
export function clampThinkingLevelToSupported(
  level: ThinkingLevel,
  supported: readonly ThinkingLevel[] | null | undefined,
): ThinkingLevel {
  if (!supported || supported.length === 0) return level;
  return clampThinkingLevel(level, supported);
}

export interface PreferredThinkingLevelArgs {
  /** `enabledModels` 的 `:level` 后缀（`provider/modelId` 键），优先级最高。 */
  pin?: ThinkingLevel | null;
  /** 这个模型最近用过的众数（`lib/thinking-level-preferences.ts`）。 */
  recommendation?: ThinkingLevel | null;
  /** 新模型支持的档位；未知时不限幅。 */
  supported?: readonly ThinkingLevel[] | null;
  /** 兜底：当前档位。`auto` 表示用户没显式选过，不算兜底值。 */
  current?: ThinkingLevelOption | null;
}

/**
 * 切换模型时该用的档位：pin → 最近用过的众数 → 当前档位，再限幅到新模型支持的列表。
 * 只有什么都不知道时才返回 null（当前档位是 `auto` 且没有 pin/众数）。
 */
export function resolvePreferredThinkingLevel(args: PreferredThinkingLevelArgs): ThinkingLevel | null {
  const picked = args.pin ?? args.recommendation ?? (isThinkingLevel(args.current) ? args.current : null);
  return picked ? clampThinkingLevelToSupported(picked, args.supported) : null;
}

/**
 * 新会话界面显示的档位：显式选择与 settings 默认档位都要按当前模型限幅，
 * 否则会显示一个 pi 启动时不会采用、模型做不到或映射为 null 的档位。
 * 限幅只影响界面显示，真正提交的选择仍保留用户传入的原值，由 pi 启动时
 * 按同一规则落档。
 */
export function resolveDisplayedThinkingLevel(args: {
  level: ThinkingLevelOption;
  fallback?: ThinkingLevelOption | null;
  supported?: readonly ThinkingLevel[] | null;
}): ThinkingLevelOption {
  if (args.level !== "auto") return clampThinkingLevelToSupported(args.level, args.supported);
  if (!args.fallback) return "auto";
  return isThinkingLevel(args.fallback) ? clampThinkingLevelToSupported(args.fallback, args.supported) : args.fallback;
}
