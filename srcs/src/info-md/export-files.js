import { createHash, randomUUID } from "node:crypto";
import { link, lstat, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { acquireBuildLock } from "../../platform/build-lock.mjs";

const digest = (value) => createHash("sha256").update(value).digest("hex");
const absent = (error) => {
  if (error.code !== "ENOENT") throw error;
};
const remove = (file) => unlink(file).catch(absent);

// A hard link keeps the previous export, including its mode, without a second
// copy of a large diagram. link and rename change ctime, but not this identity.
async function observe(file) {
  const entry = await lstat(file, { bigint: true }).catch(absent);
  if (!entry) return { stamp: null };
  return {
    stamp: [entry.dev, entry.ino, entry.size, entry.mtimeNs, entry.mode].join(":"),
    mode: entry.isFile() ? Number(entry.mode & 0o777n) : undefined,
  };
}

function artifacts(file, id) {
  const name = path.join(path.dirname(file), ".info-md-" + digest(JSON.stringify([id, file])));
  return { temporary: name + ".tmp", previous: name + ".previous" };
}

async function checkpoint(journal, state) {
  const next = journal + "." + randomUUID();
  await writeFile(next, JSON.stringify(state), { flag: "wx", mode: 0o600 });
  try {
    await rename(next, journal);
  } finally {
    await remove(next);
  }
}

async function finish(journal, files) {
  const text = await readFile(journal, "utf8").catch(absent);
  if (text === undefined) return;
  const { id, changes, committed } = JSON.parse(text);
  let conflict;
  // Only paths supplied by this invocation are destinations. A stale journal
  // cannot redirect the recovery of one batch to a different set of files.
  for (const [index, file] of files.entries()) {
    const { temporary, previous } = artifacts(file, id);
    if (changes && !committed) {
      const { before, after } = changes[index];
      const { stamp } = await observe(file);
      if (stamp === after) {
        if (before === null) await unlink(file);
        else await rename(previous, file);
      } else if (stamp !== before) conflict = file;
    }
    await remove(temporary);
    await remove(previous);
  }
  await unlink(journal);
  if (conflict) throw Error(`已保留导出期间的其他修改，请核对后重试：${conflict}`);
}

/** Render all inputs before switching any output. Recover the same batch on
 * re-entry, even when the previous process was stopped during a rename. */
export async function exportFiles(jobs, render) {
  const files = jobs.map(({ outputPath }) => outputPath).sort();
  const journal = path.join(path.dirname(files[0]), ".info-md-" + digest(JSON.stringify(files)) + ".json");
  const leases = [];
  try {
    for (const file of files) {
      const lock = path.join(path.dirname(file), ".info-md-" + digest(file) + ".lock");
      try {
        leases.push(await acquireBuildLock(lock));
      } catch (error) {
        if (error.code !== "BUILD_LOCK_HELD") throw error;
        throw Error(`另一个 INFO 导出进程（PID ${error.owner.pid}）正在写入 ${file}`, { cause: error });
      }
    }
    await finish(journal, files);
    const id = randomUUID();
    const originals = new Map();
    for (const file of files) originals.set(file, await observe(file));
    await checkpoint(journal, { id });
    try {
      for (const job of jobs) {
        const { temporary } = artifacts(job.outputPath, id);
        const result = await render(job);
        await writeFile(temporary, result, { flag: "wx", mode: originals.get(job.outputPath).mode });
      }
      const changes = [];
      for (const file of files) {
        const before = originals.get(file).stamp;
        const { temporary } = artifacts(file, id);
        changes.push({ before, after: (await observe(temporary)).stamp });
      }
      await checkpoint(journal, { id, changes });
      for (const [index, file] of files.entries()) {
        const { temporary, previous } = artifacts(file, id);
        const { before } = changes[index];
        if (before === null) {
          // Do not replace a file created while Mermaid was rendering.
          await link(temporary, file);
        } else {
          await link(file, previous);
          if ((await observe(previous)).stamp !== before || (await observe(file)).stamp !== before)
            throw Error(`导出期间目标已变化：${file}`);
          await rename(temporary, file);
        }
      }
      await checkpoint(journal, { id, committed: true });
    } finally {
      await finish(journal, files);
    }
  } finally {
    await Promise.all(leases.map((release) => release()));
  }
}
