import { setImmediate as yieldIO } from "node:timers/promises";
import { Html5SourceTree } from "../../document/syntax/html5-source-tree.mjs";
import { logicalTextChunks } from "../storage/logical-range-writer.mjs";
import { logicalSourceContributions, logicalSourceBoundary } from "./logical-source-contributions.mjs";
import {
  articleUnitLocationValid,
  articleLiteralBoundaryValid,
} from "../../article/article-source-boundary.mjs";
import { projectArticleSearchRecords, nativeSearchFoldDependencies } from "./logical-source-search.mjs";
import { searchObservations, searchFoldDependencies } from "../../../src/shared/search/search-projection.mjs";
import { searchMetadata } from "../../../scripts/search/search-metadata.mjs";
import { htmlSearchAdapter } from "../../../scripts/search/search-html-adapter.mjs";
import { keyOf } from "../../storage/content-identity.mjs";
import { searchOccurrenceScope } from "../../article/search/article-search-input.mjs";
import { scopedSearchOwnerId, scopedSearchSegmentId } from "../../../src/shared/search/search-owner-id.mjs";
import { logicalLiteralContributions } from "../composition/logical-literal-contributions.mjs";
import { compileDocumentPlacement } from "../../document/page/document-web-fields.mjs";

const attr = (node, name) => node.attrs?.find((field) => field.name === name)?.value,
  OPEN = '<article class="content">';

/** Consume a current source through a callback. The global literal HTML5 shell
 * is stored through the original parser in an operation-owned SQL tree. Its
 * active path and current contribution stay live, rather than a completed DOM
 * or prepared delivery/search tree. This is not a wire-restorable plan. */
