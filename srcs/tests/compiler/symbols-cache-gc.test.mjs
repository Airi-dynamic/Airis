import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { mkdtemp, mkdir, writeFile, utimes, access, chmod, rm } from "node:fs/promises";
import { collectOutputSymbols, collectSymbolsCache } from "../../compiler/symbols/symbols-cache-gc.mjs";
import { acquireReader } from "../../compiler/storage/cache/storage-lifecycle.mjs";

test("build-scoped collection is off unless explicitly enabled", async () => {
  const saved = process.env.AIRI_SYMBOLS_CACHE_COLLECTION;
  delete process.env.AIRI_SYMBOLS_CACHE_COLLECTION;
  try {
    const result = await collectOutputSymbols({
      symbols: "/nonexistent",
      compilerRoot: "/nonexistent",
      stateFile: "/nonexistent",
    });
    assert.equal(result.status, "disabled");
  } finally {
    if (saved !== undefined) process.env.AIRI_SYMBOLS_CACHE_COLLECTION = saved;
  }
});
process.env.AIRI_SYMBOLS_CACHE_COLLECTION = "1";

const sha = (text) => createHash("sha256").update(text).digest("hex");
const exists = (file) =>
  access(file).then(
    () => true,
    () => false,
  );
const at = (minutes) => new Date(Date.UTC(2026, 11, 1) + minutes * 60000);

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "symbols-gc-")),
    symbols = path.join(root, "symbols"),
    compilerRoot = path.join(root, "compiler");
  const put = async (relative, value, time) => {
    const file = path.join(symbols, relative);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, typeof value === "string" ? value : JSON.stringify(value));
    await utimes(file, time, time);
    return file;
  };
  const blob = async (text, time) => {
    const hash = sha(text);
    await put(`blobs/${hash.slice(0, 2)}/${hash}`, text, time);
    return hash;
  };
  const implementation = sha("implementation");
  const context = (request, objects, heads, time) =>
    put(
      `semantic-contexts/${request}.json`,
      {
        abi: "semantic-context/2",
        request,
        epoch: sha(request + ":" + implementation),
        implementation,
        objects,
        heads: heads.map((file) => ({ file, witness: sha(file) })),
      },
      time,
    );
  const request = async (project, name, { objects = [], heads = [], snapshot, time }) => {
    const id = sha(name);
    await context(id, objects, heads, time);
    await put(`receipts/${id}.json`, { project, request: id, snapshot }, time);
    return id;
  };
  const workspace = async (digest, time) => {
    await put(`workspaces/${digest}/src/main.cpp`, "int main() {}", time);
    await put(
      `clangd-build/${digest.slice(0, 16)}/airi-clangd-configuration.json`,
      { workspace: path.join(symbols, "workspaces", digest) },
      time,
    );
  };
  const state = async (name, gates) => {
    const file = path.join(compilerRoot, name, "state.json");
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(
      file,
      JSON.stringify({
        collections: {
          [name]: { gates: { semantics: gates.map(([project, request]) => ({ project, request })) } },
        },
      }),
    );
    return file;
  };

  const child = await blob("shared child", at(0));
  const shared = await blob(JSON.stringify({ parts: [child] }), at(0));
  const exclusive = await blob("only the old request", at(0));
  const ownedTarget = await blob("named by the old head", at(0));
  const oldHead = `lsp-query-checkpoints/${sha("old head")}.json`;
  await put(oldHead, { payload: ownedTarget }, at(0));
  // The new request reads this head without rewriting it.
  const reusedHead = `lsp-query-checkpoints/${sha("reused head")}.json`;
  await put(reusedHead, { payload: shared }, at(0));
  const oldWorkspace = sha("old snapshot"),
    newWorkspace = sha("new snapshot");
  await workspace(oldWorkspace, at(0));
  await workspace(newWorkspace, at(10));
  // Frozen trees can drop owner write permission.
  await chmod(path.join(symbols, "workspaces", oldWorkspace, "src"), 0o500);
  const old = await request("demo", "old", {
    objects: [shared, exclusive, ownedTarget, oldWorkspace],
    heads: [oldHead, reusedHead],
    snapshot: oldWorkspace,
    time: at(0),
  });
  const current = await request("demo", "current", {
    objects: [shared, newWorkspace],
    snapshot: newWorkspace,
    time: at(10),
  });
  // Nobody claims it: ownership is never guessed, so it stays.
  const unowned = await blob("written outside any semantic lease", at(0));
  const otherExclusive = await blob("another project", at(0));
  const otherOld = await request("other", "other old", { objects: [otherExclusive], time: at(0) });
  await request("other", "other current", { time: at(10) });
  const stateFile = await state("demo-output", [["demo", current]]);
  return {
    root,
    symbols,
    compilerRoot,
    stateFile,
    put,
    blob,
    request,
    state,
    ids: { old, current, otherOld },
    hashes: { child, shared, exclusive, ownedTarget, unowned, otherExclusive },
    heads: { oldHead, reusedHead },
    workspaces: { oldWorkspace, newWorkspace },
    blobFile: (hash) => path.join(symbols, "blobs", hash.slice(0, 2), hash),
  };
}
const cleanup = async (f) => {
  await chmod(path.join(f.symbols, "workspaces", f.workspaces.oldWorkspace, "src"), 0o700).catch(() => {});
  await rm(f.root, { recursive: true, force: true });
};
const collect = (f, options = {}) =>
  collectOutputSymbols({
    symbols: f.symbols,
    compilerRoot: f.compilerRoot,
    stateFile: f.stateFile,
    ...options,
  });

