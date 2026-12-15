/** Exact generated-tree retirement. An approved allowlist is not sufficient:
 * tracked files, references, live processes, locks and tree stamps still veto. */
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { syncHistoryPath } from "../proofs/durable-history.mjs";
import { readdir, readFile, lstat, realpath, readlink, rm, rename, statfs, unlink } from "node:fs/promises";
import { sha, beneath, save, alive } from "./disk-lifecycle.mjs";
import { acquireBuildLock, commandOutputLockName } from "../../../platform/build-lock.mjs";
import { setTimeout as delay } from "node:timers/promises";
import { run } from "../../space/space-util.mjs";
export async function exitingProcessCannotHoldPaths(pid, { read = readFile, wait = delay } = {}) {
  // Linux tears down fd access before an exiting task necessarily publishes Z.
  // Bounded rechecks must prove death/disappearance, not waive a live EACCES.
  for (let attempt = 0; attempt < 3; attempt++) {
    const state = await read("/proc/" + pid + "/stat", "utf8").catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (state === null || /^[ZX] /u.test(state.slice(state.lastIndexOf(")") + 2))) return true;
    if (attempt < 2) await wait(10);
  }
  return false;
}
const stamp = (s) => [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs, s.mode].join(":");
async function artifactRecords(directory) {
  const records = [];
  for (const name of await readdir(directory).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  })) {
    // save() publishes by rename. Its private, incomplete temporary file is
    // not a registration. Unknown files and corrupt published records still fail.
    if (
      /^[a-f0-9]{64}\.json\.\d+\.[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.tmp$/u.test(
        name,
      )
    )
      continue;
    const text = await readFile(path.join(directory, name), "utf8").catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (text === null) continue;
    const record = JSON.parse(text);
    if (record.abi !== "disk-artifact/1" || name !== sha(record.path) + ".json")
      throw Error("invalid artifact registry");
    records.push(record);
  }
  return records;
}
export async function treeWitness(directory) {
  const hash = createHash("sha256");
  let started = false;
  let allocated = 0,
    logical = 0,
    files = 0;
  const inodes = new Set();
  async function visit(file) {
    const s = await lstat(file, { bigint: true });
    if (s.isSymbolicLink()) throw Error("symlink in retirement target: " + file);
    if (started) hash.update("\n");
    started = true;
    hash.update(path.relative(directory, file) + "\0" + stamp(s));
    if (s.isDirectory()) for (const name of (await readdir(file)).sort()) await visit(path.join(file, name));
    else if (s.isFile()) {
      files++;
      logical += Number(s.size);
      const inode = s.dev + ":" + s.ino;
      if (s.nlink === 1n || !inodes.has(inode)) {
        allocated += Number(s.blocks) * 512;
        if (s.nlink > 1n) inodes.add(inode);
      }
    } else throw Error("special file in retirement target");
  }
  await visit(directory);
  return { witness: hash.digest("hex"), allocatedBytes: allocated, logicalBytes: logical, files };
}

