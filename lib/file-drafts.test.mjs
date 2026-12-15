import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
  dropFileDrafts,
  endFileDraft,
  fileDraftAfterSave,
  findFileDraft,
  getFileDraft,
  getFileDraftRevision,
  hasUnsavedFileDraft,
  isFileDraftDirty,
  markFileDraftConflict,
  moveFileDrafts,
  rebaseFileDraft,
  setFileDraftText,
  startFileDraft,
} = await jiti.import("./file-drafts.ts");

const PATH = "/project/config.yaml";

function start(text = "a: 1\n", base = "0".repeat(64), filePath = PATH) {
  startFileDraft(filePath, { text, base, returnMode: "source" });
  return getFileDraft(filePath).revision;
}

test("输入与 rebase 保持草稿 revision；新草稿时才递增", () => {
  const revision = start();
  try {
    setFileDraftText(PATH, "a: 2\n");
    assert.equal(getFileDraft(PATH).revision, revision);
    assert.ok(isFileDraftDirty(getFileDraft(PATH)));
    rebaseFileDraft(revision, "a: 2\n", "1".repeat(64));
    assert.equal(getFileDraft(PATH).revision, revision);
    assert.equal(getFileDraft(PATH).base, "1".repeat(64));
    assert.equal(isFileDraftDirty(getFileDraft(PATH)), false);
    assert.notEqual(start(), revision);
  } finally {
    endFileDraft(PATH);
  }
});

test("保存响应不会影响之后新建的草稿", () => {
  try {
    // 旧草稿已经发出保存；用户随后取消并重新进入编辑。
    const old = start("a: 1\n", "0".repeat(64));
    endFileDraft(PATH);
    const current = start("a: 1\n", "2".repeat(64));
    setFileDraftText(PATH, "a: 3\n");

    assert.equal(getFileDraftRevision(PATH, old), undefined);
    rebaseFileDraft(old, "a: 9\n", "9".repeat(64));
    markFileDraftConflict(old);
    const draft = getFileDraft(PATH);
    assert.equal(draft.revision, current);
    assert.equal(draft.base, "2".repeat(64));
    assert.equal(draft.original, "a: 1\n");
    assert.equal(draft.conflict, false);

    markFileDraftConflict(current);
    assert.equal(getFileDraft(PATH).conflict, true);
  } finally {
    endFileDraft(PATH);
  }
});

// 保存期间在资源管理器里重命名文件：草稿（保持 revision）和标签移动到新路径，
// 保存响应必须在新路径结算草稿，否则草稿保留旧 base，下一次查看会误报磁盘已变化。
test("保存响应按 revision 在新路径结算被重命名的草稿", () => {
  const MOVED = "/project/renamed.yaml";
  try {
    const revision = start("a: 1\n");
    setFileDraftText(PATH, "a: 2\n");
    const sent = getFileDraft(PATH).text;
    moveFileDrafts((filePath) => (filePath === PATH ? MOVED : null));
    assert.equal(findFileDraft(revision)?.filePath, MOVED);
    assert.deepEqual(fileDraftAfterSave(revision, sent), { kind: "done", filePath: MOVED });

    // 保存发送后又继续输入：在新路径上基于已保存文本继续编辑。
    setFileDraftText(MOVED, "a: 3\n");
    assert.deepEqual(fileDraftAfterSave(revision, sent), { kind: "typed", filePath: MOVED });
    rebaseFileDraft(revision, sent, "2".repeat(64));
    const rebased = getFileDraft(MOVED);
    assert.equal(rebased.base, "2".repeat(64));
    assert.equal(rebased.original, "a: 2\n");
    assert.equal(rebased.text, "a: 3\n");
    assert.equal(rebased.conflict, false);

    markFileDraftConflict(revision);
    assert.equal(getFileDraft(MOVED).conflict, true);
    endFileDraft(MOVED);
    assert.deepEqual(fileDraftAfterSave(revision, sent), { kind: "gone" });
  } finally {
    endFileDraft(PATH);
    endFileDraft(MOVED);
  }
});

test("移动和删除条目时草稿按路径跟随或丢弃，未受影响路径保持不动", () => {
  const folder = "/project/docs";
  const nested = "/project/docs/guide.md";
  const other = "/project/other.md";
  try {
    start("one", "0".repeat(64), folder);
    start("nested", "0".repeat(64), nested);
    start("other", "0".repeat(64), other);
    setFileDraftText(folder, "dirty");
    assert.equal(hasUnsavedFileDraft(folder), true);
    assert.equal(hasUnsavedFileDraft(nested), false);

    moveFileDrafts((filePath) => {
      if (filePath === folder) return "/project/notes";
      if (filePath.startsWith(`${folder}/`)) return `/project/notes${filePath.slice(folder.length)}`;
      return null;
    });
    assert.equal(getFileDraft(folder), undefined);
    assert.equal(getFileDraft("/project/notes").text, "dirty");
    assert.equal(getFileDraft("/project/notes/guide.md").text, "nested");
    assert.equal(getFileDraft(other).text, "other");

    dropFileDrafts((filePath) => filePath === "/project/notes" || filePath.startsWith("/project/notes/"));
    assert.equal(getFileDraft("/project/notes"), undefined);
    assert.equal(getFileDraft("/project/notes/guide.md"), undefined);
    assert.equal(getFileDraft(other).text, "other");
  } finally {
    endFileDraft(folder);
    endFileDraft("/project/notes");
    endFileDraft(nested);
    endFileDraft("/project/notes/guide.md");
    endFileDraft(other);
  }
});
