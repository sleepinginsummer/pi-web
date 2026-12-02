import assert from "node:assert/strict";
import test from "node:test";
import {
  computeReorderShift,
  computeReorderTargetIndex,
  getReorderItemStyle,
} from "./reorder-drag.ts";

test("computeReorderTargetIndex 按静态快照中点稳定切换目标位置", () => {
  const rects = [
    { id: "a", top: 0, height: 40 },
    { id: "b", top: 40, height: 100 },
    { id: "c", top: 140, height: 60 },
  ];

  // 从 a(0) 向下拖：未过 b 中点(90)留在 0；过 b 中点变 1；过 c 中点(170)变 2。
  assert.equal(computeReorderTargetIndex(rects, 0, 89), 0);
  assert.equal(computeReorderTargetIndex(rects, 0, 91), 1);
  assert.equal(computeReorderTargetIndex(rects, 0, 171), 2);

  // 从 c(2) 向上拖：未过 b 中点(90)留在 2；过 b 中点变 1；过 a 中点(20)变 0。
  assert.equal(computeReorderTargetIndex(rects, 2, 91), 2);
  assert.equal(computeReorderTargetIndex(rects, 2, 89), 1);
  assert.equal(computeReorderTargetIndex(rects, 2, 19), 0);
});

test("computeReorderShift 对不等高列表与带间距列表给出精确排挤位移", () => {
  // 含 8px 间距的不等高项目块
  const rects = [
    { id: "a", top: 0, height: 40 },
    { id: "b", top: 48, height: 100 },
    { id: "c", top: 156, height: 60 },
  ];

  // a(0) 拖到 c(2)：b、c 各上移 48px，a 下移到新末尾 (216 - 40 = 176)
  assert.equal(computeReorderShift(rects, 0, 2, 0), 176);
  assert.equal(computeReorderShift(rects, 0, 2, 1), -48);
  assert.equal(computeReorderShift(rects, 0, 2, 2), -48);

  // c(2) 拖到 a(0)：a、b 各下移 68px (60 + 8)，c 上移 -156px
  assert.equal(computeReorderShift(rects, 2, 0, 2), -156);
  assert.equal(computeReorderShift(rects, 2, 0, 0), 68);
  assert.equal(computeReorderShift(rects, 2, 0, 1), 68);
});

test("getReorderItemStyle 在非拖拽态返回 undefined，拖拽态输出排挤 transform 与源占位样式", () => {
  assert.equal(getReorderItemStyle(false, false, 0), undefined);
  const moved = getReorderItemStyle(true, false, -54);
  assert.equal(moved.transform, "translate3d(0, -54px, 0)");
  assert.equal(moved.opacity, undefined);

  const source = getReorderItemStyle(true, true, 54);
  assert.equal(source.transform, "translate3d(0, 54px, 0)");
  assert.equal(source.opacity, 0.42);
  assert.equal(source.position, undefined);
});

test("展开项目使用标题命中区域判定目标，同时保留整块排挤位移", () => {
  const rects = [
    { id: "a", top: 0, height: 100, hitTop: 0, hitHeight: 34 },
    { id: "b", top: 100, height: 1000, hitTop: 100, hitHeight: 34 },
    { id: "c", top: 1100, height: 200, hitTop: 1100, hitHeight: 34 },
  ];

  // 把 a 拖到展开项目 b 的标题中点（y=117）即可切换目标为 b，无需拖过整块中点（y=600）。
  assert.equal(computeReorderTargetIndex(rects, 0, 116), 0);
  assert.equal(computeReorderTargetIndex(rects, 0, 117), 1);
  assert.equal(computeReorderTargetIndex(rects, 0, 1117), 2);

  // 从 c 向上拖到 b 的标题中点（y=117）切换目标为 b，拖到 a 的标题中点（y=17）切换目标为 a。
  assert.equal(computeReorderTargetIndex(rects, 2, 500), 2);
  assert.equal(computeReorderTargetIndex(rects, 2, 117), 1);
  assert.equal(computeReorderTargetIndex(rects, 2, 17), 0);

  // 排挤位移仍按整块高度计算：a(100px) 与 b(1000px) 互换时，a 下移 1000px，b 上移 100px。
  assert.equal(computeReorderShift(rects, 0, 1, 0), 1000);
  assert.equal(computeReorderShift(rects, 0, 1, 1), -100);
});
