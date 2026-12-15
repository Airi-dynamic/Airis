import path from "node:path";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { setImmediate as yieldIO } from "node:timers/promises";
import { semanticContributions } from "../../semantic/article/semantic-contributions.mjs";

/** Borrow only references certified by this invocation's accepted unit state,
 * before the editor memo can retire it. The complete unit state stays with the
 * compiler; this current-source spool retains small references on disk. Every
 * subsequent body/resource read still passes the ordinary delivery reader. */
export async function captureSourcePreparedReferences(document, preparedBlocks, store, signal) {
  if (!preparedBlocks) return null;
  signal?.throwIfAborted();
  await mkdir(store.root, { recursive: true });
  const directory = await mkdtemp(path.join(store.root, "source-prepared-references-"));
  let database;
  try {
    database = new DatabaseSync(path.join(directory, "references.sqlite"));
    database.exec(
      "PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF; PRAGMA cache_size=-256; CREATE TABLE refs(ordinal INTEGER PRIMARY KEY,body TEXT NOT NULL,value TEXT NOT NULL); BEGIN",
    );
    const insert = database.prepare("INSERT INTO refs VALUES(?,?,?)");
    let count = 0,
      visited = 0,
      contributionCount = 0;
    for (const { ordinal, content } of semanticContributions(document)) {
      signal?.throwIfAborted();
      contributionCount = ordinal + 1;
      if (content?.kind !== "block") continue;
      const reference = preparedBlocks.get(content.body, content, ordinal);
      if (reference) {
        insert.run(ordinal, content.body, JSON.stringify(reference));
        count++;
      }
      if (!(++visited % 256)) await yieldIO();
    }
    signal?.throwIfAborted();
    database.exec("COMMIT");
    const read = database.prepare("SELECT body,value FROM refs WHERE ordinal=?");
    let live = true;
    return Object.freeze({
      count,
      get(body, content, ordinal) {
        signal?.throwIfAborted();
        if (
          !live ||
          content?.kind !== "block" ||
          content.body !== body ||
          !Number.isSafeInteger(ordinal) ||
          ordinal < 0 ||
          ordinal >= contributionCount
        )
          return undefined;
        // Keep the original immutable payload identity. A matching wire copy
        // or a payload from another generation cannot reopen this handoff.
        const expected = semanticContributions(document, ordinal, ordinal + 1).next().value?.content;
        if (expected !== content) return undefined;
        const row = read.get(ordinal);
        return row?.body === body ? JSON.parse(row.value) : undefined;
      },
      async dispose() {
        if (!live) return;
        live = false;
        document = null;
        try {
          database.close();
        } finally {
          await rm(directory, { recursive: true, force: true });
        }
      },
    });
  } catch (error) {
    try {
      database?.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
    throw error;
  }
}
