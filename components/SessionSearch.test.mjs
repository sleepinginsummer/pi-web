import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const { sessionSearchCount } = await jiti.import("./SessionSearch.tsx");
const { translateMessage } = await jiti.import("../lib/i18n/format.ts");
const { enLocale } = await jiti.import("../lib/i18n/messages/en.ts");

const t = (key, params) => translateMessage("en", key, { en: enLocale.messages }, params);

test("the results' count says one conversation in the singular", () => {
  assert.equal(sessionSearchCount(t, 1), "1 matching conversation");
  assert.equal(sessionSearchCount(t, 3), "3 matching conversations");
});