test("a committed build retires its superseded request at once and keeps shared work", async () => {
  const f = await fixture();
  try {
    const dry = await collect(f, { apply: false });
    assert.equal(dry.status, "dry-run");
    assert.deepEqual(dry.retiredRequests, [f.ids.old]);
    assert.ok(await exists(f.blobFile(f.hashes.exclusive)));

    const result = await collect(f);
    assert.equal(result.status, "complete");
    assert.equal(result.removed.requests, 1);
    for (const gone of [f.hashes.exclusive, f.hashes.ownedTarget])
      assert.ok(!(await exists(f.blobFile(gone))));
    for (const kept of [f.hashes.shared, f.hashes.child, f.hashes.unowned])
      assert.ok(await exists(f.blobFile(kept)));
    assert.ok(!(await exists(path.join(f.symbols, f.heads.oldHead))));
    assert.ok(await exists(path.join(f.symbols, f.heads.reusedHead)));
    assert.ok(!(await exists(path.join(f.symbols, "workspaces", f.workspaces.oldWorkspace))));
    assert.ok(!(await exists(path.join(f.symbols, "clangd-build", f.workspaces.oldWorkspace.slice(0, 16)))));
    assert.ok(await exists(path.join(f.symbols, "workspaces", f.workspaces.newWorkspace)));
    for (const directory of ["receipts", "semantic-contexts"]) {
      assert.ok(!(await exists(path.join(f.symbols, directory, f.ids.old + ".json"))));
      assert.ok(await exists(path.join(f.symbols, directory, f.ids.current + ".json")));
    }
    // Another project is outside this output's responsibility.
    assert.ok(await exists(path.join(f.symbols, "receipts", f.ids.otherOld + ".json")));
    assert.ok(await exists(f.blobFile(f.hashes.otherExclusive)));
    assert.ok(!(await exists(path.join(f.symbols, "disk-maintenance"))));

    const again = await collect(f);
    assert.equal(again.status, "complete");
    assert.deepEqual(again.retiredRequests, []);
    assert.equal(again.removed, undefined);
  } finally {
    await cleanup(f);
  }
});

test("requests another committed output names stay", async () => {
  const f = await fixture();
  try {
    await f.state("preview-output", [["demo", f.ids.old]]);
    const result = await collect(f);
    assert.deepEqual(result.retiredRequests, []);
    assert.ok(await exists(f.blobFile(f.hashes.exclusive)));
    assert.ok(await exists(path.join(f.symbols, "receipts", f.ids.old + ".json")));
  } finally {
    await cleanup(f);
  }
});

test("a request written after the selected one is not superseded", async () => {
  const f = await fixture();
  try {
    const candidate = await f.request("demo", "candidate", { objects: [f.hashes.exclusive], time: at(20) });
    const result = await collect(f);
    assert.deepEqual(result.retiredRequests, [f.ids.old]);
    assert.ok(await exists(path.join(f.symbols, "receipts", candidate + ".json")));
    // The candidate still claims what the retired request also owned.
    assert.ok(await exists(f.blobFile(f.hashes.exclusive)));
  } finally {
    await cleanup(f);
  }
});

test("an unindexed selected request proves nothing", async () => {
  const f = await fixture();
  try {
    const result = await collectSymbolsCache(f.symbols, {
      current: [["demo", [sha("not indexed yet")]]],
      live: [],
      apply: true,
    });
    assert.deepEqual(result.retiredRequests, []);
    assert.ok(await exists(path.join(f.symbols, "receipts", f.ids.old + ".json")));
  } finally {
    await cleanup(f);
  }
});

test("a live reader leaves the pass to the next build", async () => {
  const f = await fixture();
  const release = await acquireReader(f.symbols, { purpose: "test" });
  try {
    const result = await collect(f);
    assert.equal(result.status, "busy");
    assert.ok(await exists(f.blobFile(f.hashes.exclusive)));
    assert.ok(await exists(path.join(f.symbols, "receipts", f.ids.old + ".json")));
  } finally {
    await release();
    await cleanup(f);
  }
});

test("temporaries of exited writers and superseded plan reports go", async () => {
  const f = await fixture();
  try {
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    const uuid = "0f0e0d0c-0b0a-4909-8807-060504030201";
    const deadTemporary = await f.put(`receipts/${sha("x")}.json.${dead}.${uuid}.tmp`, "{}", at(30));
    const deadStream = await f.put(`stream-${dead}-${uuid}.tmp`, "", at(30));
    const liveTemporary = await f.put(`receipts/${sha("y")}.json.${process.ppid}.${uuid}.tmp`, "{}", at(30));
    const plan = (name, time, extra = {}) =>
      f.put(
        `index-change-plans/${sha(name)}.json`,
        { identity: sha(name), project: "demo", request: f.ids.current, ...extra },
        time,
      );
    const stale = await plan("first run", at(1));
    const prepared = await plan("prepared run", at(2));
    const completed = await plan("completed run", at(3), { prepared: sha("prepared run") });
    const result = await collect(f);
    assert.equal(result.temporaries.files, 2);
    assert.ok(!(await exists(deadTemporary)));
    assert.ok(!(await exists(deadStream)));
    assert.ok(await exists(liveTemporary));
    assert.equal(result.removed.plans, 1);
    assert.ok(!(await exists(stale)));
    assert.ok(await exists(prepared));
    assert.ok(await exists(completed));
  } finally {
    await cleanup(f);
  }
});