export async function captureLogicalNativeSource(prepare, options, operation) {
  return prepare(async (contributions) => {
    const source = logicalSourceContributions(contributions),
      { database } = source,
      { signal } = options;
    database.exec(
      "CREATE TABLE source_slots(ordinal INTEGER PRIMARY KEY,from_html INTEGER NOT NULL,to_html INTEGER NOT NULL,seen INTEGER NOT NULL DEFAULT 0,node INTEGER); CREATE INDEX source_slot_node ON source_slots(node); CREATE TABLE source_occurrences(from_html INTEGER PRIMARY KEY,to_html INTEGER NOT NULL,occurrence TEXT NOT NULL,offset INTEGER NOT NULL); CREATE TABLE source_owners(node INTEGER PRIMARY KEY,value TEXT NOT NULL,ordinal INTEGER); CREATE TABLE source_groups(ordinal INTEGER PRIMARY KEY,unit INTEGER,value TEXT NOT NULL); CREATE TABLE source_sections(ordinal INTEGER PRIMARY KEY,identity TEXT UNIQUE NOT NULL,value TEXT NOT NULL)",
    );
    const addSlot = database.prepare("INSERT INTO source_slots(ordinal,from_html,to_html) VALUES(?,?,?)"),
      addOccurrence = database.prepare("INSERT INTO source_occurrences VALUES(?,?,?,?)"),
      occurrenceAt = database.prepare(
        "SELECT * FROM source_occurrences WHERE from_html<=? ORDER BY from_html DESC LIMIT 1",
      ),
      slotAt = database.prepare("SELECT * FROM source_slots WHERE ordinal=?"),
      mark = database.prepare("UPDATE source_slots SET seen=1,node=? WHERE ordinal=?"),
      findSlot = database.prepare("SELECT ordinal FROM source_slots WHERE node=?"),
      addOwner = database.prepare("INSERT OR REPLACE INTO source_owners(node,value) VALUES(?,?)"),
      ownerOrder = database.prepare("UPDATE source_owners SET ordinal=? WHERE node=?"),
      getOwner = database.prepare("SELECT value FROM source_owners WHERE node=?"),
      addGroup = database.prepare("INSERT INTO source_groups(unit,value) VALUES(?,?)"),
      addSection = database.prepare("INSERT INTO source_sections VALUES(?,?,?)"),
      findSection = database.prepare("SELECT ordinal FROM source_sections WHERE identity=?"),
      getIdentity = database.prepare("SELECT identity FROM source_sections WHERE ordinal=?"),
      getSection = database.prepare("SELECT value FROM source_sections WHERE ordinal=?");
    // The derivation database is private to this source operation. Keep tree
    // mutations in one transaction; no writer waits on another source here.
    database.exec("BEGIN");
    let offset = OPEN.length;
    const shell = new Html5SourceTree(database, signal);
    shell.write(OPEN);
    for (const part of source.parts()) {
      signal?.throwIfAborted();
      const text =
        part.kind === "literal"
          ? part.html
          : `<${part.header.tagName} data-compiler-unit="${part.ordinal}"></${part.header.tagName}>`;
      if (part.kind === "unit") addSlot.run(part.ordinal, offset, offset + text.length);
      else
        for (const range of part.sourceOccurrences?.ranges ?? [])
          addOccurrence.run(offset + range.from, offset + range.to, range.occurrence, range.offset);
      for (const chunk of logicalTextChunks(text)) {
        shell.write(chunk);
        await yieldIO();
        signal?.throwIfAborted();
      }
      offset += text.length;
    }
    shell.write("</article>", true);
    offset += "</article>".length;
    const tree = shell.finish(),
      article = tree.childNodes[0];
    if (
      tree.childNodes.length !== 1 ||
      article?.tagName !== "article" ||
      article.sourceCodeLocation?.endOffset !== offset
    )
      throw logicalSourceBoundary();
    const pending = [[article][Symbol.iterator]()];
    let inspected = 0;
    while (pending.length) {
      signal?.throwIfAborted();
      const next = pending.at(-1).next();
      if (next.done) {
        pending.pop();
        continue;
      }
      if (!(++inspected % 512)) {
        await yieldIO();
        signal?.throwIfAborted();
      }
      const node = next.value,
        marker = attr(node, "data-compiler-unit");
      if (marker !== undefined) {
        const ordinal = Number(marker),
          row = slotAt.get(ordinal);
        if (
          !row ||
          row.seen ||
          !articleUnitLocationValid(node, { from: row.from_html, to: row.to_html }, tree)
        )
          throw logicalSourceBoundary();
        const part = source.at(ordinal);
        if (part?.kind !== "unit") throw logicalSourceBoundary();
        mark.run(shell.id(node), ordinal);
        continue;
      }
      if (!articleLiteralBoundaryValid(node)) throw logicalSourceBoundary();
      pending.push((node.childNodes ?? [])[Symbol.iterator]());
    }
    const slotOf = (node) => {
      const id = shell.id(node);
      return id === undefined ? undefined : findSlot.get(id)?.ordinal;
    };
    const literalOccurrence = (node) => {
      const start = node.sourceCodeLocation?.startOffset;
      if (start === undefined) return null;
      const range = occurrenceAt.get(start);
      return range && start < range.to_html
        ? { occurrence: range.occurrence, offset: range.offset, local: start - range.from_html }
        : null;
    };
    const literalScope = (node) => {
      const occurrence = literalOccurrence(node);
      return occurrence
        ? searchOccurrenceScope(
            "literal:" + keyOf(options.placeContribution?.identity ?? "article", occurrence, node.nodeName),
            0,
          )
        : null;
    };
    const foldDependencies = (first) =>
      nativeSearchFoldDependencies(first, article, (node) => {
        const name = attr(node, "id") ?? attr(node, "data-reader-section") ?? attr(node, "data-section-body"),
          occurrence = literalOccurrence(node);
        return name ? { name, tag: node.nodeName } : occurrence ? { occurrence, tag: node.nodeName } : null;
      });
    const literals = options.contributionProducts
      ? await logicalLiteralContributions({
          database,
          shell,
          products: options.contributionProducts,
          occurrenceAt: literalOccurrence,
          placement: options.placeContribution?.identity,
          reservations: source.reservations,
          addOwner,
          addGroup,
          signal,
        })
      : null;
    if (database.prepare("SELECT 1 FROM source_slots WHERE seen=0 LIMIT 1").get())
      throw logicalSourceBoundary();
    let lastOrdinal = null,
      lastPart = null;
    const partAt = (ordinal) => {
      if (lastOrdinal !== ordinal) {
        lastOrdinal = ordinal;
        lastPart = source.at(ordinal);
      }
      return lastPart;
    };
    let sectionCount = 0,
      ownerCount = 0;
    await (async () => {
      await projectArticleSearchRecords(article, {
        sectionDirectory: {
          intern(section, identity) {
            const row = findSection.get(identity);
            if (row) return row.ordinal;
            const ordinal = sectionCount++;
            addSection.run(ordinal, identity, JSON.stringify(section));
            return ordinal;
          },
          identityAt: (ordinal) => getIdentity.get(ordinal).identity,
          get count() {
            return sectionCount;
          },
        },
        signal,
        compiled: true,
        collisionIds: literals?.reservations ?? source.reservations,
        locators: shell.locators(),
        ...(options.contributionProducts
          ? {
              ownerIdentity: (owner) => {
                const scope = literalScope(owner);
                return scope ? scopedSearchOwnerId(scope, 0) : null;
              },
              segmentIdentity: (owner, first) => {
                const scope = literalScope(owner);
                return scope
                  ? scopedSearchSegmentId(
                      searchOccurrenceScope(scope + ":" + shell.locators().pathOf(first, owner).join("."), 0),
                      0,
                    )
                  : null;
              },
            }
          : {}),
        onWork: options.onWork,
        readContribution(node, context, adapter) {
          const ordinal = slotOf(node);
          if (ordinal === undefined) return literals?.observations(node, context, adapter) ?? null;
          const part = partAt(ordinal),
            view = { ...node, ...part.header, parentNode: node.parentNode, childNodes: [] };
          // Native Web search facts already flatten the unit into heading/text
          // events. Only heading state is needed by surrounding contributions;
          // the complete unit records are projected later from its real proof.
          view.childNodes = part.headings.map((event) => ({
            nodeName: event.tag,
            tagName: event.tag,
            namespaceURI: "http://www.w3.org/1999/xhtml",
            attrs: [
              { name: "id", value: event.id },
              ...(event.visibility ? [{ name: "style", value: "visibility:" + event.visibility }] : []),
            ],
            childNodes: [],
            compiledHeadingText: event.text,
            parentNode: view,
          }));
          let folded = context.parentFolded;
          return {
            events: searchObservations(
              view,
              {
                ...adapter,
                observations: undefined,
                normalize: () => ({ text: "" }),
              },
              {
                ...context,
                onEnd: (state) => {
                  folded = state.folded;
                },
              },
            ),
            get folded() {
              return folded;
            },
          };
        },
        onContribution(node, context) {
          const ordinal = slotOf(node);
          if (ordinal === undefined)
            return literals?.checkpoint(node, { ...context, nativeFolds: foldDependencies(node) }) ?? null;
          if (ordinal !== undefined) {
            const part = partAt(ordinal),
              view = { ...node, ...part.header, parentNode: node.parentNode, childNodes: [] };
            addGroup.run(
              ordinal,
              JSON.stringify({
                ...context,
                folds: searchFoldDependencies(node, article, htmlSearchAdapter),
                nativeFolds: foldDependencies(node),
                metadata: searchMetadata(view, htmlSearchAdapter.attr),
              }),
            );
          }
        },
        onOwner({ owner, id }) {
          const node = shell.id(owner);
          if (node !== undefined) addOwner.run(node, id);
          if (node !== undefined) ownerOrder.run(ownerCount++, node);
          literals?.owner(owner, id);
        },
        onSegment({ record, segment }) {
          record.nativeFolds = foldDependencies(segment.refs.find(Boolean));
          if (literals?.segment(record)) return;
          addGroup.run(null, JSON.stringify(record));
        },
        ...(literals
          ? { onContributionEnd: (node, output, folded) => literals.end(node, output, folded) }
          : {}),
      });
    })();
    lastOrdinal = null;
    lastPart = null;
    // The consumer still derives native coordinate fields in this private
    // source spool. Keep that work in this transaction too; only its finished
    // CAS program is published, and the operation owner disposes the database.
    const access = {
      origin: source.origin,
      article,
      evidence: source.evidence,
      literalOwnership: true,
      literalOccurrence,
      closedLiteral: (node) => literals?.identity(node) ?? null,
      nativeDatabase: database,
      *nativeOwnerRows() {
        for (const row of database
          .prepare("SELECT node,value FROM source_owners ORDER BY ordinal,node")
          .iterate()) {
          const node = shell.view(row.node);
          let closedOwner = node,
            closedLiteral;
          while (closedOwner && !(closedLiteral = literals?.identity(closedOwner)))
            closedOwner = closedOwner.parentNode;
          yield {
            id: row.value,
            occurrence: literalOccurrence(node),
            tag: node.nodeName,
            authored: attr(node, "id") ?? null,
            marked: attr(node, "data-search-owner") !== undefined,
            contribution: closedLiteral?.occurrence ?? null,
          };
        }
      },
      *literalCoordinateFields() {
        for (const part of source.parts()) {
          if (part.kind !== "literal") continue;
          for (const range of part.sourceOccurrences?.ranges ?? []) {
            const html = part.html.slice(range.from, range.to);
            yield {
              occurrence: range.occurrence,
              offset: range.offset,
              units: html.length,
              fields: compileDocumentPlacement(html, { recordTags: false }).fields,
            };
          }
        }
      },
      palette: () => source.palette.keys(),
      collisionIds: () => source.collisionIds(),
      idForOwner: (node) => {
        const id = shell.id(node);
        return id === undefined ? undefined : getOwner.get(id)?.value;
      },
      sectionAt: (ordinal) => JSON.parse(getSection.get(ordinal).value),
      unitDescriptor(ordinal) {
        const placement = source.placement(ordinal);
        if (!placement) throw logicalSourceBoundary();
        // This is placed-source metadata certified by this live callback,
        // not a restored unit delivery/resource capability. The ordinary
        // reader authenticates that capability again before body publication.
        return placement;
      },
      *groups() {
        for (const row of database
          .prepare("SELECT ordinal,unit,value FROM source_groups ORDER BY ordinal")
          .iterate()) {
          signal?.throwIfAborted();
          const value = JSON.parse(row.value);
          if (value.closedLiteral) {
            yield { index: row.ordinal, closedLiteral: value.closedLiteral };
            continue;
          }
          yield row.unit === null
            ? { index: row.ordinal, projected: [value] }
            : { ordinal: row.unit, context: value };
        }
      },
    };
    return operation(access);
  });
}
