/** Resident origin discovery backed by a loss-aware native inode/directory queue.
 * This observes mutable authors only. Snapshot bytes and their hashes still
 * belong to ordinary acquisition; no observer can nominate a frozen body. */
import path from "node:path";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { nativeDirectoryObserver as native } from "../../execution/native/native-stat.mjs";
import { fileStamp, stableTimestamp } from "../../storage/dependencies/file-stamp.mjs";
import { digest } from "../../storage/cache/native-digest.mjs";
import { excludedCommandInput, ignoredInputName } from "./command-input-scope.mjs";

const states = new Map(),
  sessions = new WeakMap(),
  captures = new WeakMap(),
  observations = new WeakMap();
const inside = (root, file) => file === root || file.startsWith(root + path.sep);
const relevant = (state, name) =>
  name !== "." &&
  !excludedCommandInput(name, state.excludedPaths) &&
  !name.split("/").some(ignoredInputName) &&
  state.selected.some((base) => name === base || name.startsWith(base + "/") || base.startsWith(name + "/"));
function discard(state, reason = "native observation invalidated") {
  state.invalid = true;
  state.failure ??= reason;
  try {
    state.native.observeClose(state.handle);
  } catch {
    /* An unavailable observer is a scan miss. */
  }
  if (states.get(state.root) === state) states.delete(state.root);
}
function drain(state) {
  if (state.invalid) return false;
  try {
    const result = state.native.observeDrain(state.handle);
    if (result.invalid) {
      discard(state);
      return false;
    }
    for (const file of result.changed) {
      if (!inside(state.root, file)) {
        discard(state);
        return false;
      }
      const name = path.relative(state.root, file).split(path.sep).join("/") || ".";
      if (relevant(state, name)) state.dirty.add(name);
    }
    return true;
  } catch (error) {
    discard(state, error.message);
    return false;
  }
}
function batches(rows, previous = [], work, kind) {
  const result = [];
  for (let i = 0; i < rows.length; i += 1024) {
    const known = previous[result.length],
      count = Math.min(1024, rows.length - i);
    if (known?.items.length === count && known.items.every((row, index) => row === rows[i + index])) {
      result.push(known);
      work[kind]++;
      continue;
    }
    const items = rows.slice(i, i + count);
    result.push({
      items,
      bytes: Buffer.from(
        items
          .map((row) => row.source + "\0" + row.stamp + (row.mode === undefined ? "" : ":" + row.mode) + "\0")
          .join(""),
      ),
    });
  }
  return result;
}
// Kernel events nominate changed paths, but are not a complete stat witness:
// mmap writes, remote writes and mount replacement need not produce events.
// Keep the prior full metadata semantics in bounded native batches, avoiding
// JS lstat objects and namespace traversal for the unchanged majority.
function verifyMetadata(state) {
  if (!drain(state)) return false;
  const baseline = state.baseline;
  if (!baseline) return true;
  try {
    for (const [groups, method] of [
      [baseline.fileBatches, "matchingFiles"],
      [baseline.directoryBatches, "matchingDirectories"],
    ])
      for (const { items, bytes } of groups) {
        const flags = state.native[method](bytes, items.length);
        if (flags?.length !== items.length) throw Error("incomplete native metadata result");
        for (let i = 0; i < items.length; i++) if (flags[i] !== 1) state.dirty.add(items[i].name);
      }
    // Ancestors outside the selected namespace establish pathname identity.
    // Unrelated sibling activity can change their timestamps without changing
    // any selected member; selected directories themselves are checked above.
    for (const [file, stamp] of state.directoryWitnesses) {
      const name = path.relative(state.root, file).split(path.sep).join("/");
      if (Object.hasOwn(baseline.directoryStamps, name)) continue;
      const info = lstatSync(file, { bigint: true, throwIfNoEntry: false });
      if (!info?.isDirectory() || !stamp.startsWith(`${info.dev}:${info.ino}:`)) {
        discard(state);
        return false;
      }
    }
    for (const name of baseline.missing)
      if (lstatSync(path.join(state.root, name), { bigint: true, throwIfNoEntry: false }))
        state.dirty.add(name);
    for (const row of baseline.links) {
      try {
        if (realpathSync(row.file) !== row.target) state.dirty.add(row.name);
      } catch {
        state.dirty.add(row.name);
      }
    }
    // Preserve the existing timestamp race-window rule: fresh stat equality
    // alone cannot authorize reuse of bytes until a byte check is stable.
    for (const [name, row] of baseline.recent) {
      const info = lstatSync(row.file, { bigint: true, throwIfNoEntry: false });
      if (!info?.isFile() || fileStamp(info) !== row.stamp || digest(readFileSync(row.file)) !== row.hash) {
        state.dirty.add(name);
        continue;
      }
      const after = lstatSync(row.file, { bigint: true, throwIfNoEntry: false });
      if (!after || fileStamp(after) !== row.stamp) state.dirty.add(name);
      else if (stableTimestamp(after)) baseline.recent.delete(name);
    }
    return drain(state);
  } catch (error) {
    discard(state, error.message);
    return false;
  }
}
function attachDirectory(state, file, info) {
  if (state.invalid) return;
  try {
    if (state.directories.has(file)) return;
    state.native.observeAdd(state.handle, [file]);
    state.directories.add(file);
    // The path may have been replaced before watch attachment. The native
    // directory watch must still refer to the enumerated directory.
    const after = lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!after || fileStamp(after) !== fileStamp(info) || after.mode !== info.mode)
      discard(state, "input changed while attaching: " + file);
    else state.directoryWitnesses.set(file, fileStamp(info));
  } catch (error) {
    discard(state, error.message + ": " + file);
  }
}

