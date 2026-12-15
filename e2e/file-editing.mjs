import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

/**
 * 编辑场景夹具：在 e2e 服务启动前写入测试项目，保证资源管理器初始树能列出它们。
 */
export function prepareFileEditing(project) {
  const yaml = join(project, "editing-demo.yaml");
  const conflict = join(project, "editing-conflict.txt");
  const table = join(project, "editing-table.md");
  const html = join(project, "editing-preview.html");
  const tooBig = join(project, "editing-too-big.txt");
  writeFileSync(yaml, "name: first\nitems:\n  - one\n  - two\n");
  writeFileSync(conflict, "before\n");
  writeFileSync(table, "# Editing table\n\n| Kind | Value |\n| --- | --- |\n| first | one |\n");
  writeFileSync(html, `<!doctype html><html><body><p id="editing-preview">Editable preview</p><script>window.editingPreview = true;</script></body></html>`);
  writeFileSync(tooBig, "x".repeat(300 * 1024));
  return { yaml, conflict, table, html, tooBig };
}

async function waitForFile(filePath, expected) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    let actual = null;
    try {
      actual = readFileSync(filePath, "utf8");
    } catch {
      actual = null;
    }
    if (actual === expected) return;
    if (Date.now() > deadline) assert.equal(actual, expected, `${basename(filePath)} 未写入预期内容`);
    await delay(50);
  }
}

async function openTreeFile(page, filePath) {
  const showSidebar = page.getByRole("button", { name: "Show sidebar", exact: true });
  if (await showSidebar.isVisible()) await showSidebar.click();
  const panel = page.locator("#file-panel");
  const row = page
    .locator(".file-tree-row")
    .filter({ has: page.getByTitle(filePath.replace(/\\/g, "/"), { exact: true }) })
    .last();
  await row.scrollIntoViewIfNeeded();
  await row.click({ position: { x: 10, y: 10 } });
  await panel.locator(".file-viewer-path", { hasText: basename(filePath) }).waitFor();
  return panel;
}

async function answerDiscardDialog(page, action, accept = true) {
  // 必须先处理原生确认框，浏览器才会让触发它的 click 完成。
  await Promise.all([
    page.waitForEvent("dialog").then(async (dialog) => {
      const message = dialog.message();
      if (accept) await dialog.accept();
      else await dialog.dismiss();
      assert.match(message, /Discard unsaved changes to /);
    }),
    action(),
  ]);
}

/**
 * 独立文件编辑 e2e：覆盖保存/重载冲突、草稿跨标签恢复、取消确认、Markdown 表格
 * 往返、HTML 预览沙盒保留、过大文件不可编辑与路径复制按钮保留。
 */
