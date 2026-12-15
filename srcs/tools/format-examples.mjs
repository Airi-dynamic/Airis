#!/usr/bin/env node
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ownedExampleFiles,
  safeExamplePath,
  formatExampleFile,
  formatExampleExcerpts,
} from "./example-format.mjs";
import { exampleCollections, parseCollectionArgs } from "./example-collections.mjs";
import { normalizeMarkdownComments } from "./normalize-doc-comments.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../.."),
  usage = "usage: format-examples.mjs [--write|--check] [--assets-only] [--collection ID]...",
  { collections, options } = parseCollectionArgs(
    process.argv.slice(2),
    ["--write", "--check", "--assets-only"],
    usage,
  );
if (options.has("--write") && options.has("--check")) throw Error(usage);
const changes = [],
  failures = [],
  plan = [];
// Each collection formats only the example directory it declares and its own documents.
for (const { id, directory, config } of exampleCollections(root, collections)) {
  for (const relative of await ownedExampleFiles(root, config.exampleRoot)) {
    const file = await safeExamplePath(root, config.exampleRoot, relative),
      before = await fs.readFile(file, "utf8");
    const after = await formatExampleFile(relative, before, { root, exampleSource: config.exampleSource });
    if (before !== after) {
      plan.push({ file, before, after });
      changes.push({ collection: id, asset: relative });
    }
  }
  if (options.has("--assets-only")) continue;
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
    const file = path.join(directory, entry.name),
      before = await fs.readFile(file, "utf8");
    const normalized = normalizeMarkdownComments(before);
    const formatted = await formatExampleExcerpts(normalized.text, root, config.exampleRoot);
    failures.push(...formatted.failures.map((failure) => ({ file, ...failure })));
    if (formatted.text !== before) {
      plan.push({ file, before, after: formatted.text });
      changes.push({
        collection: id,
        document: entry.name,
        normalized: normalized.changes.length,
        json: formatted.changes,
      });
    }
  }
}
// Plan everything first, then reject concurrent edits before touching any file.
if (options.has("--write") && !failures.length) {
  for (const item of plan)
    if ((await fs.readFile(item.file, "utf8")) !== item.before) throw Error(`concurrent edit: ${item.file}`);
  for (const item of plan) await fs.writeFile(item.file, item.after);
}
console.log(
  JSON.stringify(
    {
      write: options.has("--write"),
      applied: options.has("--write") && !failures.length,
      changes,
      failures,
    },
    null,
    2,
  ),
);
if (failures.length || (options.has("--check") && changes.length)) process.exitCode = 1;
