/** Rebuild presentation from authenticated frozen graph bytes, without running
 * a language server or changing semantic facts, variants or diagnostic proof. */
import { digest } from "../../storage/content-identity.mjs";
import { createHash } from "node:crypto";
import { CompilerSession } from "../../storage/store.mjs";
import { navigationResourceRefs, readerAttachmentRefs } from "../../symbols/symbols-graph.mjs";
import {
  sourceCodeArtifact,
  sourceLanguage,
  codeArtifactWindow,
  CODE_DISPLAY_KEY,
  SOURCE_WINDOW_DISPLAY_KEY,
} from "../../renderer/code/code-display.mjs";
import { ioConcurrency, mapPool } from "../../../scripts/config/hardware.mjs";
import {
  SOURCE_POSITION_ABI,
  sourceWindowGeometry,
  sourceWindowMaxColumn,
  sourceWindowDisplayOrigin,
  sourceWindowNewlines,
} from "../../../src/shared/source/source-window-geometry.mjs";

export async function refreshNavigationDisplay(graph, root, { branchConcurrency = 1, statistics } = {}) {
  if (!Number.isSafeInteger(branchConcurrency) || branchConcurrency < 1 || branchConcurrency > 16)
    throw Error("invalid display table branch concurrency");
  // The IO semaphore does not bound recursively CREATED jobs. Forking every
  // table child at every depth retains whole forests while they wait for IO,
  // causing multi-GiB queues and GC. Leaves still process files/tokens in
  // parallel; traverse table subtrees one at a time by default.
  const traversal = {
    visited: 0,
    active: 0,
    peakActive: 0,
    filesReused: 0,
    filesBuilt: 0,
    filesSummarized: 0,
  };
  const session = new CompilerSession(graph.store.root);
  const result = await session.node(
    "navigation-display-refresh",
    2,
    {},
    [root.hash, CODE_DISPLAY_KEY],
    async () => {
      const limit = ioConcurrency();
      let active = 0;
      const queue = [];
      const io = async (work) => {
        if (active >= limit) await new Promise((resolve) => queue.push(resolve));
        active++;
        try {
          return await work();
        } finally {
          active--;
          queue.shift()?.();
        }
      };
      const read = (ref) =>
        io(async () => {
          const value = await graph.read(ref);
          navigationResourceRefs(value);
          return value;
        });
      const put = (value, refs) => io(() => graph.put(value.kind, value, refs));
      const entries = async (ref) => {
        const value = await read(ref);
        if (value.kind !== "table") throw Error("display projection requires a navigation table");
        return value.entries ?? (await Promise.all(Object.values(value.children).map(entries))).flat();
      };
      const pending = new Map();
      const refresh = (ref, filename) => {
        const key = ref.hash + ":" + (filename ?? "");
        if (pending.has(key)) return pending.get(key);
        const work = (async () => {
          traversal.visited++;
          traversal.active++;
          traversal.peakActive = Math.max(traversal.peakActive, traversal.active);
          const value = await read(ref);
          const transform = async () => {
            if (value.kind === "index" && value.displayKey === CODE_DISPLAY_KEY) return ref;
            if (value.kind === "file") {
              if (
                value.windowDisplayKey === SOURCE_WINDOW_DISPLAY_KEY &&
                value.sourceGeometry?.abi === SOURCE_POSITION_ABI &&
                Number.isSafeInteger(value.sourceGeometry.windows) &&
                value.sourceGeometry.windows > 0
              ) {
                // The exact tokenizer, crop and origin recipe is unchanged.
                // Read in byte order through the ordinary table lookup, retaining
                // one source window and aggregate scalars instead of a complete
                // window inventory, source string or token artifact. Keep the
                // same full source digest verification as the rebuilding path.
                const hash = createHash("sha256");
                let cursor,
                  end = 0,
                  maxColumn = 1,
                  newlines = 0;
                for (let bucket = 0; bucket < value.sourceGeometry.windows; bucket++) {
                  const child = await graph.lookup(value.windows, String(bucket)),
                    piece = await read(child);
                  if (
                    piece.kind !== "window" ||
                    piece.start !== end ||
                    piece.end - piece.start !== Buffer.byteLength(piece.text)
                  )
                    throw Error(`invalid frozen source windows: ${value.path}`);
                  hash.update(piece.text);
                  end = piece.end;
                  const positioned = sourceWindowGeometry(piece.text, cursor);
                  newlines |= sourceWindowNewlines(piece.text, cursor?.afterCR, piece.end === value.bytes);
                  cursor = positioned.next;
                  maxColumn = Math.max(maxColumn, sourceWindowMaxColumn(piece.text, positioned.geometry));
                }
                if (end !== value.bytes || hash.digest("hex") !== value.hash)
                  throw Error(`source digest mismatch during display refresh: ${value.path}`);
                traversal.filesSummarized++;
                return put(
                  {
                    ...value,
                    sourceGeometry: {
                      abi: SOURCE_POSITION_ABI,
                      lines: cursor.lineNumber,
                      lastColumn: cursor.column,
                      maxColumn,
                      newlines,
                      windows: cursor.windows,
                    },
                  },
                  value.refs,
                );
              }
              const windows = await entries(value.windows);
              const pieces = await mapPool(windows, limit, async ([bucket, child]) => [
                bucket,
                await read(child),
              ]);
              pieces.sort((a, b) => a[1].start - b[1].start);
              let end = 0;
              for (const [, piece] of pieces) {
                if (
                  piece.kind !== "window" ||
                  piece.start !== end ||
                  piece.end - piece.start !== Buffer.byteLength(piece.text)
                )
                  throw Error(`invalid frozen source windows: ${value.path}`);
                end = piece.end;
              }
              const text = pieces.map(([, piece]) => piece.text).join("");
              if (end !== value.bytes || digest(text) !== value.hash)
                throw Error(`source digest mismatch during display refresh: ${value.path}`);
              const code = await sourceCodeArtifact(graph.store.root, value.path, text);
              let cursor,
                maxColumn = 1,
                newlines = 0;
              for (const [, piece] of pieces) {
                const positioned = sourceWindowGeometry(piece.text, cursor);
                newlines |= sourceWindowNewlines(piece.text, cursor?.afterCR, piece.end === value.bytes);
                piece.geometry = positioned.geometry;
                Object.assign(piece, sourceWindowDisplayOrigin(piece, text.startsWith("\uFEFF")));
                cursor = positioned.next;
                maxColumn = Math.max(maxColumn, sourceWindowMaxColumn(piece.text, positioned.geometry));
              }
              const rebuilt = await mapPool(pieces, limit, async ([bucket, piece]) => [
                bucket,
                await put(
                  {
                    ...piece,
                    code: codeArtifactWindow(code, piece.text, piece.line, piece.column),
                  },
                  [],
                ),
              ]);
              const windowTable = await graph.table(rebuilt, { resources: true });
              const hoverTable = value.hovers ? await refresh(value.hovers, value.path) : undefined;
              return put(
                {
                  ...value,
                  windowDisplayKey: SOURCE_WINDOW_DISPLAY_KEY,
                  windows: windowTable,
                  sourceGeometry: {
                    abi: SOURCE_POSITION_ABI,
                    lines: cursor.lineNumber,
                    lastColumn: cursor.column,
                    maxColumn,
                    newlines,
                    windows: cursor.windows,
                  },
                  ...(hoverTable ? { hovers: hoverTable } : {}),
                },
                [windowTable, value.occurrences, ...(hoverTable ? [hoverTable] : [])],
              );
            }
            if (value.kind === "hovers") {
              const items = await mapPool(value.items, limit, async (item) => ({
                ...item,
                ...(item.blocks
                  ? {
                      blocks: await Promise.all(
                        item.blocks.map(async (block) => {
                          const original = block.codeRef ? await read(block.codeRef) : null;
                          if (original && original.kind !== "hover-code")
                            throw Error("invalid hover code resource");
                          const code = await sourceCodeArtifact(graph.store.root, filename, block.text, {
                            language:
                              original?.code?.language ?? block.code?.language ?? sourceLanguage(filename),
                          });
                          if (!block.codeRef) return { ...block, code };
                          return { ...block, codeRef: await graph.put("hover-code", { code }) };
                        }),
                      ),
                    }
                  : {}),
              }));
              return put(
                { ...value, items },
                items.flatMap((item) =>
                  (item.blocks ?? []).flatMap((block) => (block.codeRef ? [block.codeRef] : [])),
                ),
              );
            }
            if (value.kind === "table") {
              if (value.entries) {
                if (value.resources === true) {
                  const next = await mapPool(value.entries, limit, async ([key, child]) => [
                    key,
                    await refresh(child, filename),
                  ]);
                  return put(
                    { ...value, entries: next },
                    next.map(([, child]) => child),
                  );
                }
                if (value.resources === "symbol-records") {
                  const next = await mapPool(value.entries, limit, async ([key, symbol]) => {
                    if (!symbol.hover?.declaration) return [key, symbol];
                    const name = symbol.query?.file ?? symbol.definitions?.[0]?.file;
                    return [
                      key,
                      {
                        ...symbol,
                        hover: {
                          ...symbol.hover,
                          code: await sourceCodeArtifact(
                            graph.store.root,
                            name ?? "source.txt",
                            symbol.hover.declaration,
                            { language: symbol.hover.code?.language ?? sourceLanguage(name ?? "source.txt") },
                          ),
                        },
                      },
                    ];
                  });
                  return put({ ...value, entries: next }, value.refs);
                }
                return ref;
              }
              const next = await mapPool(
                Object.entries(value.children),
                branchConcurrency,
                async ([key, child]) => [key, await refresh(child, filename)],
              );
              return put(
                { ...value, children: Object.fromEntries(next) },
                next.map(([, child]) => child),
              );
            }
            if (value.kind === "index") {
              if (value.variants) {
                // Variant names are user-defined identities, not index field names.
                // A variant called "files" must never overwrite the shared file table.
                const [files, variants] = await Promise.all([
                  refresh(value.files),
                  Promise.all(
                    Object.entries(value.variants).map(async ([key, child]) => [key, await refresh(child)]),
                  ),
                ]);
                return put(
                  { ...value, files, variants: Object.fromEntries(variants), displayKey: CODE_DISPLAY_KEY },
                  [
                    files,
                    ...variants.map(([, child]) => child),
                    ...(value.fileVariants ? [value.fileVariants] : []),
                  ],
                );
              }
              const fields = ["files", "symbols", "guides"];
              const next = await Promise.all(fields.map(async (key) => [key, await refresh(value[key])]));
              const children = Object.fromEntries(next);
              return put({ ...value, ...children, displayKey: CODE_DISPLAY_KEY }, [
                ...Object.values(children),
                ...readerAttachmentRefs(value),
              ]);
            }
            return ref;
          };
          if (value.kind !== "file") return transform();
          // File descriptors own their windows, hover table and occurrence
          // references. A different project/index root must not force every
          // unchanged file's display subtree through read/parse/tokenize/put.
          // Keep the frozen file ref and current display recipe in the key;
          // never reuse merely by path or source text.
          let built = false;
          const file = await session.node(
            "navigation-display-file",
            1,
            { source: ref },
            [CODE_DISPLAY_KEY],
            async () => {
              built = true;
              return { ref: await transform() };
            },
            {
              verify: (value) => Boolean(value?.ref && typeof value.ref === "object"),
              restore: async ({ ref: result }) => {
                try {
                  return (await graph.read(result)).kind === "file";
                } catch {
                  return false;
                }
              },
            },
          );
          traversal[built ? "filesBuilt" : "filesReused"]++;
          return file.value.ref;
        })().finally(() => {
          traversal.active--;
          // Completed subtrees are already memoized in authenticated CAS. Keep
          // only in-flight deduplication here, not a promise/ref for every file
          // and table visited during a cold presentation refresh.
          pending.delete(key);
        });
        pending.set(key, work);
        return work;
      };
      return { ref: await refresh(root) };
    },
    {
      verify: (value) => Boolean(value?.ref && typeof value.ref === "object"),
      restore: async ({ ref }) => {
        try {
          await graph.read(ref);
          return true;
        } catch {
          return false;
        }
      },
    },
  );
  // CAS nodes referenced by a memoized result may have been pruned or damaged.
  // Validate the root before handing it to normal graph/evidence validation.
  await graph.read(result.value.ref);
  if (statistics)
    Object.assign(statistics, traversal, { branchConcurrency, memoHit: traversal.visited === 0 });
  return result.value.ref;
}
