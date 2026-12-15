import path from "node:path";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { gzipSync } from "node:zlib";
import { setImmediate as yieldIO } from "node:timers/promises";
import { createNativeOutlineState } from "../../portal/native-outline-state.mjs";
import { storeStreamedPayload, utf8Chunks } from "../../renderer/assets/streamed-payload.mjs";
import { canonical, keyOf } from "../../storage/content-identity.mjs";
import { storeLogicalDocumentSources } from "../../logical/source/logical-source-writer.mjs";
import {
  LogicalOutputCatalog,
  applicationOutputEntries,
  applicationOutputValid,
} from "../../logical/storage/logical-output-catalog.mjs";
import { storeLogicalOutlineRows, serializedOutlineEntries } from "../../logical/logical-outline.mjs";
import { logicalNativeDocumentReader } from "../../logical/program/logical-native-document-reader.mjs";
import { logicalNodeAddress } from "../../../src/shared/logical/logical-document.mjs";
import {
  storeLogicalRangeEntries,
  storeLogicalRangeRoots,
  readStoredLogicalRange,
} from "../../logical/storage/logical-range-store.mjs";
import { logicalTextChunks } from "../../logical/storage/logical-range-writer.mjs";
import { articlePaletteHtml } from "../../article/units/web-fragment.mjs";
import { codeTokenClass } from "../../../render/code/code-palette.mjs";
import { wrapPayload } from "../../../scripts/page/payload-script.mjs";
import { compactSearchBlock } from "../../search/projection/page-search-record.mjs";
import { logicalRangeRows, logicalRangeRefValid } from "../../../src/shared/logical/logical-range.mjs";
import {
  SEARCH_PROJECTION_VERSION,
  searchSectionIdentity,
} from "../../../src/shared/search/search-projection.mjs";
import {
  storeComposedSearchSeed,
  withoutSourceSearchOutputs,
} from "../../article/search/composed-search-seed.mjs";
import { storeComposedSearchProjection } from "../../search/projection/search-projection.mjs";
import { storeSourceOutlineVisibility } from "../../source/composition/source-outline-visibility.mjs";
import {
  SEARCH_SEED_TREE_ENCODING,
  SEARCH_SEED_TREE_ROWS,
  SEARCH_SEED_TREE_BYTES,
  checkSeedTree,
  seedTreeFile,
  seedTreeRowBytes,
} from "../../../src/shared/search/search-seed-tree.mjs";

/** Consume current admitted sources once into the existing logical document,
 * outline and search codecs. SQL holds row order/section allocation; only the
 * current contribution and a publication path stay live. Nonempty search
 * metadata streams from the same SQL rows into the unchanged JSON/gzip codec;
 * the legacy empty inline seed remains an explicit materialization boundary. */
