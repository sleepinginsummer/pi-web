import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import React from "react";
import { JSDOM } from "jsdom";
import { createJiti } from "jiti";

const { window } = new JSDOM("<!doctype html><body></body>", { url: "http://localhost" });
for (const key of ["window", "document", "navigator", "HTMLElement", "Node"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
const { cleanup, fireEvent, render } = await import("@testing-library/react");
const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const { ProcessDetailsGroup } = await jiti.import("./ProcessDetailsGroup.tsx");
const { CustomMessageView } = await jiti.import("./CustomMessageView.tsx");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");
const h = React.createElement;
afterEach(cleanup);

function mount(child, inChat = false) {
  const { container } = render(h(I18nProvider, null, h("div", {
    style: { overflowY: "auto" },
    "data-process-details": inChat ? "" : undefined,
  }, child)));
  const scroller = container.firstChild;
  scroller.scrollTop = 800;
  return scroller;
}

for (const [name, inChat, rail] of [["chat summary", true, false], ["chat rail", true, true], ["standalone summary", false, false]]) {
  test(`${name} leaves only captured summary clicks to ChatWindow`, () => {
    const scroller = mount(h(ProcessDetailsGroup, {
      messageCount: 1, toolCallCount: 1, t: (key) => key,
      defaultExpanded: true, renderChildren: () => "process body",
    }), inChat);
    const header = scroller.querySelector(".process-details-summary");
    header.getBoundingClientRect = () => ({ top: header.ariaExpanded === "true" ? 40 : -260 });
    fireEvent.click(rail ? scroller.querySelector(".collapse-rail-btn") : header);
    assert.equal(header.ariaExpanded, "false");
    assert.equal(scroller.scrollTop, inChat && !rail ? 800 : 500);
  });
}

test("custom message folds in place inside the process without folding its group", () => {
  const message = { role: "custom", customType: "example", content: "message body" };
  const scroller = mount(h(ProcessDetailsGroup, {
    messageCount: 1, toolCallCount: 0, t: (key) => key, defaultExpanded: true,
    renderChildren: () => h(CustomMessageView, { message }),
  }), true);
  const header = scroller.querySelector(".transcript-card-header.is-open");
  header.getBoundingClientRect = () => ({ top: header.classList.contains("is-open") ? 64 : -236 });
  fireEvent.click(header.querySelector("button"));
  assert.equal(scroller.scrollTop, 500);
  assert.equal(header.querySelector("button").ariaExpanded, "false");
  assert.equal(scroller.querySelector(".process-details-summary").ariaExpanded, "true");
});

test("folding a task card restores its surviving task row", () => {
  const scroller = mount(h(CustomMessageView, {
    message: { role: "custom", customType: "example", content: "task body" },
    resolvedTaskReturnInfo: { kind: "review", state: "done" },
  }));
  const row = scroller.querySelector(".task-return-row");
  row.parentElement.getBoundingClientRect = () => ({ top: -350 });
  fireEvent.click(row);
  const header = scroller.querySelector(".transcript-card-header.is-open");
  header.getBoundingClientRect = () => ({ top: 50 });
  fireEvent.click(header.querySelector("button"));
  assert.equal(row.ariaExpanded, "false");
  assert.equal(header.isConnected, false);
  assert.equal(scroller.scrollTop, 400);
});
