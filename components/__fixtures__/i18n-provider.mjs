import React from "react";
import { enLocale } from "../../lib/i18n/messages/en.ts";
import { translateMessage } from "../../lib/i18n/format.ts";

// 控件行为测试显式选择字典，不依赖应用首屏当前只启用中文的产品默认值。
const value = {
  locale: "en", supportedLocales: [enLocale],
  setLocale() { throw new Error("语言切换测试请使用真实 I18nProvider"); },
  t: (key, params) => translateMessage("en", key, { en: enLocale.messages }, params),
};
export function createEnglishTestProvider(context) {
  return function TestI18nProvider({ children }) {
    return React.createElement(context.Provider, { value }, children);
  };
}
