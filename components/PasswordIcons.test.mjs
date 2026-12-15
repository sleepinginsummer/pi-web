import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("./PasswordIcons.tsx", import.meta.url), "utf8");

test("password reveal icons are one decorative eye pair on a shared grid", () => {
  assert.match(source, /aria-hidden="true"/);
  assert.match(source, /viewBox="0 0 24 24"/);
  assert.match(source, /stroke="currentColor"/);
  assert.match(source, /export function EyeIcon/);
  assert.match(source, /<circle cx="12" cy="12" r="3" \/>/);
  assert.match(source, /export function EyeOffIcon/);
  assert.match(source, /M1 1l22 22/);
});
