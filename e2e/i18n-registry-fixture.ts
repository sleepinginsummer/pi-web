// 仅在显式的 E2E 测试构建中替换注册表，兼容历史用例的英文定位器。
// 正常生产构建不引用本文件，也不引入英文消息。
import { enLocale } from "../lib/i18n/messages/en";
import { zhCNLocale } from "../lib/i18n/messages/zh-CN";
import type { Locale, LocalePlugin } from "../lib/i18n/types";

const plugins: LocalePlugin[] = [enLocale, zhCNLocale];
export function getLocalePlugin(id: string): LocalePlugin | undefined { return plugins.find((plugin) => plugin.id === id); }
export function getSupportedLocales(): string[] { return plugins.map((plugin) => plugin.id); }
export function resolveBrowserLocale(languages: readonly string[]): Locale {
  for (const language of languages) {
    const normalized = language.toLowerCase();
    if (normalized === "zh" || normalized.startsWith("zh-")) return "zh-CN";
    if (normalized === "en" || normalized.startsWith("en-")) return "en";
  }
  return "en";
}
