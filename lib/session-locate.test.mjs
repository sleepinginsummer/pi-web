import assert from "node:assert/strict";
import test from "node:test";
import { resolveSessionLocateView } from "./session-locate.ts";

const base = {
  topPinned: false,
  teamMember: false,
  preferencesReady: true,
};

test("顶部置顶优先于团队与项目", () => {
  assert.equal(resolveSessionLocateView({ ...base, topPinned: true, teamMember: true }), "pinned");
});

test("已知待置顶的会话不必等偏好，直接定位到置顶树", () => {
  assert.equal(resolveSessionLocateView({ ...base, topPinned: true, preferencesReady: false }), "pinned");
});

test("首份偏好未落地时，普通目标先等待而不误判为项目", () => {
  assert.equal(resolveSessionLocateView({ ...base, preferencesReady: false }), null);
  assert.equal(resolveSessionLocateView({ ...base, preferencesReady: false, teamMember: true }), null);
});

test("偏好明确失败或落地后按真实归属定位", () => {
  assert.equal(resolveSessionLocateView({ ...base, teamMember: true }), "teams");
  assert.equal(resolveSessionLocateView(base), "projects");
});