function commandNamesPath(command, name) {
  for (let at = command.indexOf(name); at >= 0; at = command.indexOf(name, at + name.length))
    if (
      (!at || /[\s='"/]/u.test(command[at - 1])) &&
      (!command[at + name.length] || /[\s/'"]/u.test(command[at + name.length]))
    )
      return true;
  return false;
}

async function macPathReferences(root, targets) {
  const uid = process.getuid();
  const environment = { ...process.env, LC_ALL: "en_US.UTF-8" };
  const inspect = async (command, args) => {
    const result = await run(command, args, { env: environment, timeout: 10000 });
    if (result.code !== 0 || result.stderr.trim()) {
      const detail =
        result.stderr.trim() ||
        result.error?.message ||
        (result.timedOut ? "timed out" : `exit ${result.code}`);
      throw Error(`cannot inspect owned processes with ${command}: ${detail}`, { cause: result.error });
    }
    return result.stdout;
  };
  const [fileOutput, commands] = await Promise.all([
    inspect("/usr/sbin/lsof", ["-nP", "-u", String(uid), "-F0pfn"]),
    inspect("/bin/ps", ["-axww", "-o", "uid=", "-o", "pid=", "-o", "state=", "-o", "command="]),
  ]);
  const rootPath = root.normalize("NFC");
  const references = targets.map((path) => ({ path, name: path.normalize("NFC"), owners: new Set() }));
  const cwd = new Map();
  const escapes = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", v: "\v", "\\": "\\" };
  let pid = 0,
    descriptor;
  for (const field of fileOutput.split("\0")) {
    const data = field.replace(/^\n/u, ""),
      value = data.slice(1);
    if (data.startsWith("p")) pid = Number(value);
    else if (data.startsWith("f")) descriptor = value;
    else if (data.startsWith("n/") && pid && pid !== process.pid) {
      const file = value.replace(/\\([\\nrtbfv])/gu, (_, escape) => escapes[escape]).normalize("NFC");
      if (descriptor === "cwd") cwd.set(pid, file);
      for (const { name, owners } of references)
        if (beneath(name, file) || beneath(name, file.replace(/ \(deleted\)$/u, ""))) owners.add(pid);
    }
  }
  for (const line of commands.split("\n")) {
    const row = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/u.exec(line);
    if (!row || Number(row[1]) !== uid || Number(row[2]) === process.pid || /^[ZX]/u.test(row[3])) continue;
    const owner = Number(row[2]),
      command = row[4]
        .replace(/\\(\d{3})/gu, (value, octal) =>
          /^[0-7]{3}$/u.test(octal) ? String.fromCharCode(Number.parseInt(octal, 8)) : value,
        )
        .normalize("NFC"),
      directory = cwd.get(owner),
      workspaceRelated = directory && (command.includes(rootPath) || beneath(rootPath, directory));
    // ps flattens argv. Treat possible path arguments conservatively, including
    // a receipt path whose private browser site is derived by the producer.
    for (const { name, owners } of references) {
      const paths = [name];
      if (command.includes("verify-semantic-browser.mjs") && name.endsWith("-site"))
        paths.push(name.slice(0, -5) + ".json");
      if (
        paths.some((file) => {
          const relative = workspaceRelated ? path.relative(directory, file) : "";
          return commandNamesPath(command, file) || (relative && commandNamesPath(command, relative));
        })
      )
        owners.add(owner);
    }
  }
  return references.flatMap(({ path, owners }) =>
    [...owners].map((pid) => ({ pid, path, reason: "live-process-reference" })),
  );
}

export async function livePathReferences(root, targets) {
  if (!targets.length) return [];
  if (process.platform === "darwin") return macPathReferences(root, targets);
  const result = [];
  processes: for (const pid of await readdir("/proc")) {
    if (!/^\d+$/u.test(pid) || Number(pid) === process.pid) continue;
    let owner;
    try {
      owner = await lstat("/proc/" + pid);
    } catch (e) {
      if (e.code === "ENOENT") continue;
      throw e;
    }
    if (owner.uid !== process.getuid()) continue;
    // Managed producers/readers are protected by their registry, locks and
    // leases. Legacy fallback only inspects commands which actually name this
    // workspace/target; unrelated desktop processes cannot own these inputs
    // through the managed protocol and may be intentionally non-dumpable.
    const command = await readFile("/proc/" + pid + "/cmdline", "utf8").catch((error) => {
      if (["ENOENT", "ESRCH", "EACCES"].includes(error.code)) return "";
      throw error;
    });
    if (![root, ...targets].some((file) => command.includes(file))) continue;
    // Privilege-separated SSH transport parents are non-dumpable. Their
    // command children are inspected separately; the parent does not open sites.
    if (
      (
        await readFile("/proc/" + pid + "/comm", "utf8").catch((e) => {
          if (e.code === "ENOENT") return "";
          throw e;
        })
      ).trim() === "sshd"
    )
      continue;
    for (let inspection = 0; inspection < 4; inspection++) {
      try {
        const cwd = await readlink("/proc/" + pid + "/cwd"),
          args = (await readFile("/proc/" + pid + "/cmdline", "utf8")).split("\0");
        const argumentPaths = args.flatMap((a) => {
          if (!a || a.length >= 4096) return [];
          if (!a.startsWith("-")) return [path.resolve(cwd, a)];
          const match = a.match(/^--[a-z-]+=(.+)$/u);
          return match ? [path.resolve(cwd, match[1])] : [];
        });
        const paths = [
          cwd,
          ...argumentPaths,
          // This producer derives its private site from its output receipt.
          ...(args.some(
            (a) => a.endsWith("/verify-semantic-browser.mjs") || a === "verify-semantic-browser.mjs",
          )
            ? argumentPaths.filter((a) => a.endsWith(".json")).map((a) => a.replace(/\.json$/u, "-site"))
            : []),
        ];
        for (const fd of await readdir("/proc/" + pid + "/fd")) {
          try {
            paths.push((await readlink("/proc/" + pid + "/fd/" + fd)).replace(/ \(deleted\)$/u, ""));
          } catch (e) {
            if (!["ENOENT", "EACCES"].includes(e.code)) throw e;
          }
        }
        for (const target of targets)
          if (paths.some((p) => beneath(target, p)))
            result.push({ pid: Number(pid), path: target, reason: "live-process-reference" });
        break;
      } catch (e) {
        if (["ENOENT", "ESRCH"].includes(e.code)) continue processes;
        // Exiting children can retain /proc entries while their fd/cwd access
        // already returns EACCES. A proven zombie/dead task cannot hold a reader
        // or writer; other inspection failures remain fail-closed.
        if (e.code === "EACCES") {
          if (await exitingProcessCannotHoldPaths(pid)) continue processes;
        }
        // sshd can drop privileges between the first comm read and cwd read;
        // systemd's (sd-pam) helper is never dumpable and holds no user files.
        if (
          e.code === "EACCES" &&
          (
            await readFile("/proc/" + pid + "/comm", "utf8").catch((err) => {
              if (err.code === "ENOENT") return "exited";
              throw err;
            })
          )
            .trim()
            .match(/^(sshd|exited|\(sd-pam\))$/u)
        )
          continue processes;
        // exec/exit can transiently hide proc links before the task is dumpable
        // again. Retry the actual inspection, not just its death predicate.
        if (e.code === "EACCES" && inspection < 3) {
          await delay(25 * 2 ** inspection);
          continue;
        }
        throw Error("cannot inspect owned process " + pid + ": " + e.message, { cause: e });
      }
    }
  }
  return result;
}
export async function planArtifactRetirement(root, targets, { protectedPaths = [] } = {}) {
  root = await realpath(root);
  protectedPaths = [...protectedPaths];
  const tracked = spawnSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" });
  if (tracked.status !== 0) throw Error("cannot authenticate tracked-file protection");
  const trackedPaths = tracked.stdout
    .split("\0")
    .filter(Boolean)
    .map((p) => path.resolve(root, p));
  targets = targets.map((p) => path.resolve(root, p));
  if (
    targets.some(
      (p) =>
        !["reports/", "dist/test/", ".cache/"].some((prefix) => path.relative(root, p).startsWith(prefix)),
    )
  )
    throw Error("unsafe retirement target");
  if (
    new Set(targets).size !== targets.length ||
    targets.some((p, i) => targets.some((other, j) => i !== j && beneath(other, p)))
  )
    throw Error("overlapping retirement targets");
  const live = await livePathReferences(root, targets),
    retained = [],
    candidates = [];
  const registry = path.join(root, ".cache/disk-artifacts");
  for (const r of await artifactRecords(registry)) {
    if (r.current || (r.state === "running" && (await alive(r.owner))))
      protectedPaths.push(r.path, ...r.dependencies);
  }
  for (const file of targets) {
    const relative = path.relative(root, file);
    if (!["reports/", "dist/test/", ".cache/"].some((prefix) => relative.startsWith(prefix)) || file === root)
      throw Error("unsafe retirement target: " + file);
    const blocked =
      trackedPaths.some((p) => beneath(file, p)) ||
      protectedPaths.some(
        (p) => beneath(file, path.resolve(root, p)) || beneath(path.resolve(root, p), file),
      ) ||
      live.some((r) => r.path === file);
    if (blocked) {
      retained.push({ path: file, reason: "tracked-current-or-active" });
      continue;
    }
    const s = await lstat(file).catch((e) => {
      if (e.code === "ENOENT") return null;
      throw e;
    });
    if (!s) {
      retained.push({ path: file, reason: "absent" });
      continue;
    }
    const canonical = await realpath(file).catch((e) => {
      if (e.code === "ENOENT") return null;
      throw e;
    });
    if (canonical === null) {
      retained.push({ path: file, reason: "changed-during-inspection" });
      continue;
    }
    if (!s.isDirectory() || canonical !== file) throw Error("retirement requires a canonical real directory");
    // Legacy adoption is deliberately limited to generated browser sites.
    const marker = await lstat(path.join(file, "index.html")).catch((e) => {
      if (e.code === "ENOENT") return null;
      throw e;
    });
    const reader = await lstat(path.join(file, "standalone-reader.html")).catch((e) => {
      if (e.code === "ENOENT") return null;
      throw e;
    });
    const manual = await lstat(path.join(file, "manual/index.html")).catch((e) => {
      if (e.code === "ENOENT") return null;
      throw e;
    });
    let gallery = false;
    try {
      const manifest = JSON.parse(await readFile(path.join(file, "manifest.json"), "utf8"));
      gallery =
        [1, 2].includes(manifest.version) &&
        Array.isArray(manifest.entries) &&
        manifest.entries.every(
          (e) => typeof e.id === "string" && e.id.startsWith("dsl-") && typeof e.source === "string",
        ) &&
        manifest.srcRoot === path.join(root, "docs") &&
        typeof manifest.output === "string" &&
        path.basename(manifest.output) === "gallery.md";
    } catch (e) {
      if (e.code !== "ENOENT" && !(e instanceof SyntaxError)) throw e;
    }
    const registered = await readFile(path.join(registry, sha(file) + ".json"), "utf8").catch((e) => {
      if (e.code === "ENOENT") return null;
      throw e;
    });
    if (!marker?.isFile() && !manual?.isFile() && !reader?.isFile() && !gallery && !registered) {
      retained.push({ path: file, reason: "unproved-generation-ownership" });
      continue;
    }
    try {
      candidates.push({ path: file, ...(await treeWitness(file)) });
    } catch (error) {
      // A disappearing tree is not an authenticated empty tree. Never delete
      // it from this plan; an independent later pass must inspect it anew.
      if (error.code !== "ENOENT") throw error;
      retained.push({ path: file, reason: "changed-during-inspection" });
    }
  }
  return {
    abi: "artifact-retirement-plan/1",
    root,
    protectedPaths: protectedPaths.map((p) => path.resolve(root, p)),
    candidates,
    retained,
  };
}
export async function applyArtifactRetirement(
  plan,
  receipt,
  { beforeDelete, persist = save, durable = false, preservePreparation = false } = {},
) {
  if (plan.abi !== "artifact-retirement-plan/1") throw Error("invalid retirement plan");
  const releases = [];
  try {
    for (const item of plan.candidates) {
      const registration = await readFile(
        path.join(plan.root, ".cache/disk-artifacts", sha(item.path) + ".json"),
        "utf8",
      )
        .then(JSON.parse)
        .catch((error) => {
          if (error.code === "ENOENT") return null;
          throw error;
        });
      const producer = registration?.producerLock;
      if (producer && (!producer.startsWith(plan.root + path.sep) || !producer.endsWith(".lock")))
        throw Error("invalid producer lock");
      const cache = path.join(plan.root, ".cache/site");
      const locks = [
        path.join(cache, commandOutputLockName(item.path)),
        path.join(cache, "compiler", sha(item.path).slice(0, 16), "build.lock"),
        ...(producer ? [producer] : []),
      ];
      for (const lock of [...new Set(locks)].sort()) {
        try {
          releases.push(await acquireBuildLock(lock));
        } catch (error) {
          throw Object.assign(Error("output lock unavailable; retain target", { cause: error }), {
            code: "RETIREMENT_DEFERRED",
          });
        }
      }
    }
    const fresh = await planArtifactRetirement(
      plan.root,
      plan.candidates.map((r) => r.path),
      { protectedPaths: plan.protectedPaths },
    );
    if (fresh.retained.length || fresh.candidates.some((r, i) => r.witness !== plan.candidates[i].witness))
      throw Object.assign(Error("retirement target/reference changed; regenerate plan"), {
        code: "RETIREMENT_DEFERRED",
      });
    // Archive under the producer's own locks, then authenticate the source
    // again. A completed cold copy is required before releasing hot bytes.
    if (beforeDelete) {
      await beforeDelete(fresh);
      for (const item of fresh.candidates)
        if ((await treeWitness(item.path)).witness !== item.witness)
          throw Object.assign(Error("artifact changed while archiving"), { code: "RETIREMENT_DEFERRED" });
    }
    const before = await statfs(plan.root),
      removed = [];
    await persist(receipt, { ...plan, durable, status: "validated", removed });
    for (const item of fresh.candidates) {
      // Final admission includes a fresh live-reference check. No unexplained
      // lock is waived; callers must keep builds from acquiring retired slots.
      const nonce = randomUUID(),
        retired = item.path + ".disk-retired-" + nonce;
      if (
        await lstat(retired).catch((e) => {
          if (e.code === "ENOENT") return null;
          throw e;
        })
      )
        throw Error("retirement path occupied");
      // Retire registration while we still hold the producer's output lock.
      // Updating it after release could overwrite a newly admitted producer.
      const registryFile = path.join(plan.root, ".cache/disk-artifacts", sha(item.path) + ".json");
      const registered = await readFile(registryFile).catch((e) => {
        if (e.code === "ENOENT") return null;
        throw e;
      });
      if (registered) {
        const record = JSON.parse(registered);
        if (record.retention === "history" && !beforeDelete)
          throw Error("history artifacts require a verified cold archive before hot retirement");
        if (
          record.abi !== "disk-artifact/1" ||
          record.path !== item.path ||
          record.current ||
          (record.state === "running" && (await alive(record.owner)))
        )
          throw Error("artifact registration changed");
      }
      const rootInfo = await lstat(item.path, { bigint: true });
      const pending = {
        path: item.path,
        retired,
        nonce,
        dev: String(rootInfo.dev),
        ino: String(rootInfo.ino),
        birthtimeNs: String(rootInfo.birthtimeNs),
        artifactRun: registered ? JSON.parse(registered).run : undefined,
        producerLock: registered ? JSON.parse(registered).producerLock : undefined,
      };
      await persist(receipt, { ...plan, durable, status: "deleting", removed, pending });
      await rename(item.path, retired);
      if (durable) await syncHistoryPath(path.dirname(item.path));
      await rm(retired, { recursive: true });
      if (!preservePreparation) {
        const { retireOutputPreparation } = await import("../../output/completed-stage-retention.mjs");
        await retireOutputPreparation({ root: plan.root, output: item.path });
      }
      if (durable) await syncHistoryPath(path.dirname(item.path));
      if (registered) {
        const record = JSON.parse(registered);
        if (record.automaticHistory === 1)
          await save(registryFile, {
            ...record,
            current: false,
            state: "retired",
            retiredAt: new Date().toISOString(),
          });
        else await unlink(registryFile);
      }
      removed.push(item);
      await persist(receipt, { ...plan, durable, status: "deleting", removed });
    }
    const after = await statfs(plan.root),
      result = {
        ...plan,
        durable,
        status: "complete",
        removed,
        observedAvailableDeltaBytes: (after.bavail - before.bavail) * after.bsize,
        recoverable: false,
      };
    await persist(receipt, result);
    return result;
  } finally {
    for (const release of releases.reverse()) await release();
  }
}
/** Resume only a durable deletion intent bound to a specific quarantined inode.
 * A reused original output pathname is never a recovery deletion target. */
export async function recoverArtifactRetirement(record, receipt, { persist = save } = {}) {
  const journal = await readFile(receipt, "utf8")
    .then(JSON.parse)
    .catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
  if (!journal) return false;
  if (!journal.durable) return false;
  const root = await realpath(record.origin),
    relative = path.relative(root, record.source);
  if (
    journal.abi !== "artifact-retirement-plan/1" ||
    journal.root !== root ||
    ![".cache/", "reports/", "dist/test/"].some((prefix) => relative.startsWith(prefix)) ||
    !journal.candidates?.some((item) => item.path === record.source && item.witness === record.sourceWitness)
  )
    throw Error("retirement recovery scope differs from cold history");
  if (journal.removed?.some((item) => item.path === record.source && item.witness === record.sourceWitness))
    return true;
  const pending = journal.pending;
  if (!pending) return false;
  if (
    pending.path !== record.source ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(pending.nonce ?? "") ||
    pending.retired !== record.source + ".disk-retired-" + pending.nonce
  )
    throw Error("invalid retirement recovery path");
  const inode = (info) =>
    info &&
    String(info.dev) === pending.dev &&
    String(info.ino) === pending.ino &&
    (!pending.birthtimeNs || pending.birthtimeNs === "0" || String(info.birthtimeNs) === pending.birthtimeNs);
  const inspect = (file) =>
    lstat(file, { bigint: true }).catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
  const info = await inspect(pending.retired);
  if (!info) return !inode(await inspect(record.source));
  if (!inode(info) || !info.isDirectory() || (await realpath(pending.retired)) !== pending.retired)
    throw Error("retirement recovery inode changed; retain bytes");
  const locks = [],
    cache = path.join(root, ".cache/site");
  try {
    const paths = [
      path.join(cache, commandOutputLockName(record.source)),
      path.join(cache, "compiler", sha(record.source).slice(0, 16), "build.lock"),
      pending.producerLock,
    ].filter(Boolean);
    for (const file of [...new Set(paths)].sort()) {
      if (!file.startsWith(root + path.sep) || !file.endsWith(".lock"))
        throw Error("invalid recovery producer lock");
      try {
        locks.push(await acquireBuildLock(file));
      } catch (error) {
        throw Object.assign(Error("active recovery output lock", { cause: error }), {
          code: "RETIREMENT_DEFERRED",
        });
      }
    }
    if (!inode(await inspect(pending.retired))) throw Error("retirement recovery target changed");
    if ((await livePathReferences(root, [pending.retired])).length)
      throw Object.assign(Error("active readers of retired output"), { code: "RETIREMENT_DEFERRED" });
    await rm(pending.retired, { recursive: true });
    await syncHistoryPath(path.dirname(record.source));
    const registry = path.join(root, ".cache/disk-artifacts", sha(record.source) + ".json");
    const current = await readFile(registry, "utf8")
      .then(JSON.parse)
      .catch((error) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
    if (current && current.run === pending.artifactRun) {
      if (current.automaticHistory === 1)
        await save(registry, {
          ...current,
          current: false,
          state: "retired",
          retiredAt: new Date().toISOString(),
        });
      else await unlink(registry);
    }
    const item = journal.candidates.find((item) => item.path === record.source);
    await persist(receipt, {
      ...journal,
      pending: undefined,
      status: "complete",
      removed: [...(journal.removed ?? []), item],
      recoveredAt: new Date().toISOString(),
    });
    return true;
  } finally {
    for (const release of locks.reverse()) await release();
  }
}
/** Pressure-path collection is limited to records written by our producers. */
export async function retireRegisteredArtifacts(root) {
  root = await realpath(root);
  let release;
  try {
    release = await acquireBuildLock(path.join(root, ".cache/site/artifact-retirement.lock"));
  } catch (error) {
    // Maintenance is optional for a new producer, unlike its disk admission.
    // Only positively identified live contention may defer this pass.
    if (error.code === "BUILD_LOCK_HELD") return { removed: [], deferred: "retirement-already-running" };
    throw error;
  }
  try {
    return await retireRegisteredArtifactsExclusive(root);
  } catch (error) {
    // These codes occur only before the deletion loop. Unknown owners, unsafe
    // paths, permissions, and deletion failures remain errors, never success.
    if (["BUILD_LOCK_HELD", "RETIREMENT_DEFERRED"].includes(error.code))
      return { removed: [], deferred: "target-changed-or-locked" };
    throw error;
  } finally {
    await release();
  }
}
async function retireRegisteredArtifactsExclusive(root) {
  const directory = path.join(root, ".cache/disk-artifacts"),
    targets = [];
  for (const r of await artifactRecords(directory)) {
    if (
      !r.current &&
      r.retention !== "history" &&
      r.state !== "retired" &&
      (r.state === "finished" || !(await alive(r.owner))) &&
      (await lstat(r.path).catch((e) => {
        if (e.code === "ENOENT") return null;
        throw e;
      }))
    )
      targets.push(r.path);
  }
  if (!targets.length) return { removed: [] };
  const plan = await planArtifactRetirement(root, targets, {
    protectedPaths: [path.join(root, ".cache/site/diagnostics/artifact-retirement")],
  });
  if (!plan.candidates.length) return { removed: [], retained: plan.retained };
  const result = await applyArtifactRetirement(
    plan,
    path.join(
      root,
      ".cache/site/diagnostics/artifact-retirement/pressure-retirement-" +
        Date.now() +
        "-" +
        process.pid +
        ".json",
    ),
  );
  return result;
}