function attachFiles({ state, pendingFiles }) {
  if (!pendingFiles.length || state.invalid) return;
  const paths = pendingFiles.map(({ file }) => file);
  try {
    state.native.observeFiles(state.handle, paths);
    // Observe attachment can race with a replacement. Compare every attached
    // inode to the enumeration witness before retaining the acquisition.
    const witnesses = Buffer.from(pendingFiles.map(({ file, stamp }) => file + "\0" + stamp + "\0").join(""));
    const flags = state.native.matchingFiles(witnesses, paths.length);
    if (flags?.length !== paths.length) {
      discard(state, "incomplete file attachment witness");
      return;
    }
    const changed = flags.findIndex((flag) => flag !== 1);
    if (changed !== -1) {
      discard(state, "input changed while attaching: " + paths[changed]);
      return;
    }
    for (const file of paths) state.files.add(file);
  } catch (error) {
    discard(state, error.message);
  } finally {
    pendingFiles.length = 0;
  }
}

export function beginOriginInventory({ root, selected, excludedPaths, verify }) {
  let state = states.get(root);
  if (!native) {
    if (state && !state.active) discard(state);
    return null;
  }
  if (state?.active) return null;
  const scope = JSON.stringify([selected, excludedPaths]);
  if (
    state &&
    (verify === "full" || state.native !== native || state.scope !== scope || !verifyMetadata(state))
  ) {
    discard(state);
    state = null;
  }
  if (!state) {
    try {
      const before = lstatSync(root, { bigint: true }),
        handle = native.observeDirectories([root]);
      state = {
        root,
        scope,
        selected: [...selected],
        excludedPaths,
        native,
        handle,
        dirty: new Set(),
        directories: new Set([root]),
        directoryWitnesses: new Map([[root, fileStamp(before)]]),
        files: new Set(),
        generation: 0,
        invalid: false,
        active: false,
      };
      const after = lstatSync(root, { bigint: true });
      if (fileStamp(before) !== fileStamp(after) || before.mode !== after.mode) {
        discard(state);
        return null;
      }
      states.set(root, state);
      // A missing selected leaf is covered by its nearest existing ancestors.
      // They are watched even when they are outside the selected subtree.
      for (const name of selected) {
        const parents = [];
        for (let parent = path.posix.dirname(name); parent !== "."; parent = path.posix.dirname(parent))
          parents.push(parent);
        for (const parent of parents.reverse()) {
          const file = path.join(root, parent),
            info = lstatSync(file, { bigint: true, throwIfNoEntry: false });
          if (info?.isDirectory()) attachDirectory(state, file, info);
        }
      }
      if (state.invalid) return null;
    } catch {
      if (state) discard(state);
      return null;
    }
  }
  const token = Object.freeze({}),
    oldDirty = state.dirty;
  state.dirty = new Set();
  state.active = true;
  sessions.set(token, { state, oldDirty, pendingFiles: [] });
  return token;
}

export function observedOriginInventory(token) {
  const session = sessions.get(token),
    state = session?.state,
    baseline = state?.baseline;
  if (!baseline || state.invalid) return null;
  return {
    entries: new Map(baseline.entries),
    directories: new Set(baseline.directories),
    directoryStamps: { ...baseline.directoryStamps },
    directoryEntries: { ...baseline.directoryEntries },
    verifiedFiles: baseline.entries.size - baseline.links.length,
    verifiedDirectories: baseline.directories.length,
    missing: [...baseline.missing],
    changed: [...session.oldDirty].sort((a, b) => a.length - b.length || a.localeCompare(b)),
  };
}
export function watchOriginInventoryPath(token, file, info) {
  const session = sessions.get(token),
    state = session?.state;
  if (!state || state.invalid) return;
  const parents = [];
  for (
    let parent = path.dirname(file);
    inside(state.root, parent) && !state.directories.has(parent);
    parent = path.dirname(parent)
  )
    parents.push(parent);
  for (const parent of parents.reverse()) {
    const actual = lstatSync(parent, { bigint: true, throwIfNoEntry: false });
    if (!actual?.isDirectory()) {
      discard(state);
      return;
    }
    attachDirectory(state, parent, actual);
  }
  if (info.isDirectory()) attachDirectory(state, file, info);
  else if (info.isFile()) {
    session.pendingFiles.push({ file, stamp: fileStamp(info) + ":" + (Number(info.mode) & 0o777) });
    if (session.pendingFiles.length >= 1024) attachFiles(session);
  }
}

