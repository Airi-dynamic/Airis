import path from "node:path";
import { constants } from "node:fs";
import { copyFile, mkdir, mkdtemp, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { parseMarkdownSyntax } from "../../document/syntax/markdown-parser.mjs";
import { walkMarkdownNodes } from "../../document/syntax/markdown-walk.mjs";
import { reviewMetadataComments } from "../../review/review-metadata.mjs";
import { isDslFence } from "../../../plugins/sections/custom-block-fences.mjs";

const hash = (value) => createHash("sha256").update(value).digest("hex");
function* textBytes(text, from = 0, end = text.length) {
  while (from < end) {
    let to = Math.min(end, from + 8192);
    if (to < end && /[\uD800-\uDBFF]/u.test(text[to - 1])) to--;
    yield Buffer.from(text.slice(from, to));
    from = to;
  }
}
function textDigest(text, from, to) {
  const value = createHash("sha256");
  for (const bytes of textBytes(text, from, to)) value.update(bytes);
  return value.digest("hex");
}
const schema = `
PRAGMA foreign_keys=ON;
PRAGMA cache_size=-2048;
PRAGMA temp_store=FILE;
CREATE TABLE IF NOT EXISTS sources(
  identity TEXT PRIMARY KEY, digest TEXT NOT NULL, capture TEXT,
  review_count INTEGER NOT NULL, seen INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS blocks(
  key TEXT PRIMARY KEY, type TEXT NOT NULL, meta_utf16 INTEGER,
  source TEXT NOT NULL REFERENCES sources(identity) ON DELETE CASCADE,
  start INTEGER NOT NULL, end INTEGER NOT NULL,
  line INTEGER NOT NULL, column INTEGER NOT NULL,
  end_line INTEGER NOT NULL, end_column INTEGER NOT NULL,
  digest TEXT NOT NULL, body_utf16 INTEGER NOT NULL,
  raw_bytes INTEGER NOT NULL, body_bytes INTEGER NOT NULL,
  following TEXT, following_raw_bytes INTEGER NOT NULL, following_body_bytes INTEGER NOT NULL,
  following_dsl INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS block_order ON blocks(type,source,start);
CREATE INDEX IF NOT EXISTS block_position_order ON blocks(source,start,key);
CREATE INDEX IF NOT EXISTS block_inspection_order ON blocks(type,substr(key,1,1),source,start,key);
CREATE INDEX IF NOT EXISTS block_source_inspection_order ON blocks(source,type,substr(key,1,1),start,key);
CREATE TABLE IF NOT EXISTS chunks(
  block TEXT NOT NULL REFERENCES blocks(key) ON DELETE CASCADE,
  field TEXT NOT NULL, part INTEGER NOT NULL, bytes BLOB NOT NULL,
  PRIMARY KEY(block,field,part)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS source_metadata(
  source TEXT NOT NULL REFERENCES sources(identity) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL,start INTEGER NOT NULL,end INTEGER NOT NULL,
  line INTEGER NOT NULL,end_line INTEGER NOT NULL, PRIMARY KEY(source,ordinal)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS source_chunks(
  source TEXT NOT NULL REFERENCES sources(identity) ON DELETE CASCADE,
  field TEXT NOT NULL,part INTEGER NOT NULL,bytes BLOB NOT NULL,
  PRIMARY KEY(source,field,part)
) WITHOUT ROWID;
CREATE TEMP TABLE occurrences(digest TEXT PRIMARY KEY, count INTEGER NOT NULL);
`;

export async function readDslInventory(root) {
  try {
    const value = JSON.parse(await readFile(path.join(root, "current.json"), "utf8"));
    if (
      !["dsl-source-inventory/1", "dsl-source-inventory/2"].includes(value.format) ||
      !/^generation-[a-zA-Z0-9_-]+$/u.test(value.directory)
    )
      throw Error("DSL source inventory locator is invalid");
    return value;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

/** Original syntax scopes remain separate records. A title fence is not
 * discarded; several review manifests never become one invented manifest.
 * Raw text lives in SQLite BLOBs, not an all-corpus JavaScript array.
 * The host supplies its ordinary receipt verifier and output-file digest IO.
 * Their storage implementation does not change syntax or record production;
 * both still authenticate the actual published inventory bytes. */
export async function buildDslSourceInventory({
  root,
  inputs,
  implementation,
  validateOutputs,
  digestFile,
  signal,
  exportRaw = true,
  onProgress = () => {},
}) {
  await mkdir(root, { recursive: true });
  const previous = await readDslInventory(root),
    directory = await mkdtemp(path.join(root, "generation-")),
    database = path.join(directory, "sources.sqlite"),
    stats = previous?.stats ?? {},
    previousOutputs = previous ? Object.entries(previous.outputs) : [],
    valid = previous
      ? await validateOutputs(path.join(root, previous.directory), previousOutputs, stats)
      : [],
    compatible =
      previous?.implementation === implementation &&
      previousOutputs.some(([file], index) => file === "sources.sqlite" && valid[index]);
  if (compatible)
    await copyFile(
      path.join(root, previous.directory, "sources.sqlite"),
      database,
      constants.COPYFILE_FICLONE,
    );
  const db = new DatabaseSync(database);
  let changed = !compatible || valid.some((value) => !value) || (exportRaw && !previous?.raw),
    documents = 0,
    parsed = 0,
    reused = 0,
    databaseOpen = true;
  const close = () => {
    if (databaseOpen) {
      db.close();
      databaseOpen = false;
    }
  };
  try {
    db.exec(schema);
    db.exec("BEGIN IMMEDIATE; UPDATE sources SET seen=0");
    const known = db.prepare("SELECT digest,capture FROM sources WHERE identity=?"),
      seen = db.prepare("UPDATE sources SET seen=1,capture=? WHERE identity=?"),
      clear = db.prepare("DELETE FROM sources WHERE identity=?"),
      source = db.prepare("INSERT INTO sources VALUES(?,?,?,?,1)"),
      occurrence = db.prepare(`INSERT INTO occurrences VALUES(?,1)
        ON CONFLICT(digest) DO UPDATE SET count=count+1 RETURNING count`),
      block = db.prepare("INSERT INTO blocks VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)"),
      chunk = db.prepare("INSERT INTO chunks VALUES(?,?,?,?)"),
      sourceChunk = db.prepare("INSERT INTO source_chunks VALUES(?,?,?,?)"),
      metadata = db.prepare("INSERT INTO source_metadata VALUES(?,?,?,?,?,?)"),
      sizes = db.prepare(
        "UPDATE blocks SET raw_bytes=?,body_bytes=?,following_raw_bytes=?,following_body_bytes=? WHERE key=?",
      );
    const storeText = (key, field, text, from = 0, to = text.length, statement = chunk) => {
      let part = 0,
        bytes = 0;
      for (const value of textBytes(text, from, to)) {
        statement.run(key, field, part++, value);
        bytes += value.length;
      }
      return bytes;
    };
    for await (const candidate of inputs) {
      signal?.throwIfAborted();
      documents++;
      const prior = known.get(candidate.identity),
        input = candidate.observe
          ? { ...candidate, ...(await candidate.observe(prior?.capture ? JSON.parse(prior.capture) : null)) }
          : candidate;
      if (prior?.digest === input.digest) {
        seen.run(JSON.stringify(input.capture ?? null), input.identity);
        reused++;
        onProgress({ documents, parsed, reused, source: input.identity });
        continue;
      }
      changed = true;
      const captured = await input.read();
      if (captured.digest !== input.digest) throw Error("DSL input changed after capture: " + input.identity);
      const text = captured.text,
        tree = parseMarkdownSyntax(text),
        reviews = reviewMetadataComments(tree);
      clear.run(input.identity);
      source.run(input.identity, input.digest, JSON.stringify(input.capture ?? null), reviews.length);
      for (const [index, review] of reviews.entries()) {
        const start = review.node.position.start,
          end = review.node.position.end;
        metadata.run(input.identity, index, start.offset, end.offset, start.line, end.line);
        storeText(input.identity, "review-" + index, review.raw, 0, review.raw.length, sourceChunk);
      }
      db.exec("DELETE FROM occurrences");
      for (const { node, parent, index } of walkMarkdownNodes(tree)) {
        if (!isDslFence(node)) continue;
        signal?.throwIfAborted();
        const start = node.position.start,
          end = node.position.end,
          digest = textDigest(text, start.offset, end.offset),
          next = node.lang === "context" ? parent?.children[index + 1] : null,
          following = next?.type === "code" ? next : null,
          followingDigest = following
            ? textDigest(text, following.position.start.offset, following.position.end.offset)
            : null,
          identity = followingDigest ? hash(digest + "\0" + followingDigest) : digest,
          number = occurrence.get(identity).count,
          key = hash(input.identity + "\0" + identity + "\0" + number);
        block.run(
          key,
          node.lang,
          node.meta?.length ?? null,
          input.identity,
          start.offset,
          end.offset,
          start.line,
          start.column,
          end.line,
          end.column,
          digest,
          node.value.length,
          0,
          0,
          following
            ? JSON.stringify({
                langUtf16: following.lang?.length ?? null,
                metaUtf16: following.meta?.length ?? null,
                position: following.position,
                digest: followingDigest,
              })
            : null,
          0,
          0,
          Number(Boolean(following && isDslFence(following))),
        );
        if (node.meta !== null && node.meta !== undefined) storeText(key, "meta", node.meta);
        if (following?.lang !== null && following?.lang !== undefined)
          storeText(key, "following-lang", following.lang);
        if (following?.meta !== null && following?.meta !== undefined)
          storeText(key, "following-meta", following.meta);
        sizes.run(
          storeText(key, "raw", text, start.offset, end.offset),
          storeText(key, "body", node.value),
          following
            ? storeText(
                key,
                "following-raw",
                text,
                following.position.start.offset,
                following.position.end.offset,
              )
            : 0,
          following ? storeText(key, "following-body", following.value) : 0,
          key,
        );
      }
      parsed++;
      onProgress({ documents, parsed, reused, source: input.identity });
    }
    signal?.throwIfAborted();
    if (db.prepare("SELECT 1 FROM sources WHERE seen=0 LIMIT 1").get()) changed = true;
    db.exec("DELETE FROM sources WHERE seen=0");
    if (!changed) {
      db.exec("ROLLBACK");
      close();
      const pointer = path.join(root, path.basename(directory) + ".json");
      await writeFile(pointer, JSON.stringify({ ...previous, stats }));
      await rename(pointer, path.join(root, "current.json"));
      await rm(directory, { recursive: true, force: true });
      return { ...previous, stats, work: { documents, parsed, reused } };
    }
    db.exec("COMMIT");
    const counts = Object.fromEntries(
        Array.from(
          db.prepare("SELECT type,count(*) AS count FROM blocks GROUP BY type ORDER BY type").iterate(),
          (row) => [row.type, row.count],
        ),
      ),
      inputsHash = createHash("sha256");
    for (const row of db.prepare("SELECT identity,digest FROM sources ORDER BY identity").iterate())
      inputsHash.update(JSON.stringify([row.identity, row.digest]) + "\n");
    const rawFile = exportRaw ? await open(path.join(directory, "all-dsl-source.txt"), "wx") : null,
      rawHash = exportRaw ? createHash("sha256") : null;
    const write = async (value) => {
      const bytes = typeof value === "string" ? Buffer.from(value) : value;
      rawHash.update(bytes);
      let offset = 0;
      while (offset < bytes.length)
        offset += (await rawFile.write(bytes, offset, bytes.length - offset)).bytesWritten;
    };
    try {
      const chunks = db.prepare("SELECT bytes FROM chunks WHERE block=? AND field=? ORDER BY part");
      const copy = async (key, field) => {
        for (const { bytes } of chunks.iterate(key, field)) {
          signal?.throwIfAborted();
          await write(bytes);
        }
      };
      if (exportRaw)
        for (const row of db
          .prepare(
            `SELECT key,type,source,line,column,end_line,end_column,
        raw_bytes AS bytes,following_raw_bytes AS following_bytes,following_dsl
        FROM blocks ORDER BY type,source,start`,
          )
          .iterate()) {
          signal?.throwIfAborted();
          await write(
            `\n===== ${row.type} · ${row.key} · ${JSON.stringify(row.source)}:${row.line}:${row.column}-${row.end_line}:${row.end_column} =====\n`,
          );
          await copy(row.key, "raw");
          if (row.following_bytes && !row.following_dsl) {
            await write("\n--- 紧随 Context 的源码围栏 ---\n");
            await copy(row.key, "following-raw");
          }
          await write("\n");
        }
    } finally {
      await rawFile?.close();
    }
    close();
    const databaseDigest = await digestFile(database, { signal }),
      rawDigest = rawHash?.digest("hex");
    const result = {
      format: "dsl-source-inventory/2",
      implementation,
      directory: path.basename(directory),
      inputs: inputsHash.digest("hex"),
      documents,
      blocks: Object.values(counts).reduce((sum, count) => sum + count, 0),
      counts,
      ...(rawDigest ? { raw: { file: "all-dsl-source.txt", digest: rawDigest } } : {}),
      outputs: {
        "sources.sqlite": databaseDigest,
        ...(rawDigest ? { "all-dsl-source.txt": rawDigest } : {}),
      },
      stats: {},
    };
    await writeFile(path.join(directory, "inventory.json"), JSON.stringify(result));
    const pointer = path.join(root, path.basename(directory) + ".json");
    await writeFile(pointer, JSON.stringify(result));
    await rename(pointer, path.join(root, "current.json"));
    return { ...result, work: { documents, parsed, reused } };
  } catch (error) {
    close();
    error.dslInventoryDirectory = directory;
    throw error;
  }
}
