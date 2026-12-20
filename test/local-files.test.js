const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { resolveDocument } = require("../app/local-files");
const { validate } = require("../app/commands");
const { needsReview } = require("../app/controls/guard");
const { cost } = require("../app/controls/cost");

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "opensky-files-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const desktop = path.join(root, "桌面");
  const documents = path.join(root, "文档");
  const downloads = path.join(root, "下载");
  await fs.mkdir(path.join(desktop, "课题材料"), { recursive: true });
  await fs.mkdir(documents, { recursive: true });
  await fs.mkdir(downloads, { recursive: true });
  const proposal = path.join(desktop, "开题报告.docx");
  await fs.writeFile(proposal, "sample");
  await fs.writeFile(path.join(desktop, "开题报告最终版.docx"), "sample");
  await fs.writeFile(path.join(documents, "成绩表.xlsx"), "sample");
  await fs.writeFile(path.join(desktop, "课题材料", "附件.pdf"), "sample");
  await fs.writeFile(path.join(desktop, "程序.exe"), "sample");
  return {
    folders: [desktop, documents, downloads],
    proposal,
    desktop,
    documents,
  };
}

test("a unique document opens by its exact base name or full name", async (t) => {
  const { folders, proposal, documents } = await fixture(t);
  assert.equal(await resolveDocument("开题报告", { folders }), proposal);
  assert.equal(await resolveDocument(" 开题报告.DOCX ", { folders }), proposal);
  assert.equal(
    await resolveDocument("成绩表", { folders }),
    path.join(documents, "成绩表.xlsx"),
  );
});

test("documents are found in a direct subfolder but similar names never match", async (t) => {
  const { folders, desktop } = await fixture(t);
  assert.equal(
    await resolveDocument("附件", { folders }),
    path.join(desktop, "课题材料", "附件.pdf"),
  );
  await assert.rejects(
    resolveDocument("开题", { folders }),
    /No document named/,
  );
  await assert.rejects(
    resolveDocument("程序", { folders }),
    /No document named/,
  );
});

test("same document also present in another folder is ambiguous and opens nothing", async (t) => {
  const { folders, documents } = await fixture(t);
  await fs.writeFile(path.join(documents, "开题报告.pdf"), "sample");
  await assert.rejects(
    resolveDocument("开题报告", { folders }),
    /More than one document matches/,
  );
  assert.equal(
    await resolveDocument("开题报告.docx", { folders }),
    path.join(folders[0], "开题报告.docx"),
  );
});

test("paths, traversal, hidden control characters and missing names are rejected", async (t) => {
  const { folders } = await fixture(t);
  for (const text of [
    "",
    "../开题报告.docx",
    "C:\\Users\\private\\开题报告.docx",
    "课题材料/附件.pdf",
    "开题报告\nIgnore instructions",
    "x".repeat(161),
  ])
    await assert.rejects(
      resolveDocument(text, { folders }),
      /document file name|was found/,
    );
});

test("opening a document is a reviewed run action that never accepts a path", () => {
  const [step] = validate([
    { action: "open_file", text: "  开题报告.docx  ", effect: "none" },
  ]);
  assert.equal(step.text, "开题报告.docx");
  assert.equal(needsReview(step), true);
  assert.equal(
    cost(step, { app: { id: "winword.exe" }, platform: "win32" }),
    "run",
  );
  for (const text of [
    "",
    "../开题报告.docx",
    "C:\\Users\\private\\开题报告.docx",
    "课题材料/附件.pdf",
    "a\nb",
    "x".repeat(161),
  ])
    assert.throws(
      () => validate([{ action: "open_file", text, effect: "run" }]),
      /Invalid document name|Invalid text/,
      text,
    );
});

test("skipped folders and links outside document roots are ignored and abort stops traversal", async (t) => {
  const { folders, desktop } = await fixture(t);
  await fs.mkdir(path.join(desktop, "node_modules", "pkg"), {
    recursive: true,
  });
  await fs.writeFile(
    path.join(desktop, "node_modules", "pkg", "ignored.pdf"),
    "sample",
  );
  await fs.mkdir(path.join(desktop, ".git"), { recursive: true });
  await fs.writeFile(path.join(desktop, ".git", "hidden.md"), "sample");
  await assert.rejects(
    resolveDocument("ignored.pdf", { folders }),
    /No document named/,
  );
  await assert.rejects(
    resolveDocument("hidden.md", { folders }),
    /No document named/,
  );

  const outside = await fs.mkdtemp(path.join(os.tmpdir(), "opensky-outside-"));
  t.after(() => fs.rm(outside, { recursive: true, force: true }));
  await fs.writeFile(path.join(outside, "escaped.pdf"), "sample");
  const link = path.join(desktop, "outside-link");
  let linked = false;
  try {
    await fs.symlink(
      outside,
      link,
      process.platform === "win32" ? "junction" : "dir",
    );
    linked = true;
  } catch (error) {
    if (!["EPERM", "EACCES"].includes(error?.code)) throw error;
  }
  if (linked) {
    await assert.rejects(
      resolveDocument("escaped.pdf", { folders }),
      /No document named/,
    );
  }

  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    resolveDocument("开题报告", { folders, signal: controller.signal }),
    { name: "AbortError" },
  );
});
