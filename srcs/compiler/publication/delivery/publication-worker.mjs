import { fileStamp, stableTimestamp } from "../../storage/dependencies/file-stamp.mjs";
import { serializeError } from "../../execution/diagnostics.mjs";
import { parentPort, workerData } from "node:worker_threads";
import {
  copyFileSync,
  openSync,
  readSync,
  closeSync,
  chmodSync,
  renameSync,
  rmSync,
  constants,
  fstatSync,
  statSync,
  lstatSync,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
const cancelled = new Int32Array(workerData.cancelled);
const buffer = Buffer.allocUnsafe(256 * 1024);
/** One pool checks targets, publishes changed outputs and observes final files.
 * Each published output owns an independent CoW inode, authenticated before
 * atomic replacement; workers drain before rollback. */
parentPort.on("message", ({ id, rows, operation = "publish" }) => {
  let completed = 0;
  const observations = operation !== "publish" || rows.some((row) => row.observe) ? [] : undefined;
  try {
    if (operation !== "publish") {
      if (operation !== "inspect" && operation !== "observe") throw Error("invalid publication operation");
      for (const { relative, target, owned } of rows) {
        if (Atomics.load(cancelled, 0))
          throw Object.assign(Error("publication cancelled"), {
            code: "PUBLICATION_CANCELLED",
          });
        if (operation === "observe") {
          // Observe after every publication class and deletion has drained. A
          // temporary inode's ctime cannot certify the renamed output path.
          const info = lstatSync(target, { bigint: true });
          observations.push({
            stamp: fileStamp(info),
            stable: stableTimestamp(info),
          });
        } else {
          let info;
          try {
            info = lstatSync(target);
          } catch (error) {
            if (error.code !== "ENOENT") throw error;
          }
          if (info && !info.isFile()) throw Error(`refusing non-file output: ${relative}`);
          if (info && !owned) throw Error(`output collision outside the committed manifest: ${relative}`);
          observations.push(info ? { mode: info.mode } : null);
        }
        completed++;
      }
      parentPort.postMessage({ id, completed, observations });
      return;
    }
    for (const { source, target, hash, mode, verify = true, observe = false } of rows) {
      if (Atomics.load(cancelled, 0))
        throw Object.assign(Error("publication cancelled"), {
          code: "PUBLICATION_CANCELLED",
        });
      const temporary = target + "." + process.pid + "." + randomUUID() + ".tmp";
      let copied = false,
        published = false;
      try {
        copyFileSync(source, temporary, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
        copied = true;
        let currentMode;
        if (verify) {
          const fd = openSync(temporary, "r"),
            digest = createHash("sha256");
          try {
            let size;
            while ((size = readSync(fd, buffer, 0, buffer.length, null)))
              digest.update(buffer.subarray(0, size));
            currentMode = fstatSync(fd).mode & 0o7777;
          } finally {
            closeSync(fd);
          }
          if (digest.digest("hex") !== hash) throw Error("missing/corrupt transaction blob: " + target);
        } else currentMode = statSync(temporary).mode & 0o7777;
        if (currentMode !== mode) chmodSync(temporary, mode);
        renameSync(temporary, target);
        published = true;
        if (observations) {
          // Capture the renamed output path, not the temporary inode's ctime.
          const info = observe && lstatSync(target, { bigint: true });
          observations.push(info ? { stamp: fileStamp(info), stable: stableTimestamp(info) } : null);
        }
        completed++;
      } finally {
        if (copied && !published) rmSync(temporary, { force: true });
      }
    }
    parentPort.postMessage({ id, completed, observations });
  } catch (error) {
    Atomics.store(cancelled, 0, 1);
    parentPort.postMessage({ id, error: serializeError(error) });
  }
});
