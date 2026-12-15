import { isRecord } from "./is-record";

/**
 * models.json 模型条目的 `samplingParams`（合并进每次请求的请求体字段，
 * 例如 `temperature`）与 `samplingParamsByThinkingLevel`（按 pi 思考等级
 * 覆盖，合并在其上）的客户端/服务端辅助函数。
 *
 * 两者都在界面里以 JSON 文本编辑。pi 的 schema 要求前者是对象、后者是
 * 每个等级对应一个对象；否则会丢弃整个 models.json，所以无法解析为对象的
 * 文本会保留为草稿里的字符串，并由保存时的客户端与服务端校验共同拒绝。
 */

export const SAMPLING_PARAMS_FIELDS = ["samplingParams", "samplingParamsByThinkingLevel"] as const;
export type SamplingParamsField = typeof SAMPLING_PARAMS_FIELDS[number];

/** pi 实际发送采样参数的 API；其他协议会忽略这些字段。 */
export const SAMPLING_PARAMS_APIS: ReadonlySet<string> = new Set([
  "openai-completions",
  "openai-responses",
  "azure-openai-responses",
]);

/**
 * 这个 API 上的模型是否可能使用采样参数（模型自身的 `api`，否则取 provider
 * 条目的）。未设置表示 pi 会按同 id 的内置 provider 决定（OpenRouter、Groq、
 * DeepSeek 都是 `openai-completions`），面板看不到该默认值，因此显示输入框。
 */
export function samplingParamsApply(api: string | undefined): boolean {
  return !api || SAMPLING_PARAMS_APIS.has(api);
}

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** 输入框文本：未设置时为空；草稿字符串按原样保留；对象按缩进 JSON 展示。 */
export function samplingParamsText(value: unknown): string {
  if (value === undefined) return "";
  if (typeof value === "string") return value;
  return JSON.stringify(value, null, 2);
}

/** 空白删除该键；对象直接保存；其他文本保留为草稿字符串等待校验。 */
export function parseSamplingParamsText(text: string): unknown {
  if (!text.trim()) return undefined;
  try {
    const value: unknown = JSON.parse(text);
    return isRecord(value) ? value : text;
  } catch {
    return text;
  }
}

/**
 * 存储值变化后应展示的文本：只要当前输入仍解析为同一个值就保留原文，
 * 避免打字过程中被重新格式化；清空、撤销或切换模型时替换成新值的文本。
 */
export function syncSamplingParamsText(text: string, value: unknown): string {
  return samplingParamsText(parseSamplingParamsText(text)) === samplingParamsText(value) ? text : samplingParamsText(value);
}

/** pi 的 schema 是否接受该值（未设置视为合法）。 */
export function validSamplingParams(field: SamplingParamsField, value: unknown): boolean {
  if (value === undefined) return true;
  if (!isRecord(value)) return false;
  if (field === "samplingParams") return true;
  return THINKING_LEVELS.every((level) => value[level] === undefined || isRecord(value[level]));
}

/** `model` 为条目的 `provider/id`，让拒绝保存时能指出具体模型与字段。 */
export class SamplingParamsError extends Error {
  readonly model: string;
  readonly field: SamplingParamsField;

  constructor(model: string, field: SamplingParamsField) {
    super(field === "samplingParams"
      ? `samplingParams of ${model} must be a JSON object`
      : `samplingParamsByThinkingLevel of ${model} must be a JSON object of objects per thinking level`);
    this.name = "SamplingParamsError";
    this.model = model;
    this.field = field;
  }
}

/** 找到第一个被 pi 拒绝的自定义模型采样参数并抛出错误。 */
export function checkSamplingParams(config: { providers?: unknown }): void {
  if (!isRecord(config.providers)) return;
  for (const [providerId, provider] of Object.entries(config.providers)) {
    if (!isRecord(provider) || !Array.isArray(provider.models)) continue;
    for (const model of provider.models) {
      // 存储层写入前会丢弃 id 为空白的模型。
      if (!isRecord(model) || (typeof model.id === "string" && !model.id.trim())) continue;
      for (const field of SAMPLING_PARAMS_FIELDS) {
        if (!validSamplingParams(field, model[field])) {
          throw new SamplingParamsError(`${providerId}/${typeof model.id === "string" ? model.id : "?"}`, field);
        }
      }
    }
  }
}
