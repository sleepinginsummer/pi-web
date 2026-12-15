import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { sessionNotFoundError, sessionRequestErrorStatus } = await createJiti(import.meta.url).import("./errors.ts");

test("只有会话本身缺失才返回 404，模型服务的 404 不能让客户端放弃会话", () => {
  assert.equal(sessionRequestErrorStatus(sessionNotFoundError()), 404);
  assert.equal(sessionRequestErrorStatus(Object.assign(new Error("Model not found"), { status: 404 })), 500);
  assert.equal(sessionRequestErrorStatus({ refusal: true, status: 429 }), 500);
  assert.equal(sessionRequestErrorStatus(null), 500);
});
