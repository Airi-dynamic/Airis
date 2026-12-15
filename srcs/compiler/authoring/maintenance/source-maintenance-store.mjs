import path from "node:path";
import { mkdir, readFile, writeFile, rm, stat } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { digest } from "../../storage/content-identity.mjs";
import { atomicWrite } from "../../storage/store.mjs";
import { sourceMetadataPath } from "../../source/metadata/source-metadata.mjs";

// The journal follows its writable documents. A private command cannot
// replay transactions against another version or update its rename history.
export const authoringDirectory = (root) =>
  path.join(root, process.env.AIRI_DOCS_PRIVATE_PROJECTION === "1" ? ".command-authoring" : ".cache/site");
export const maintenanceDirectory = (root) => path.join(authoringDirectory(root), "source-maintenance");
// Task leases coordinate separately launched commands that see the same site.
// The writable document snapshot and its recovery journal stay private.
export const sourceTaskLeaseFile = (root) =>
  path.join(root, ".cache/site/source-maintenance/leases.json");
export async function optionalText(file) {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}
export async function jsonFile(file, fallback = null) {
  const text = await optionalText(file);
  if (text === null) return fallback;
  return JSON.parse(text);
}

async function withSingleSourceLock(root, key, action) {
  const storage = key === "task-leases" ? path.dirname(sourceTaskLeaseFile(root)) : maintenanceDirectory(root);
  const directory = path.join(storage, "locks", digest(key));
  await mkdir(path.dirname(directory), { recursive: true });
  try {
    await mkdir(directory);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    const previous = await jsonFile(path.join(directory, "owner.json"));
    let alive = true;
    if (previous?.pid) {
      try {
        process.kill(previous.pid, 0);
      } catch (e) {
        if (e.code === "ESRCH") alive = false;
        else throw e;
      }
    } else alive = Date.now() - (await stat(directory)).mtimeMs < 600000;
    if (alive) throw Error(`source-maintenance lock busy: ${key}`, { cause: error });
    await rm(directory, { recursive: true });
    await mkdir(directory);
  }
  const token = randomUUID();
  await writeFile(path.join(directory, "owner.json"), JSON.stringify({ pid: process.pid, token }));
  try {
    return await action();
  } finally {
    if ((await jsonFile(path.join(directory, "owner.json")))?.token === token)
      await rm(directory, { recursive: true });
  }
}

/** Acquire document locks in one deterministic order, including recovery. */
export async function withSourceLocks(root, documents, action) {
  const keys = [...new Set(documents)].sort();
  const enter = (i) =>
    i === keys.length ? action() : withSingleSourceLock(root, keys[i], () => enter(i + 1));
  return enter(0);
}

export async function withSourceLock(root, key, action) {
  const journal = path.join(maintenanceDirectory(root), "transactions", digest(key) + ".json");
  const record = await jsonFile(journal);
  const documents = record?.state === "prepared" && record.documents;
  if (documents) {
    validateTransactionDocuments(root, record, key);
    return withSourceLocks(root, documents, action);
  }
  return withSingleSourceLock(root, key, action);
}

function validateTransactionDocuments(root, record, document) {
  const documents = record.documents ?? [record.document];
  if (
    !Array.isArray(documents) ||
    !documents.length ||
    documents.length > 2 ||
    new Set(documents).size !== documents.length ||
    !documents.includes(document) ||
    !documents.includes(record.document) ||
    documents.some(
      (file) =>
        typeof file !== "string" ||
        !path.isAbsolute(file) ||
        !file.startsWith(path.join(root, "docs") + path.sep) ||
        !file.endsWith(".md"),
    )
  )
    throw Error("invalid source transaction documents");
  return documents;
}

/** Fail closed after interruption; replay only files still equal to before/after. */
export async function recoverSourceTransaction(root, document) {
  const journal = path.join(maintenanceDirectory(root), "transactions", digest(document) + ".json");
  const record = await jsonFile(journal);
  if (!record || record.state === "committed") return;
  if (
    record.sourceLockDigest !== undefined &&
    (typeof record.sourceLockDigest !== "string" ||
      digest(await readFile(path.join(root, "symbols.lock.json"), "utf8")) !== record.sourceLockDigest)
  )
    throw Error("source transaction frozen binding changed");
  const documents = validateTransactionDocuments(root, record, document);
  const allowed = new Set(documents.flatMap((file) => [file, sourceMetadataPath(file)]));
  if (
    !Array.isArray(record.entries) ||
    record.entries.some((entry) => !allowed.has(entry.file) || typeof entry.after !== "string")
  )
    throw Error("invalid source transaction targets");
  for (const entry of record.entries) {
    const current = await optionalText(entry.file);
    if (current !== entry.before && current !== entry.after)
      throw Error(`transaction conflicts with concurrent edit: ${entry.file}`);
  }
  for (const entry of record.entries)
    if ((await optionalText(entry.file)) !== entry.after) {
      if ((await optionalText(entry.file)) !== entry.before)
        throw Error(`concurrent transaction edit: ${entry.file}`);
      await atomicWrite(entry.file, entry.after);
    }
  record.state = "committed";
  for (const file of documents)
    await atomicWrite(
      path.join(maintenanceDirectory(root), "transactions", digest(file) + ".json"),
      JSON.stringify(record),
    );
}

export async function commitSources(
  root,
  document,
  entries,
  { beforeWrite, sourceLockDigest, documents = [document] } = {},
) {
  validateTransactionDocuments(root, { document, documents }, document);
  const changed = entries.filter((entry) => entry.before !== entry.after);
  if (!changed.length) return false;
  for (const entry of entries)
    if ((await optionalText(entry.file)) !== entry.before)
      throw Error(`concurrent source edit: ${entry.file}`);
  if (
    sourceLockDigest !== undefined &&
    digest(await readFile(path.join(root, "symbols.lock.json"), "utf8")) !== sourceLockDigest
  )
    throw Error("source transaction frozen binding changed");
  const record = {
    version: 1,
    state: "prepared",
    document,
    ...(documents.length > 1 ? { documents: [...documents].sort() } : {}),
    // A transfer changes only the old lock, but recovery must still guard the
    // destination document and lock that supplied its proof.
    entries: documents.length > 1 ? entries : changed,
    ...(sourceLockDigest === undefined ? {} : { sourceLockDigest }),
  };
  for (const file of documents) {
    const journal = path.join(maintenanceDirectory(root), "transactions", digest(file) + ".json");
    const previous = await jsonFile(journal);
    if (previous && previous.state !== "committed") throw Error("unfinished source transaction");
  }
  for (const file of documents)
    await atomicWrite(
      path.join(maintenanceDirectory(root), "transactions", digest(file) + ".json"),
      JSON.stringify(record),
    );
  await beforeWrite?.();
  await recoverSourceTransaction(root, document);
  return true;
}