export async function checkFileEditing(page, files) {
  const panel = page.locator("#file-panel");
  const initiallyOpen = await panel.evaluate((element) => element.classList.contains("right-panel-open"));

  // 1. 打开 YAML，进入编辑并用 Ctrl/Cmd+S 保存；CRLF/LF 由文件决定，这里夹具是 LF。
  await openTreeFile(page, files.yaml);
  await panel.getByRole("button", { name: "Edit", exact: true }).click();
  const editor = panel.locator("textarea.file-text-editor");
  await editor.waitFor();
  assert.equal(await editor.inputValue(), "name: first\nitems:\n  - one\n  - two\n");
  assert.equal(await editor.getAttribute("wrap"), "off");
  // 编辑时隐藏提及按钮，但路径复制/下载仍在。
  assert.equal(await panel.getByRole("button", { name: "mention", exact: true }).count(), 0);
  assert.ok(await panel.getByRole("button", { name: "Copy full path", exact: true }).isVisible());
  await editor.fill("name: edited\nitems:\n  - one\n  - three\n");
  await editor.press(process.platform === "darwin" ? "Meta+s" : "Control+s");
  await panel.locator("textarea.file-text-editor").waitFor({ state: "detached" });
  await waitForFile(files.yaml, "name: edited\nitems:\n  - one\n  - three\n");
  await panel.getByRole("button", { name: "Edit", exact: true }).waitFor();

  // 2. 未保存草稿在取消时询问；拒绝后保留，切换标签/重新挂载后仍能找回。
  await panel.getByRole("button", { name: "Edit", exact: true }).click();
  await panel.locator("textarea.file-text-editor").waitFor();
  await panel.locator("textarea.file-text-editor").fill("unsaved draft text\n");
  await answerDiscardDialog(page, () => panel.getByRole("button", { name: "Cancel", exact: true }).click(), false);
  assert.equal(await panel.locator("textarea.file-text-editor").inputValue(), "unsaved draft text\n");

  await openTreeFile(page, files.conflict);
  await panel.locator(".file-viewer-path", { hasText: "editing-conflict.txt" }).waitFor();
  const yamlTab = panel.getByRole("tab", { name: "editing-demo.yaml", exact: true });
  await yamlTab.click();
  await panel.locator("textarea.file-text-editor").waitFor();
  assert.equal(await panel.locator("textarea.file-text-editor").inputValue(), "unsaved draft text\n");
  // 接受丢弃后回到磁盘内容（上次保存后的内容），编辑结束。
  await answerDiscardDialog(page, () => panel.getByRole("button", { name: "Cancel", exact: true }).click());
  await panel.locator("textarea.file-text-editor").waitFor({ state: "detached" });
  await waitForFile(files.yaml, "name: edited\nitems:\n  - one\n  - three\n");

  // 3. 磁盘变化：watch 触发提示，保存不可用；Reload 询问后载入磁盘新内容。
  await openTreeFile(page, files.conflict);
  await panel.getByRole("button", { name: "Edit", exact: true }).click();
  await panel.locator("textarea.file-text-editor").waitFor();
  await panel.locator("textarea.file-text-editor").fill("local edit\n");
  writeFileSync(files.conflict, "disk changed\n");
  const notice = panel.locator(".file-editor-notice");
  await notice.waitFor();
  await notice.getByText("The file changed on disk.", { exact: true }).waitFor();
  const saveButton = panel.getByRole("button", { name: "Save", exact: true });
  assert.equal(await saveButton.isDisabled(), true);
  assert.ok(await notice.getByRole("button", { name: "Copy text", exact: true }).isVisible());
  await answerDiscardDialog(page, () => notice.getByRole("button", { name: "Reload", exact: true }).click());
  await panel.locator("textarea.file-text-editor").waitFor();
  await panel.locator("textarea.file-text-editor").waitFor({ state: "visible" });
  await page.waitForFunction(() => {
    const textarea = document.querySelector("#file-panel textarea.file-text-editor");
    return textarea?.value === "disk changed\n";
  });
  await panel.getByRole("button", { name: "Cancel", exact: true }).click();
  await panel.locator("textarea.file-text-editor").waitFor({ state: "detached" });

  // 4. Markdown 表格从预览进入编辑，保存后回到预览并展示新单元格。
  await openTreeFile(page, files.table);
  await panel.locator(".markdown-body table").waitFor();
  await panel.getByRole("button", { name: "Edit", exact: true }).click();
  await panel.locator("textarea.file-text-editor").waitFor();
  await panel.locator("textarea.file-text-editor").fill("# Editing table\n\n| Kind | Value |\n| --- | --- |\n| second | two |\n");
  await panel.getByRole("button", { name: "Save", exact: true }).click();
  await panel.locator("textarea.file-text-editor").waitFor({ state: "detached" });
  await panel.getByText("second", { exact: true }).waitFor();
  await panel.locator(".markdown-body table").waitFor();
  await waitForFile(files.table, "# Editing table\n\n| Kind | Value |\n| --- | --- |\n| second | two |\n");

  // 5. HTML 预览保留沙盒；进入编辑再取消后仍回到预览。
  await openTreeFile(page, files.html);
  const iframe = panel.locator("iframe");
  await iframe.waitFor();
  assert.equal(await iframe.getAttribute("sandbox"), "allow-scripts");
  await panel.getByRole("button", { name: "Edit", exact: true }).click();
  await panel.locator("textarea.file-text-editor").waitFor();
  assert.match(await panel.locator("textarea.file-text-editor").inputValue(), /Editable preview/);
  await panel.getByRole("button", { name: "Cancel", exact: true }).click();
  await panel.locator("iframe").waitFor();
  assert.equal(await panel.locator("iframe").getAttribute("sandbox"), "allow-scripts");

  // 6. 超过分块大小的文件显示不可编辑及原因，点击不会进入编辑。
  await openTreeFile(page, files.tooBig);
  const editButton = panel.getByRole("button", { name: "Edit", exact: true });
  await editButton.waitFor();
  assert.equal(await editButton.getAttribute("aria-disabled"), "true");
  assert.equal(await editButton.getAttribute("title"), "Too large to edit here");
  // aria-disabled 会让 Playwright 的 click 一直等待启用。用键盘验证实际激活也不会进入编辑。
  await editButton.press("Enter");
  assert.equal(await panel.locator("textarea.file-text-editor").count(), 0);

  if (!initiallyOpen && await panel.evaluate((element) => element.classList.contains("right-panel-open"))) {
    await page.getByRole("button", { name: "Hide file panel", exact: true }).click();
  }
  console.log(`PASS: in-place file editing at ${page.viewportSize().width}px`);
}