export function flushOriginInventoryWatches(token) {
  const session = sessions.get(token);
  if (session) attachFiles(session);
}

export function finishOriginInventory(token, capture) {
  const session = sessions.get(token);
  if (!session) return;
  sessions.delete(token);
  const { state, oldDirty } = session;
  state.active = false;
  const reuse = { entriesReused: 0, fileBatchesReused: 0, directoryBatchesReused: 0 };
  const observation = () => ({
    retained: !state.invalid,
    files: state.files.size,
    directories: state.directories.size,
    ...reuse,
    ...(state.failure ? { failure: state.failure } : {}),
  });
  try {
    if (!drain(state)) return observation();
    if (!capture) {
      for (const name of oldDirty) state.dirty.add(name);
      return observation();
    }
    const m = capture.manifest,
      previous = state.baseline;
    // Only a completed acquisition with complete watcher coverage can advance
    // the baseline. Events during acquisition remain dirty in the next generation.
    if (m.origin !== state.root || m.selected.join("\0") !== state.selected.join("\0")) {
      discard(state);
      return observation();
    }
    // Author witnesses, unlike snapshot placement/reuse flags, usually stay
    // unchanged after an edit. Reuse their immutable paths and native batches;
    // every invocation still validates every file and directory in native code.
    const entries = new Map(),
      currentFiles = new Set(),
      fileRows = [],
      links = [],
      recent = new Map();
    for (const file of m.files) {
      const known = previous?.entries.get(file.name),
        same =
          known &&
          known.link === file.link &&
          (file.link !== undefined || (known.mode === file.mode && known.stamp === file.stamp)),
        source = known?.source ?? path.join(state.root, file.name),
        entry = same
          ? known
          : Object.freeze(
              file.link === undefined
                ? { name: file.name, source, mode: file.mode, stamp: file.stamp }
                : { name: file.name, source, link: file.link },
            );
      entries.set(file.name, entry);
      if (same) reuse.entriesReused++;
      if (file.link !== undefined) {
        links.push({
          name: file.name,
          file: source,
          target: path.resolve(state.root, path.dirname(file.name), file.link),
        });
        continue;
      }
      if (!state.files.has(source)) {
        discard(state, "capture file lacks native watch coverage: " + source);
        return observation();
      }
      currentFiles.add(source);
      fileRows.push(entry);
      if (!file.stable) recent.set(file.name, { file: source, stamp: file.stamp, hash: file.hash });
    }
    const directoryRecords = new Map(),
      directoryRows = [];
    for (const [name, stamp] of Object.entries(m.directoryStamps)) {
      const known = previous?.directoryRecords.get(name),
        entry =
          known?.stamp === stamp
            ? known
            : Object.freeze({ name, source: known?.source ?? path.join(state.root, name), stamp });
      if (!state.directories.has(entry.source)) {
        discard(state, "capture directory lacks native watch coverage: " + entry.source);
        return observation();
      }
      directoryRecords.set(name, entry);
      directoryRows.push(entry);
    }
    const retired = [...state.files].filter((file) => !currentFiles.has(file));
    // Inodes can survive an unlink through an external hardlink. Retire those
    // watches too; unreachable former inputs must not consume the resident budget
    // or keep invalidating the current namespace. Re-attachment events are kept.
    if (retired.length) state.native.observeFiles(state.handle, retired);
    state.files = currentFiles;
    state.baseline = {
      entries,
      directoryRecords,
      directories: Object.keys(m.directoryStamps),
      directoryStamps: { ...m.directoryStamps },
      directoryEntries: Object.fromEntries(
        Object.entries(m.directoryEntries).map(([name, children]) => [
          name,
          previous?.directoryEntries[name] === children ? children : Object.freeze([...children]),
        ]),
      ),
      missing: [...m.missing],
      fileBatches: batches(fileRows, previous?.fileBatches, reuse, "fileBatchesReused"),
      directoryBatches: batches(directoryRows, previous?.directoryBatches, reuse, "directoryBatchesReused"),
      links,
      recent,
    };
    state.generation++;
    captures.set(m, { state, generation: state.generation, root: capture.root, identity: capture.identity });
    return observation();
  } catch (error) {
    discard(state, error.message);
    return observation();
  }
}

/** Opaque request-local observations cannot be reconstructed from a manifest
 * identity or a caller-supplied boolean. A restart has no issued capture brand. */
export function observeCapturedOrigin(capture) {
  const known = captures.get(capture?.manifest),
    state = known?.state;
  if (state && state.native !== native) {
    discard(state);
    return null;
  }
  if (
    !state ||
    state.active ||
    state.invalid ||
    state.generation !== known.generation ||
    capture.root !== known.root ||
    capture.identity !== known.identity ||
    !verifyMetadata(state)
  )
    return null;
  const token = Object.freeze({});
  observations.set(token, { capture, unchanged: state.dirty.size === 0 });
  return token;
}
export function consumeCapturedOrigin(token, capture) {
  const known = observations.get(token);
  observations.delete(token);
  return known?.capture === capture ? known.unchanged : null;
}
