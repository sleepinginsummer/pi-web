import assert from "node:assert/strict";
import test from "node:test";
import {
  attachTouchPaste,
  keepPasteOutOfTextarea,
  TOUCH_PASTE_CLASS,
  TOUCH_PASTE_HELD_CLASS,
  touchPastePosition,
} from "./terminal-touch-paste.ts";

function fakeElement() {
  const target = new EventTarget();
  const classes = new Set();
  const style = new Map();
  return Object.assign(target, {
    classes,
    style: { setProperty: (name, value) => style.set(name, value), get: (name) => style.get(name) },
    classList: { add: (name) => classes.add(name), remove: (name) => classes.delete(name), contains: (name) => classes.has(name) },
    getBoundingClientRect: () => ({ left: 10, top: 100 }),
  });
}

function touchStart(...points) {
  const event = new Event("touchstart");
  event.touches = points;
  return event;
}

test("文本框以手指为中心，位置相对终端屏幕计算", () => {
  assert.deepEqual(touchPastePosition({ clientX: 110, clientY: 250 }, { left: 10, top: 100 }), { x: 78, y: 128 });
});

test("触摸把文本框固定在手指下，直到输入、粘贴或失焦", async () => {
  const root = fakeElement();
  const screen = fakeElement();
  const textarea = fakeElement();
  const detach = attachTouchPaste(root, screen, textarea);
  assert.ok(root.classes.has(TOUCH_PASTE_CLASS));

  root.dispatchEvent(touchStart({ clientX: 60, clientY: 140 }));
  assert.ok(root.classes.has(TOUCH_PASTE_HELD_CLASS));
  assert.equal(root.style.get("--touch-paste-x"), "28px");
  assert.equal(root.style.get("--touch-paste-y"), "18px");

  for (const type of ["keydown", "compositionstart", "input", "blur"]) {
    root.dispatchEvent(touchStart({ clientX: 60, clientY: 140 }));
    textarea.dispatchEvent(new Event(type));
    assert.ok(!root.classes.has(TOUCH_PASTE_HELD_CLASS), type);
  }

  // 粘贴只在 paste 事件之后才释放文本框，菜单发送的粘贴仍能命中它。
  root.dispatchEvent(touchStart({ clientX: 60, clientY: 140 }));
  textarea.dispatchEvent(new Event("paste"));
  assert.ok(root.classes.has(TOUCH_PASTE_HELD_CLASS));
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(!root.classes.has(TOUCH_PASTE_HELD_CLASS));

  // 双指（缩放）不算长按。
  root.dispatchEvent(touchStart({ clientX: 60, clientY: 140 }));
  root.dispatchEvent(touchStart({ clientX: 60, clientY: 140 }, { clientX: 90, clientY: 140 }));
  assert.ok(!root.classes.has(TOUCH_PASTE_HELD_CLASS));

  root.dispatchEvent(touchStart({ clientX: 60, clientY: 140 }));
  detach();
  assert.equal(root.classes.size, 0);
  root.dispatchEvent(touchStart({ clientX: 60, clientY: 140 }));
  assert.equal(root.classes.size, 0, "解绑后触摸不再改变状态");
});

test("带文本的粘贴不会留在隐藏文本框里；不带文本的粘贴不拦截", () => {
  const textarea = new EventTarget();
  const detach = keepPasteOutOfTextarea(textarea);
  const paste = (types) => {
    const event = new Event("paste", { cancelable: true });
    event.clipboardData = { types };
    textarea.dispatchEvent(event);
    return event.defaultPrevented;
  };
  assert.equal(paste(["text/plain"]), true);
  assert.equal(paste(["Files"]), false);
  detach();
  assert.equal(paste(["text/plain"]), false);
});
