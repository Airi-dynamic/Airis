import assert from "node:assert/strict";
import test from "node:test";
import { symbolInventoryDiagnostics } from "../../compiler/symbols/symbol-inventory.mjs";

const collections = [
  { id: "main", symbols: "required", documents: ["a.md"] },
  { id: "paused", symbols: "required", documents: ["b.md"] },
];
const fixture = () => ({
  projects: {
    current: { root: "PROJECTS/core", revision: "a" },
    paused: { root: "PROJECTS/other", revision: "b" },
  },
  collections: {
    main: { documents: { "a.md": { project: "current" } } },
    paused: { documents: { "b.md": { project: "paused" } } },
  },
});

test("paused collections retain their real consumers; unused projects are rejected", () => {
  const lock = fixture();
  assert.deepEqual(symbolInventoryDiagnostics(lock, collections), []);
  lock.projects.obsolete = { root: "PROJECTS/core", revision: "old" };
  assert.deepEqual(symbolInventoryDiagnostics(lock, collections), ["obsolete: unused locked project"]);
});

test("deleted documents and collections do not keep projects alive", () => {
  const lock = fixture();
  lock.collections.main.documents["removed.md"] = { project: "stale" };
  lock.collections.removed = { documents: { "c.md": { project: "stale" } } };
  lock.projects.stale = { root: "PROJECTS/stale", revision: "c" };
  const result = symbolInventoryDiagnostics(lock, collections);
  assert(result.some((message) => message.includes("removed.md: stale document binding")));
  assert(result.some((message) => message.startsWith("removed:")));
  assert(result.includes("stale: unused locked project"));
});

test("one repository cannot use two revisions through different collections", () => {
  const lock = fixture();
  lock.projects.paused.root = "PROJECTS/core";
  assert.deepEqual(symbolInventoryDiagnostics(lock, collections), [
    "PROJECTS/core: mixed revisions in current and paused",
  ]);
  lock.projects.paused.revision = "a";
  assert.deepEqual(symbolInventoryDiagnostics(lock, collections), []);
});

test("required documents must keep source bindings", () => {
  const lock = fixture();
  delete lock.collections.main.documents["a.md"];
  const result = symbolInventoryDiagnostics(lock, collections);
  assert(result.includes("main/a.md: missing source binding"));
  assert(result.includes("current: unused locked project"));
});

test("optional collections may retain explicit consumers without requiring bindings for every page", () => {
  const lock = fixture();
  const scope = collections.map((collection) => ({ ...collection }));
  scope[0] = { id: "main", symbols: "optional", documents: ["a.md", "unbound.md"] };
  assert.deepEqual(symbolInventoryDiagnostics(lock, scope), []);
});