export async function prepareCompositionPageContent({
  sources,
  store,
  session,
  implementation,
  rendererIdentity,
  analysisKey,
  renderOutline,
  renderOutlineEntries,
  page,
  searchRelative = page,
  title,
  includeInSite = true,
  memberPresentation = false,
  signal,
  onWork,
  coordinateVersion = 1,
  rootIdentity,
  contributionProducts,
  previous,
  previousOwned = false,
  ordinary = false,
  nativeSource,
  unitViewFactory,
  getUnitViewFactory,
}) {
  signal?.throwIfAborted();
  await mkdir(store.root, { recursive: true });
  const temporary = await mkdtemp(path.join(store.root, "composition-page-"));
  let database, catalog, applications;
  try {
    database = new DatabaseSync(path.join(temporary, "page.sqlite"));
    database.exec(
      "PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF; PRAGMA cache_size=-4096; CREATE TABLE sections(identity TEXT PRIMARY KEY,ordinal INTEGER UNIQUE NOT NULL,value TEXT NOT NULL) WITHOUT ROWID; CREATE TABLE rows(ordinal INTEGER PRIMARY KEY,identity TEXT UNIQUE NOT NULL,value TEXT NOT NULL,compact TEXT NOT NULL,seedEnd INTEGER NOT NULL,compactEnd INTEGER NOT NULL); CREATE TABLE outline(ordinal INTEGER PRIMARY KEY,value TEXT NOT NULL); CREATE TABLE palette(value TEXT PRIMARY KEY) WITHOUT ROWID; CREATE TABLE sources(value TEXT PRIMARY KEY) WITHOUT ROWID; BEGIN",
    );
    const captureOutline = createNativeOutlineState(database);
    catalog = await LogicalOutputCatalog.open(store, signal);
    applications = await LogicalOutputCatalog.open(store, signal, { validate: applicationOutputValid });
    const addSection = database.prepare("INSERT INTO sections VALUES(?,?,?)"),
      findSection = database.prepare("SELECT ordinal FROM sections WHERE identity=?"),
      addRow = database.prepare("INSERT INTO rows VALUES(?,?,?,?,?,?)"),
      addOutline = database.prepare("INSERT INTO outline(value) VALUES(?)"),
      addPalette = database.prepare("INSERT OR IGNORE INTO palette VALUES(?)"),
      addSource = database.prepare("INSERT OR IGNORE INTO sources VALUES(?)");
    let sectionCount = 0,
      count = 0,
      seedBytes = 0,
      compactBytes = 0,
      outlineRowsStreamed = 0;
    const evidence = { contexts: 0, errors: false, code: false, diagram: false };
    const outlineSources = [];
    const stageOutline = async (source) => {
      if (typeof renderOutlineEntries === "function") {
        const state = await captureOutline(source.navigation.metadata.sections, signal);
        for await (const row of renderOutlineEntries(source.navigation, state)) {
          signal?.throwIfAborted();
          addOutline.run(JSON.stringify(row));
          outlineRowsStreamed++;
          if (!(outlineRowsStreamed % 256)) await yieldIO();
        }
        onWork?.({ logicalCompositionOutlineRowsStreamed: outlineRowsStreamed });
      } else {
        const html = await renderOutline(source.navigation),
          nav = /<nav\b[^>]*data-reader-outline[^>]*>([\s\S]*?)<\/nav>/u.exec(html),
          metadata = /<script\b(?=[^>]*\bid="reader-navigation")[^>]*>([^<]*)<\/script>/u.exec(html);
        if (!nav || !metadata) throw Error("Composed source lost its native outline");
        for (const row of serializedOutlineEntries(nav[1], metadata[1])) addOutline.run(JSON.stringify(row));
      }
    };
    const document = await storeLogicalDocumentSources({
      sources,
      store,
      session,
      implementation,
      analysisKey,
      coordinateVersion,
      rootIdentity,
      contributionProducts,
      nativeSource,
      unitViewFactory,
      getUnitViewFactory,
      previous: previous?.document,
      page: searchRelative,
      title,
      includeInSite,
      ordinary,
      signal,
      onWork,
      onSource: async (source, _signal, access) => {
        const nativeUnit = access.nativeUnit;
        if (nativeUnit)
          access.nativeUnit = (node) => {
            const unit = nativeUnit(node);
            // The native reader uses null for an unplaced unit. Placement
            // factories accept an omitted optional argument for that same
            // case; preserve every actual placement unchanged.
            return unit?.webPlacement === null ? { ...unit, webPlacement: undefined } : unit;
          };
        const applicationRows = logicalRangeRefValid(source.applicationOutputs)
          ? applicationOutputEntries(store, source.applicationOutputs, signal)
          : Object.entries(source.applicationOutputs ?? {});
        for await (const [file, body] of applicationRows) {
          signal?.throwIfAborted();
          if (applications.get(file) === body) continue;
          if (!(await store.has(body)))
            throw Error("Composed source application resource unavailable: " + file);
          applications.includeOutput(file, body);
        }
        if (
          !source.navigation ||
          (typeof renderOutlineEntries !== "function" && typeof renderOutline !== "function")
        )
          throw Error("Composed page needs the source producer's native navigation metadata");
        if (contributionProducts) outlineSources.push(source.navigation);
        else await stageOutline(source);
        const current = access.evidence;
        evidence.contexts += current.contexts;
        for (const key of ["errors", "code", "diagram"]) evidence[key] ||= current[key];
      },
      onPalette: (rules) => {
        for (const rule of rules) addPalette.run(rule);
      },
      onProjection: (_placement, projection) => {
        const sections = projection.sections.map((section) => {
          const key = searchSectionIdentity(section),
            previous = findSection.get(key);
          if (previous) return previous.ordinal;
          const ordinal = sectionCount++;
          addSection.run(key, ordinal, JSON.stringify(section));
          return ordinal;
        });
        for (const input of projection.b) {
          signal?.throwIfAborted();
          const row = { ...input, s: sections[input.s] },
            compact = canonical(compactSearchBlock(row));
          seedBytes += seedTreeRowBytes(row);
          compactBytes += Buffer.byteLength(compact);
          addRow.run(count++, row.id, JSON.stringify(row), compact, seedBytes, compactBytes);
          if (row.source) addSource.run(row.source);
        }
      },
    });
    database.exec("COMMIT");
    // These completed products already own their exact current resource
    // directories. Compose those roots instead of replaying their full rows
    // through another output spool; no previous generation is borrowed here.
    const outputRoots = [document.outputs],
      documentManifest = JSON.parse(await store.get(document.manifest)),
      outlineSourceIdentity = contributionProducts
        ? keyOf(
            "source-logical-outline-input/1",
            rendererIdentity,
            implementation,
            outlineSources,
            memberPresentation ? document.memberOutline : null,
          )
        : null,
      retainedOutline = Boolean(
        contributionProducts &&
        previous?.outlineOutputs &&
        previous.outlineNavigationIdentity &&
        previous.outlineSourceIdentity === outlineSourceIdentity &&
        previous.document?.manifest === document.manifest,
      );
    const bindOutline = async () => {
      if (contributionProducts) for (const navigation of outlineSources) await stageOutline({ navigation });
      if (memberPresentation) {
        // The native ownership directory, rather than a Markdown heading's
        // proximity to a fence, decides which original heads are inspectable.
        const directory = documentManifest.sourceMembers;
        // A prose-only source in a mixed inspection has an explicitly empty
        // inventory. Keep its body without promoting unrelated headings.
        if (!directory && document.memberCount !== 0)
          throw Error("Member presentation needs native member ownership");
        database.exec("CREATE TABLE member_outline(identity TEXT PRIMARY KEY) WITHOUT ROWID; BEGIN");
        const insert = database.prepare("INSERT OR IGNORE INTO member_outline VALUES(?)");
        let members = 0;
        const rows = directory
          ? logicalRangeRows(
              contributionProducts ? document.memberOutline : directory.root,
              (ref) => readStoredLogicalRange(store, ref, signal),
              { signal },
            )
          : [];
        for await (const { value } of rows) {
          signal?.throwIfAborted();
          for (const id of contributionProducts ? [value] : value.outline) insert.run(id);
          if (!(++members % 256)) await yieldIO();
        }
        database.exec("COMMIT");
        const before = Number(database.prepare("SELECT count(*) AS count FROM outline").get().count);
        database.exec(
          "DELETE FROM outline WHERE json_extract(value,'$.section.id') NOT IN (SELECT identity FROM member_outline)",
        );
        onWork?.({
          logicalCompositionNonmemberOutlineRows:
            before - Number(database.prepare("SELECT count(*) AS count FROM outline").get().count),
        });
      }
      const native = logicalNativeDocumentReader({ store, manifest: documentManifest, signal }),
        rows = database.prepare("SELECT ordinal,value FROM outline WHERE ordinal>? ORDER BY ordinal LIMIT 8"),
        update = database.prepare("UPDATE outline SET value=? WHERE ordinal=?"),
        identity = createHash("sha256");
      try {
        let after = -1;
        for (;;) {
          const batch = rows.all(after);
          if (!batch.length) break;
          const entries = batch.map(({ value }) => JSON.parse(value)),
            targets = entries.map(({ section }) => logicalNodeAddress("id", section.id)),
            addresses = entries.map(({ section }) => logicalNodeAddress("id", `${section.id}-body`)),
            references = await native.resolve([...targets, ...addresses]),
            navigation = await native.navigationTargets(
              targets.flatMap((address) => {
                const authority = references.get(address);
                return authority ? [[address, authority]] : [];
              }),
            ),
            bound = await Promise.all(
              entries.map(async (entry, index) => {
                const reference = references.get(addresses[index]),
                  target = navigation.get(targets[index]),
                  current = target ? { ...entry, navigation: target } : entry;
                if (!reference) return { ...current, disclosure: null };
                const body = await native.descriptor(reference),
                  attributes = await native.attributes(body);
                if (
                  !attributes.some(
                    ({ name, value }) => name === "data-section-body" && value === entry.section.id,
                  )
                )
                  throw Error("Native outline disclosure differs from its section");
                return {
                  ...current,
                  disclosure: {
                    key: body.key,
                    initial: attributes.some(({ name }) => name === "hidden"),
                  },
                };
              }),
            );
          for (const [index, entry] of bound.entries()) {
            update.run(JSON.stringify(entry), batch[index].ordinal);
            // Content and local flow anchors are reusable target facts. The
            // document root is bound once below, outside every immutable row.
            identity.update(JSON.stringify([entry.section.id, entry.navigation ?? null, entry.disclosure]));
            identity.update("\0");
          }
          after = batch.at(-1).ordinal;
        }
        return identity.digest("hex");
      } finally {
        native.dispose();
      }
    };
    const outlineNavigationIdentity = retainedOutline
        ? previous.outlineNavigationIdentity
        : await bindOutline(),
      outlineIdentity = contributionProducts
        ? keyOf("source-logical-outline/4", outlineSourceIdentity, outlineNavigationIdentity)
        : null;
    let outline;
    if (contributionProducts && outlineIdentity === previous?.outlineIdentity && previous.outlineOutputs) {
      outline = { manifest: previous.outline, outputs: previous.outlineOutputs };
      onWork?.({ logicalOutlineReused: 1 });
    } else
      outline = await storeLogicalOutlineRows({
        store,
        signal,
        coordinateVersion,
        onWork,
        entries: (async function* () {
          for (const { value } of database.prepare("SELECT value FROM outline ORDER BY ordinal").iterate())
            yield JSON.parse(value);
        })(),
      });
    outline.manifest = { ...outline.manifest, documentRoot: documentManifest.root };
    outputRoots.push(outline.outputs);
    if (documentManifest.sourceMembers?.selections) {
      const projected = await storeSourceOutlineVisibility({
        store,
        session,
        implementation,
        outline: outline.manifest.root,
        selections: documentManifest.sourceMembers.selections,
        signal,
      });
      for (const [key, value] of Object.entries(projected.selections))
        documentManifest.sourceMembers.selections[key].outlineVisibility = value;
      outputRoots.push(projected.outputs);
      document.manifest = await store.put(JSON.stringify(documentManifest));
    }
    if (contributionProducts) {
      const products = async function* () {
        for await (const { value } of logicalRangeRows(
          document.searchProducts,
          (ref) => readStoredLogicalRange(store, ref, signal),
          { signal },
        ))
          yield value;
      };
      const searchStarted = performance.now();
      const search = await storeComposedSearchSeed({
        store,
        manifest: documentManifest,
        outline: outline.manifest,
        sectionRows: retainedOutline
          ? undefined
          : (function* () {
              for (const { value } of database
                .prepare("SELECT value FROM outline ORDER BY ordinal")
                .iterate())
                yield JSON.parse(value).section;
            })(),
        sources: products(),
        session,
        signal,
        previous: previous?.seed,
        previousPolicy: previous?.seedPolicy,
        previousSources: previousOwned ? previous?.document?.searchProducts : undefined,
        previousIndexOutputs: previous?.routerIndexOutputs,
      });
      onWork?.({ logicalCompositionSearchPlacementMs: performance.now() - searchStarted });
      const projection = await storeComposedSearchProjection({
        store,
        parts: products(),
        relative: searchRelative,
        n: /^(\d{2})-/u.exec(path.posix.basename(searchRelative))?.[1] ?? null,
        t: title,
        includeInSite,
        metadataOk: true,
        signal,
      });
      const palette = new Map();
      for (const { value } of database.prepare("SELECT value FROM palette ORDER BY value").iterate())
        palette.set(value, codeTokenClass(value));
      return {
        document,
        outline: outline.manifest,
        outlineIdentity,
        outlineSourceIdentity,
        outlineNavigationIdentity,
        outlineOutputs: outline.outputs,
        palette: await storeLogicalRangeEntries(
          store,
          logicalTextChunks(articlePaletteHtml(palette)),
          signal,
        ),
        seed: search.seed,
        seedPolicy: search.policy,
        ...(search.routerIndexOutputs ? { routerIndexOutputs: search.routerIndexOutputs } : {}),
        projection,
        contentEvidence: evidence,
        applicationOutputs: await applications.finish(),
        outputs: await storeLogicalRangeRoots(
          store,
          [await withoutSourceSearchOutputs(store, outputRoots, signal), search.outputs],
          signal,
        ),
      };
    }
    const sectionRows = database.prepare("SELECT value FROM sections ORDER BY ordinal"),
      rowAt = database.prepare("SELECT * FROM rows WHERE ordinal=?"),
      rowRange = database.prepare(
        "SELECT value,compact FROM rows WHERE ordinal>=? AND ordinal<? ORDER BY ordinal",
      );
    const rangeBytes = (field, from, to) =>
      (to ? rowAt.get(to - 1)[field] : 0) - (from ? rowAt.get(from - 1)[field] : 0);
    const publish = async (value, publicSeed = false) => {
      signal?.throwIfAborted();
      const bytes = publicSeed
          ? wrapPayload(gzipSync(Buffer.from(JSON.stringify(value).replaceAll("<", "\\u003c")), { level: 6 }))
          : canonical(value),
        body = await store.put(bytes);
      signal?.throwIfAborted();
      if (publicSeed) catalog.includeOutput(seedTreeFile(body), body);
      return body;
    };
    const compactTree = async (from, to) => {
      if (from === to) return null;
      const rows = to - from;
      if (rows === 1 || (rows <= 128 && rangeBytes("compactEnd", from, to) <= 128 * 1024))
        return {
          body: await publish({
            version: 1,
            kind: "search-record-leaf",
            rows: [...rowRange.iterate(from, to)].map(({ compact }) => JSON.parse(compact)),
          }),
          count: rows,
        };
      const middle = from + Math.floor(rows / 2),
        left = await compactTree(from, middle),
        right = await compactTree(middle + 1, to);
      return {
        body: await publish({
          version: 1,
          kind: "search-record-node",
          left,
          row: JSON.parse(rowAt.get(middle).compact),
          right,
        }),
        count: rows,
      };
    };
    const sections = async function* (canonicalRows) {
      yield "[";
      let ordinal = 0;
      for (const { value } of sectionRows.iterate()) {
        signal?.throwIfAborted();
        if (ordinal++) yield ",";
        yield canonicalRows ? canonical(JSON.parse(value)) : value.replaceAll("<", "\\u003c");
        if (!(ordinal % 256)) await yieldIO();
      }
      yield "]";
    };
    const root = await compactTree(0, count),
      sectionHash = createHash("sha256"),
      projectionRecord = {
        format: 2,
        relative: page,
        n: /^(\d{2})-/u.exec(path.posix.basename(page))?.[1] ?? null,
        t: title,
        includeInSite,
        metadataOk: true,
        sections: null,
        count,
        root,
      },
      projectionParts = async function* () {
        yield "{";
        let first = true;
        for (const key of Object.keys(projectionRecord).sort()) {
          if (!first) yield ",";
          first = false;
          yield JSON.stringify(key) + ":";
          if (key === "sections")
            for await (const part of sections(true)) {
              sectionHash.update(part);
              yield part;
            }
          else yield canonical(projectionRecord[key]);
        }
        yield "}";
      },
      projectionBody = await store.putChunks(utf8Chunks(projectionParts(), signal), { signal });
    let seed;
    if (count) {
      const seedTree = async (from, to) => {
        const rows = to - from,
          bytes = rangeBytes("seedEnd", from, to);
        if (rows === 1 || (rows <= SEARCH_SEED_TREE_ROWS && bytes <= SEARCH_SEED_TREE_BYTES))
          return {
            body: await publish(
              {
                version: 1,
                kind: "page-search-seed-rows",
                from,
                count: rows,
                rows: [...rowRange.iterate(from, to)].map(({ value }) => JSON.parse(value)),
              },
              true,
            ),
            count: rows,
            bytes,
            height: 0,
          };
        const middle = from + Math.floor(rows / 2),
          children = [await seedTree(from, middle), await seedTree(middle, to)];
        return {
          body: await publish(
            { version: 1, kind: "page-search-seed-branch", from, count: rows, children },
            true,
          ),
          count: rows,
          bytes,
          height: 1 + Math.max(...children.map((child) => child.height)),
        };
      };
      let metadataSeedBytes = 0;
      const metadataParts = async function* () {
          yield '{"version":1,"kind":"page-search-seed-metadata","seed":';
          const seedParts = async function* () {
            yield '{"v":2,"projection":' + SEARCH_PROJECTION_VERSION + ',"sections":';
            yield* sections(false);
            yield "}";
          };
          for await (const part of seedParts()) {
            metadataSeedBytes += Buffer.byteLength(part);
            yield part;
          }
          yield "}";
        },
        metadata = await storeStreamedPayload(store, utf8Chunks(metadataParts(), signal), signal),
        root = await seedTree(0, count),
        bytes = metadataSeedBytes - 1 + Buffer.byteLength(',"b":[') + root.bytes + Math.max(0, count - 1) + 2,
        header = checkSeedTree({
          version: 1,
          kind: "page-search-seed-tree",
          metadata,
          projection: SEARCH_PROJECTION_VERSION,
          count,
          bytes,
          root,
          sections: sectionHash.digest("hex"),
        });
      catalog.includeOutput(seedTreeFile(metadata), metadata);
      const body = await publish(header, true);
      seed = { body, file: seedTreeFile(body), bytes, encoding: SEARCH_SEED_TREE_ENCODING };
    } else
      seed = {
        inline: {
          v: 2,
          projection: SEARCH_PROJECTION_VERSION,
          sections: [...sectionRows.iterate()].map(({ value }) => JSON.parse(value)),
          b: [],
        },
      };
    const palette = new Map();
    for (const { value } of database.prepare("SELECT value FROM palette ORDER BY value").iterate())
      palette.set(value, codeTokenClass(value));
    const paletteRoot = await storeLogicalRangeEntries(
      store,
      logicalTextChunks(articlePaletteHtml(palette)),
      signal,
    );
    onWork?.({ compositionPageSearchRows: count, compositionPageSearchSections: sectionCount });
    return {
      document,
      outline: outline.manifest,
      palette: paletteRoot,
      seed,
      projection: {
        relative: page,
        body: projectionBody,
        storage: 2,
        title: count ? title : null,
        indexed: Boolean(count),
        blockCount: count,
        sources: [...database.prepare("SELECT value FROM sources ORDER BY value").iterate()].map(
          ({ value }) => value,
        ),
      },
      contentEvidence: evidence,
      applicationOutputs: await applications.finish(),
      outputs: await storeLogicalRangeRoots(store, [...outputRoots, await catalog.finish()], signal),
    };
  } finally {
    try {
      await catalog?.dispose();
    } finally {
      try {
        await applications?.dispose();
      } finally {
        try {
          database?.close();
        } finally {
          await rm(temporary, { recursive: true, force: true });
        }
      }
    }
  }
}
