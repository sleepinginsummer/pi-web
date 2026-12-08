import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
  getLocalePlugin,
  getSupportedLocales,
  resolveBrowserLocale,
} = await jiti.import("./registry.ts");
// 英文仅用于测试中文词条完整性，不通过页面注册表加载。
const { enLocale } = await jiti.import("./messages/en.ts");

test("浏览器语言统一回退到已启用的中文", () => {
  for (const languages of [["zh-CN", "en-US"], ["zh"], ["en-US", "zh-CN"], ["en-US"], ["fr-FR"], []]) {
    assert.equal(resolveBrowserLocale(languages), "zh-CN");
  }
});

test("returns only registered locales", () => {
  assert.deepEqual(getSupportedLocales(), ["zh-CN"]);
  assert.equal(getLocalePlugin("zh-CN").id, "zh-CN");
  assert.equal(getLocalePlugin("en"), undefined);
  assert.equal(getLocalePlugin("missing"), undefined);
});

test("built-in locale packages have the complete English key and required placeholder sets", () => {
  const englishMessages = enLocale.messages;
  const englishKeys = Object.keys(englishMessages).sort();
  const placeholders = (message) => [...message.matchAll(/\{([\w.-]+)\}/g)].map((match) => match[1]).sort();
  const optionalPlaceholders = { "files.conflictSummary": ["countSuffix"] };

  for (const locale of getSupportedLocales().filter((id) => id !== "en")) {
    const messages = getLocalePlugin(locale).messages;
    assert.deepEqual(Object.keys(messages).sort(), englishKeys, `${locale} keys must match English`);
    for (const key of englishKeys) {
      const optional = optionalPlaceholders[key] ?? [];
      const required = placeholders(englishMessages[key]).filter((name) => !optional.includes(name));
      const translated = placeholders(messages[key]).filter((name) => !optional.includes(name));
      assert.deepEqual(translated, required, `${locale}.${key} placeholders must match English`);
    }
  }
});
