import { isRecord } from "./is-record";
import { normalizeContextWindowOverrides, type ModelContextConfig } from "./model-context";

/**
 * 判断两份设置草稿是否表达同一份内容，关闭设置时据此提示是否丢弃修改。
 * 对象键顺序无关：各面板会从表单和文件重建对象，只有值有意义。
 * 值为 `undefined` 的键按 JSON 语义等同于不存在的键；
 * 数组保留顺序，因为服务商的模型列表顺序有意义。
 */
export function sameSettingsDraft(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((value, index) => sameSettingsDraft(value, right[index]));
  }
  if (!isRecord(left) || !isRecord(right)) return false;
  const leftKeys = Object.keys(left).filter((key) => left[key] !== undefined);
  const rightKeys = Object.keys(right).filter((key) => right[key] !== undefined);
  return leftKeys.length === rightKeys.length
    && leftKeys.every((key) => Object.hasOwn(right, key) && sameSettingsDraft(left[key], right[key]));
}

/**
 * 判断 models.json 草稿是否偏离已加载或最后一次保存的文件。
 * 保存会把文本输入的上下文窗口写成数字，因此两侧先规范成保存后的形状再比较；
 * 保存会拒绝的草稿保持输入原样，仍会被当作修改。
 */
export function sameModelsConfigDraft(left: unknown, right: unknown): boolean {
  return sameSettingsDraft(modelsConfigSnapshot(left), modelsConfigSnapshot(right));
}

function modelsConfigSnapshot(config: unknown): unknown {
  try {
    return normalizeContextWindowOverrides(config as ModelContextConfig);
  } catch {
    return config;
  }
}
