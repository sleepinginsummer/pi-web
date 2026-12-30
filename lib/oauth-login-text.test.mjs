import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { localizeOAuthText } = await jiti.import("./oauth-login-text.ts");

test("only the Radius final address prompt uses the new translation", () => {
  const prompt = "Continue in your browser. If the browser is on another machine, paste the final address from its address bar here:";
  assert.equal(localizeOAuthText(prompt, (key) => key), "models.oauthText.pasteFinalAddress");
  assert.equal(localizeOAuthText(`${prompt} custom`, (key) => key), `${prompt} custom`);
});
