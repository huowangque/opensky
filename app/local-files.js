const fs = require("node:fs/promises");
const path = require("node:path");

const extensions = new Set([
  ".doc",
  ".docx",
  ".xls",
  ".xlsx",
  ".ppt",
  ".pptx",
  ".pdf",
  ".txt",
  ".md",
  ".rtf",
  ".odt",
  ".ods",
  ".odp",
  ".csv",
]);
const skipped = new Set([
  "$recycle.bin",
  "system volume information",
  "node_modules",
  ".git",
]);
const fold = (value) =>
  String(value).normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();

const norm = (value) =>
  process.platform === "win32" ? value.toLowerCase() : value;
const within = (parent, child) => {
  const rel = path.relative(norm(parent), norm(child));
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel))
  );
};

function documentName(text, error = "Invalid document name") {
  if (typeof text !== "string" || /[\r\n\0]/.test(text)) throw Error(error);
  const name = text.trim().replace(/\s+/g, " ");
  if (
    !name ||
    name.length > 160 ||
    /[\\/\0\r\n]/.test(name) ||
    /^[a-z]:/i.test(name) ||
    name === "." ||
    name === ".."
  )
    throw Error(error);
  return name;
}

function wantedNames(text) {
  const raw = documentName(
    text,
    "Enter a document file name, not a folder or path.",
  );
  const ext = path.extname(raw).toLowerCase();
  return {
    display: raw,
    full: fold(raw),
    exactExtension: extensions.has(ext),
    base: fold(extensions.has(ext) ? raw.slice(0, -ext.length) : raw),
  };
}

// Find an exact document name in the user's own document folders. No fuzzy
// matching: one match opens, zero or several matches open nothing.
async function resolveDocument(
  text,
  { folders = [], maxDepth = 5, maxEntries = 10000, signal } = {},
) {
  const wanted = wantedNames(text);
  const matches = [];
  const seen = new Set();
  const realRoots = [];
  let entries = 0;

  for (const root of new Set(folders.map((dir) => path.resolve(dir)))) {
    signal?.throwIfAborted();
    try {
      realRoots.push(await fs.realpath(root));
    } catch {}
  }
  const insideRoots = (target) =>
    realRoots.some((root) => within(root, target));
  const read = async (dir) => {
    signal?.throwIfAborted();
    let real;
    try {
      real = await fs.realpath(dir);
    } catch {
      return [];
    }
    if (!insideRoots(real) || seen.has(real)) return [];
    seen.add(real);
    try {
      return await fs.readdir(real, { withFileTypes: true });
    } catch {
      return [];
    }
  };
  const check = (dir, entry) => {
    if (!entry.isFile()) return;
    const ext = path.extname(entry.name).toLowerCase();
    if (!extensions.has(ext)) return;
    const full = fold(entry.name);
    const base = fold(entry.name.slice(0, -ext.length));
    if (
      full === wanted.full ||
      (!wanted.exactExtension && base === wanted.base)
    )
      matches.push(path.join(dir, entry.name));
  };
  const result = async () => {
    const unique = [...new Set(matches)];
    if (!unique.length)
      throw Error('No document named "' + wanted.display + '" was found.');
    if (unique.length > 1)
      throw Error(
        'More than one document matches "' +
          wanted.display +
          '". Include its extension or use a uniquely named file.',
      );
    signal?.throwIfAborted();
    let real;
    try {
      real = await fs.realpath(unique[0]);
    } catch {
      throw Error('No document named "' + wanted.display + '" was found.');
    }
    if (!insideRoots(real))
      throw Error('No document named "' + wanted.display + '" was found.');
    return unique[0];
  };
  const queue = (direct, dir, entry, depth) => {
    if (
      entry.isDirectory() &&
      !entry.isSymbolicLink() &&
      !skipped.has(entry.name.toLowerCase())
    )
      direct.push([path.join(dir, entry.name), depth]);
  };

  const direct = [];
  for (const root of realRoots) {
    const items = await read(root);
    entries += items.length;
    for (const entry of items) {
      if (entry.isFile()) check(root, entry);
      else queue(direct, root, entry, 1);
    }
  }
  if (matches.length) return result();

  for (let i = 0; i < direct.length; i++) {
    const [dir, depth] = direct[i];
    if (depth > maxDepth) continue;
    const items = await read(dir);
    entries += items.length;
    if (entries > maxEntries)
      throw Error(
        "Too many files to search. Move the document to Desktop, Documents or Downloads.",
      );
    for (const entry of items) {
      if (entry.isFile()) check(dir, entry);
      else queue(direct, dir, entry, depth + 1);
    }
  }
  return result();
}

module.exports = { resolveDocument, documentName, extensions };
