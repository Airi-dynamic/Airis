import { LogicalOutputCatalog } from "./storage/logical-output-catalog.mjs";
import { gzipSync, gunzipSync } from "node:zlib";
import { digest, canonical } from "../storage/content-identity.mjs";
import {
  logicalSourceAttributes,
  logicalSourceChildren,
  logicalLiteralFormattingView,
  logicalLiteralFormattingRoot,
} from "./logical-formatting-fields.mjs";
import { LogicalRangeWriter, logicalTextChunks } from "./storage/logical-range-writer.mjs";
import { LogicalAddressWriter } from "./composition/logical-addresses.mjs";
import { logicalAddressFile } from "../../src/shared/logical/logical-addresses.mjs";
import { wrapPayload, unwrapPayload } from "../../scripts/page/payload-script.mjs";
import { logicalNodeAddress } from "../../src/shared/logical/logical-document.mjs";
import { logicalStructureKind } from "../../src/shared/logical/logical-structure-policy.mjs";
import { diagramLogicalAddress } from "../../src/shared/figures/diagram-records.mjs";
import {
  shardEstimatedHeight,
  shardPlaceholderAttributes,
} from "../../src/shared/wire/shard-placeholder.mjs";
import { storeRangePositions } from "./storage/logical-range-positions.mjs";
import { storeLogicalRangeRoots } from "./storage/logical-range-store.mjs";
import { readingLayoutExcluded } from "../../render/reader/reading-presentation.mjs";

const attr = (node, name) => node.attrs?.find((row) => row.name === name)?.value;
const keyFor = (...identity) => digest(canonical(identity));

async function closeLogicalIterators(stack) {
  const closed = await Promise.allSettled(
    stack.map((frame) => Promise.resolve().then(() => frame.iterator?.return?.())),
  );
  const failure = closed.find((row) => row.status === "rejected");
  if (failure) throw failure.reason;
}

/** The accepted tree and a native placement cursor share one exporter. A
 * producer may supply asynchronous children; only its current unit and the
 * construction frontier are retained here, not an array of the whole book.
 * Native programs carry their completed node policy. Raw-tree callers supply
 * their lowering policy, so native export does not depend on lowering again. */
export async function writeLogicalDocumentTree({
  article,
  literalEdits = [],
  unitFor,
  nodeIdentity,
  nodeAliases,
  nodeAddresses,
  nodeBodyScope,
  nodeObserver,
  expectedShards,
  store,
  signal,
  headings,
  onWork,
  coordinateVersion = 1,
  rootIdentity,
  subtree,
  graftFor,
  onGraft,
  composeGraftIndexes,
  previousGrafts,
  nativeView,
  nativeViewFor,
  prepareUnitView,
  nodePolicy,
}) {
  if (!subtree && article?.tagName !== "article")
    throw Error("Logical document lost its accepted article boundary");
  let nodes = 0,
    rangePages = 0,
    rangeBytes = 0,
    flowOrdinal = 0,
    contentOrdinal = 0,
    layoutOrdinal = 0,
    preorder = 0,
    structureReads = 0,
    structureBytes = 0,
    nativeText = true,
    firstReadingKey = null,
    firstReadingComponent = false;
  const stack = [],
    pending = new Map(),
    catalog = await LogicalOutputCatalog.open(store, signal);
  const positionAnchors = coordinateVersion === 2;
  if (positionAnchors)
    catalog.database.exec(
      "CREATE TABLE flow_anchors(key TEXT PRIMARY KEY,ordinal INTEGER NOT NULL) WITHOUT ROWID; CREATE TABLE shard_anchors(key TEXT PRIMARY KEY,ordinal INTEGER NOT NULL) WITHOUT ROWID",
    );
  const addFlowAnchor = positionAnchors && catalog.database.prepare("INSERT INTO flow_anchors VALUES(?,?)"),
    addShardAnchor = positionAnchors && catalog.database.prepare("INSERT INTO shard_anchors VALUES(?,?)"),
    addressValue = (reference, from) => (positionAnchors ? reference : [reference, from]);
  let pendingBytes = 0,
    rootPayload;
  const emit = (bytes, hash) => {
    const file = logicalAddressFile(hash);
    if (!catalog.has(hash) && !pending.has(hash)) {
      pending.set(hash, bytes);
      pendingBytes += bytes.length;
    }
    rangePages++;
    rangeBytes += bytes.length;
    return file;
  };
  const drain = async (force = false) => {
    signal?.throwIfAborted();
    if (!force && pendingBytes < 1024 ** 2) return;
    // The page frontier and one fixed publication batch own bytes. Completed
    // pages remain ordinary CAS references in the existing output closure.
    while (pending.size) {
      signal?.throwIfAborted();
      const batch = [];
      for (const entry of pending) {
        batch.push(entry);
        if (batch.length === 8) break;
      }
      await Promise.all(
        batch.map(async ([hash, bytes]) => {
          if ((await store.put(bytes)) !== hash) throw Error("Logical page publication changed");
          catalog.include(hash);
          pending.delete(hash);
          pendingBytes -= bytes.length;
        }),
      );
    }
  };
  const text = async (value) => {
    const writer = new LogicalRangeWriter(emit, { inlineBytes: 4096 });
    for (const chunk of logicalTextChunks(value)) {
      writer.append(chunk, chunk.length);
      await drain();
    }
    return writer.finish();
  };
  // Context recipes are shared by adjacent copy units and contain only native
  // ancestor shells. They are produced with the logical tree, never inferred
  // by repeatedly searching delivered HTML in the browser.
  const textContext = async (at) => {
    if (at < 0) return subtree?.textContext ?? null;
    const frame = stack[at];
    if (frame.textContext) return frame.textContext;
    const source = frame.source;
    if (!source.tagName && source.logicalKind !== "shard") return textContext(at - 1);
    const parent = await textContext(at - 1);
    const attributes =
      source.logicalKind === "shard"
        ? [
            { name: "id", value: source.part.id },
            { name: "class", value: "content-shard" },
            { name: "style", value: "min-height:0" },
          ]
        : frame.view
          ? (source.attrs ?? [])
          : logicalSourceAttributes(source, literalEdits);
    return (frame.textContext = await text(
      JSON.stringify({
        key: frame.key,
        ...(positionAnchors && source.logicalKind === "shard" ? { type: "shard" } : {}),
        tag: source.tagName ?? "div",
        ...(source.namespaceURI ? { namespace: source.namespaceURI } : {}),
        attributes,
        parent,
      }),
    ));
  };
  const rows = (values) => {
    const writer = new LogicalRangeWriter(emit, { inlineBytes: 4096 });
    for (const value of values) writer.append(value);
    return writer.finish();
  };
  const bodyRows = [];
  let bodyBytes = 0,
    bodyScope,
    bodyDataPages = 0,
    bodyDataBytes = 0;
  const flushBodies = async () => {
    if (!bodyRows.length) return;
    const writer = new LogicalRangeWriter((bytes, hash) => {
      bodyDataPages++;
      bodyDataBytes += bytes.length;
      return emit(bytes, hash);
    });
    for (const row of bodyRows) writer.append(row.wire);
    const reference = writer.finish();
    for (const [slot, row] of bodyRows.entries())
      await bodies.append(row.hash, [reference.digest, slot, reference.count]);
    bodyRows.length = 0;
    bodyBytes = 0;
  };
  const publish = async (value, scope) => {
    if (scope !== bodyScope) {
      await flushBodies();
      bodyScope = scope;
    }
    const wire = JSON.stringify({ version: 1, kind: "logical-node", ...value });
    // Page neighbouring descriptors in their actual traversal order. The
    // radix index contains only a fixed-size page/slot/count location.
    const rowBytes = Buffer.byteLength(JSON.stringify({ value: wire, extent: 1 }));
    // Packed nodes are authenticated by the body directory and its range page.
    // Their identity does not require a second, discarded compressed payload.
    // Only standalone nodes (including the backwards-readable root) use the
    // compressed resource's address as their identity.
    const bytes =
      rowBytes > 32768 || value.parent === null || value.key === subtree?.key
        ? wrapPayload(gzipSync(Buffer.from(wire), { level: 6, mtime: 0 }))
        : null;
    const hash = digest(bytes ?? wire);
    if (rowBytes > 32768) {
      emit(bytes, hash);
      await bodies.append(hash, hash);
    } else {
      if (bodyRows.length >= 32 || bodyBytes + rowBytes > 32768) await flushBodies();
      bodyRows.push({ hash, wire });
      bodyBytes += rowBytes;
    }
    // The root retains its ordinary standalone address for older compiler
    // readers. Other bodies share bounded, authenticated radix pages.
    if (value.parent === null || value.key === subtree?.key) rootPayload = bytes;
    nodes++;
    return hash;
  };
  const aliasRows = async (aliases) => {
    const writer = new LogicalRangeWriter(emit, { inlineBytes: 4096 });
    for (const alias of aliases) writer.append(await text(alias));
    return writer.finish();
  };
  const publishIndexPage = (bytes, hash) => {
    // IndexTree already wrote and authenticated these immutable pages.
    const file = logicalAddressFile(hash);
    catalog.include(hash);
    rangePages++;
    rangeBytes += bytes.length;
    return file;
  };
  const addresses = new LogicalAddressWriter({
    store,
    emit: publishIndexPage,
    signal,
    kind: positionAnchors ? "reference" : "location",
    onWork,
  });
  const bodies = new LogicalAddressWriter({
    store,
    emit: publishIndexPage,
    signal,
    kind: "node",
    onWork: (value) =>
      onWork?.({
        logicalBodyRecords: value.logicalAddressRecords,
        logicalBodyPages: value.logicalAddressPages,
        logicalBodyBytes: value.logicalAddressBytes,
      }),
  });
  const shardPositions = new LogicalAddressWriter({
    store,
    emit: publishIndexPage,
    signal,
    kind: "ordinal",
  });
  try {
    const grafts = [],
      mountGroups = [],
      deliveries = new WeakMap(),
      flow = new LogicalRangeWriter(emit, { inlineBytes: 4096 }),
      content = new LogicalRangeWriter(emit, { inlineBytes: 4096 }),
      layout = new LogicalRangeWriter(emit, { inlineBytes: 4096 }),
      textLayout = new LogicalRangeWriter(emit, { inlineBytes: 4096 }),
      geometry = new LogicalRangeWriter(emit, { inlineBytes: 4096 });
    const push = async (source, parent, slot, view = null) => {
      const outer = stack.at(-1);
      if (
        graftFor &&
        positionAnchors &&
        !view &&
        outer &&
        !outer.textRecipe &&
        !outer.diagramFrame &&
        !outer.layoutCovered &&
        !outer.layoutRoot &&
        !outer.readingCovered &&
        !outer.readingRoot
      ) {
        const key = nodeIdentity?.(source);
        if (key) {
          const textContextReference = await textContext(stack.length - 1);
          const context = {
            structure: outer.structure ?? null,
            layoutIgnored: Boolean(outer.layoutIgnored),
            observed: outer.observed ?? null,
            bodyScope: outer.bodyScope ?? null,
          };
          const product = await graftFor(source, {
            key,
            parent,
            textContext: textContextReference,
            context,
          });
          if (product) {
            const manifest = JSON.parse(await store.get(product.manifest)),
              value = JSON.parse(gunzipSync(unwrapPayload(await store.get(manifest.root))));
            if (manifest.version !== 2 || value.key !== key || value.parent !== parent)
              throw Error("Closed logical contribution has a different native placement");
            await flushBodies();
            await onGraft(product, { key, from: flowOrdinal, count: manifest.flow.count });
            grafts.push({ key, manifest });
            if (product.mountGroups) mountGroups.push(product.mountGroups);
            if (firstReadingKey === null) {
              firstReadingKey = product.subtree.firstReadingKey ?? null;
              firstReadingComponent = product.subtree.firstReadingComponent === true;
            }
            flow.appendRange(manifest.flow);
            layout.appendRange(manifest.layout);
            textLayout.appendRange(manifest.textLayout);
            content.appendRange(manifest.content);
            outer.geometry.appendRange(manifest.geometry);
            outer.children.append(
              { node: value.children.count ? manifest.root : value, key },
              manifest.flow.count,
            );
            outer.shards += manifest.shards;
            outer.textUnits += product.subtree.textUnits;
            outer.layoutTextUnits += product.subtree.layoutTextUnits;
            if (product.subtree.firstLayout)
              outer.firstLayout ??= {
                from: flowOrdinal + product.subtree.firstLayout.from,
                to: flowOrdinal + product.subtree.firstLayout.to,
              };
            await nodeObserver?.graft?.({
              key,
              from: flowOrdinal,
              layoutFrom: layoutOrdinal,
              manifest,
              product,
            });
            flowOrdinal += manifest.flow.count;
            contentOrdinal += manifest.shards;
            layoutOrdinal += manifest.layout.count;
            nodes += manifest.nodes;
            nativeText &&= manifest.nativeText === 1;
            return;
          }
        }
      }
      const placed = view ? null : await unitFor(source),
        ordinal = placed?.ordinal ?? null,
        scope = placed?.scope ?? null,
        named =
          attr(source, "id") ?? attr(source, "data-reader-section") ?? attr(source, "data-section-body"),
        key =
          (!stack.length ? (subtree?.key ?? rootIdentity) : undefined) ??
          nodeIdentity?.(source) ??
          view?.identity?.(source) ??
          (placed
            ? keyFor("unit", scope ?? [parent, slot])
            : named
              ? keyFor("named", named, source.tagName)
              : keyFor("child", parent, slot)),
        extraAliases = nodeAliases?.(source) ?? [],
        extraAddresses = nodeAddresses?.(source, key) ?? [],
        frame = {
          source: null,
          order: preorder++,
          parent,
          key,
          slot,
          ordinal,
          placed,
          scope,
          bodyScope:
            nodeBodyScope?.(source) ?? stack.at(-1)?.bodyScope ?? subtree?.context?.bodyScope ?? null,
          aliases: extraAliases.slice(),
          addresses: extraAddresses.slice(),
          child: 0,
          children: new LogicalRangeWriter(emit, { inlineBytes: 4096 }),
          shards: 0,
          from: flowOrdinal,
        };
      if (
        !/^[a-f0-9]{64}$/u.test(key) ||
        !Array.isArray(extraAliases) ||
        extraAliases.some((alias) => typeof alias !== "string" || !alias) ||
        !Array.isArray(extraAddresses) ||
        extraAddresses.some((address) => typeof address !== "string" || !address)
      )
        throw Error("Invalid logical source identity or aliases");
      const offeredView = !view && !placed && (await nativeViewFor?.(source));
      if (placed?.nativeView || offeredView || (!stack.length && nativeView)) {
        view = placed?.nativeView ?? offeredView ?? nativeView;
        source = view.root;
        nativeText &&= view.nativeText;
      } else if (placed) {
        const { unit } = placed;
        if (!unit.delivery) throw Error("Logical unit has no authenticated delivery");
        nativeText &&= unit.value.nativeText === true;
        view = await prepareUnitView(placed, (bytes) => {
          structureReads++;
          structureBytes += bytes;
        });
        source = view.root;
      }
      const sourceStructure = logicalStructureKind(
        (name) => attr(source, name),
        stack.at(-1)?.structure ?? subtree?.context?.structure ?? null,
      );
      if (!view && logicalLiteralFormattingRoot(source)) {
        view = await logicalLiteralFormattingView(source, literalEdits, sourceStructure, signal);
        if (view) source = view.root;
      }
      const parentFrame = stack.at(-1) ?? subtree?.context,
        policy = view?.policy?.(source) ?? nodePolicy(source, parentFrame);
      if (!view && !policy.nativeText) nativeText = false;
      frame.source = source;
      frame.view = view;
      frame.bodyBoundary = Boolean(placed || policy.bodyBoundary);
      if (frame.bodyBoundary) await flushBodies();
      if (source.logicalKind === "shard") {
        catalog.include(source.part.body);
        const { owners, id, ordinal, edits, ...delivery } = source.part;
        frame.delivery = await text(JSON.stringify(delivery));
        deliveries.set(source.part, frame.delivery);
      }
      // A layout record owns a complete inline formatting context. A transport
      // shell does not make all its paragraphs one indivisible layout record.
      // Context/Section ancestors remain structural paths shared by the window.
      frame.structure = policy.structure;
      frame.diagram = policy.diagramRoot ? key : parentFrame?.diagram;
      frame.diagramFrame = frame.diagram === key ? frame : parentFrame?.diagramFrame;
      if (frame.diagram === key) {
        frame.componentHoles = [];
        frame.diagramRecords = { node: 0, group: 0, label: 0, edge: 0 };
      } else if (frame.diagramFrame && policy.diagramLayer) frame.diagramFrame.componentHoles.push(key);
      frame.presentation = policy.presentation;
      frame.layoutCovered = policy.layoutCovered;
      frame.layoutRoot = policy.layoutRoot;
      // Complete copy units share one sequential DOM recipe. The existing
      // postorder traversal feeds bounded pages; no second tree traversal or
      // resident serialization of a component/document is needed.
      frame.textRecipe =
        parentFrame?.textRecipe ??
        (frame.layoutRoot && source.logicalKind === undefined && source.tagName
          ? new LogicalRangeWriter(emit, { inlineBytes: 4096 })
          : null);
      frame.readingCovered = policy.readingCovered;
      frame.readingRoot = policy.readingRoot;
      frame.layoutIgnored = policy.layoutIgnored;
      // A pruned inline recipe still contains text. Serialized source length
      // is a conservative UTF-16 cost, so a native copy batch cannot silently
      // treat every compact inline subtree as free.
      if (frame.diagramFrame && policy.recordKind) {
        frame.recordKind = policy.recordKind;
        frame.recordOrdinal = frame.diagramFrame.diagramRecords[policy.recordKind]++;
      }
      frame.textUnits = frame.layoutIgnored
        ? 0
        : source.logicalKind === "markup" || source.logicalKind === "slice"
          ? source.to - source.from
          : (source.value?.length ?? 0);
      frame.layoutTextExcluded = readingLayoutExcluded(source);
      frame.layoutTextUnits = frame.layoutTextExcluded ? 0 : (source.logicalTextUnits ?? frame.textUnits);
      frame.layoutTextBreaks = frame.layoutTextExcluded
        ? 0
        : (source.logicalTextBreaks ?? (source.tagName === "br" ? 1 : 0));
      frame.geometry = parentFrame?.geometry ?? geometry;
      if (policy.geometryMask) {
        frame.geometryParent = frame.geometry;
        frame.geometry = new LogicalRangeWriter(emit, { inlineBytes: 4096 });
        frame.geometryHidden = policy.geometryHidden;
      }
      const children = view ? view.children(source) : logicalSourceChildren(source);
      frame.observed = nodeObserver?.enter?.({
        key,
        addresses: frame.addresses,
        parent: parentFrame?.observed,
      });
      frame.iterator = children[Symbol.asyncIterator]?.() ?? children[Symbol.iterator]();
      frame.childrenDone = false;
      stack.push(frame);
    };
    await push(article, subtree?.parent ?? null, 0);
    let root, rootSummary;
    while (stack.length) {
      signal?.throwIfAborted();
      const frame = stack.at(-1),
        { source, key, parent, placed } = frame;
      if (!frame.childrenDone) {
        let next = frame.iterator.next();
        if (next && typeof next.then === "function") next = await next;
        if (!next.done) {
          const slot = frame.child++;
          await push(next.value, key, slot, frame.view);
          continue;
        }
        frame.childrenDone = true;
      }
      let descriptor, aliasesFor;
      if (source.logicalKind === "shard") {
        aliasesFor = () => source.part.owners;
        frame.shards = 1;
        descriptor = {
          type: "shard",
          delivery: frame.delivery,
          children: frame.children.finish(),
          aliases: await aliasRows(aliasesFor()),
        };
      } else if (source.logicalKind === "slice") {
        aliasesFor = () => frame.view.aliases(source);
        descriptor = {
          type: "slice",
          ...(source.tagName
            ? { tag: source.tagName, attributes: await text(JSON.stringify(source.attrs ?? [])) }
            : {}),
          delivery: deliveries.get(source.part),
          slice: { from: source.from - source.part.from, to: source.to - source.part.from },
          children: rows([]),
          aliases: await aliasRows(aliasesFor()),
        };
      } else if (source.logicalKind === "markup") {
        aliasesFor = () => frame.view.aliases(source);
        const fragments = new LogicalRangeWriter(emit, { inlineBytes: 4096 });
        for await (const fragment of frame.view.fragments(source)) {
          fragments.append(await text(fragment));
        }
        descriptor = {
          type: "markup",
          ...(source.tagName
            ? { tag: source.tagName, attributes: await text(JSON.stringify(source.attrs ?? [])) }
            : {}),
          fragments: fragments.finish(),
          children: rows([]),
          aliases: await aliasRows(aliasesFor()),
        };
      } else {
        const attributes = source.tagName
            ? frame.view
              ? source.attrs
              : logicalSourceAttributes(source, literalEdits)
            : [],
          id = attributes.find((row) => row.name === "id")?.value;
        aliasesFor = () => (id ? [id] : []);
        descriptor = {
          type: source.nodeName === "#text" ? "text" : source.nodeName === "#comment" ? "comment" : "element",
          ...(source.tagName
            ? {
                tag: source.tagName,
                namespace: source.namespaceURI,
                attributes: await text(JSON.stringify(attributes)),
              }
            : {}),
          ...(source.value !== undefined || source.data !== undefined
            ? { text: await text(source.value ?? source.data) }
            : {}),
          children: frame.children.finish(),
          aliases: await aliasRows(aliasesFor()),
        };
      }
      if (frame.aliases.length) {
        const aliases = new LogicalRangeWriter(emit, { inlineBytes: 4096 });
        aliases.appendRange(descriptor.aliases);
        for (const alias of frame.aliases) aliases.append(await text(alias));
        descriptor.aliases = aliases.finish();
      }
      const terminal = frame.child === 0;
      const textInstruction = {
        type: descriptor.type,
        key,
        children: frame.child,
        ...Object.fromEntries(
          ["tag", "namespace", "attributes", "text", "fragments", "delivery", "slice"]
            .filter((field) => descriptor[field] !== undefined)
            .map((field) => [field, descriptor[field]]),
        ),
        ...(descriptor.type === "shard"
          ? {
              id: source.part.id,
              ...(!frame.child
                ? {
                    shell: await text(
                      "<div " +
                        shardPlaceholderAttributes({
                          ...source.part,
                          owners: [...aliasesFor(), ...frame.aliases].filter(
                            (alias) => alias !== source.part.id,
                          ),
                        }).join(" ") +
                        "></div>",
                    ),
                  }
                : {}),
            }
          : {}),
      };
      frame.textRecipe?.append(textInstruction);
      if (terminal) flowOrdinal++;
      // Absolute ordinals belong to the range paths. Inserting an earlier unit
      // must not change every later unit's immutable content descriptor.
      const span = { count: flowOrdinal - frame.from };
      const value = {
        version: 1,
        kind: "logical-node",
        key,
        parent,
        ...descriptor,
        ...(frame.layoutRoot ? { layoutRoot: true } : {}),
        ...(frame.presentation ? { presentation: frame.presentation } : {}),
        shards: frame.shards,
        span,
        ...(source.tagName === "li" && attr(source, "data-native-list-item") !== undefined
          ? {
              marker: frame.firstLayout
                ? { from: frame.firstLayout.from - frame.from, to: frame.firstLayout.to - frame.from }
                : { from: 0, to: span.count },
            }
          : {}),
        ...(frame.componentHoles
          ? { component: { kind: "diagram", holes: frame.componentHoles, records: frame.diagramRecords } }
          : {}),
        ...(placed ? { occurrence: placed.unit.occurrence ?? null, scope: frame.scope } : {}),
      };
      const ref = await publish(value, frame.bodyScope);
      if (frame.bodyBoundary) await flushBodies();
      // Publish names while their bounded field pages are still on this
      // construction frontier. Preorder priority preserves DOM's first ID
      // even though completed descriptors arrive in postorder. Absolute flow positions
      // belong to this generation, separately from the reusable node body.
      await addresses.append(logicalNodeAddress("node", key), addressValue(ref, frame.from), frame.order);
      if (positionAnchors) addFlowAnchor.run(logicalNodeAddress("node", key), frame.from);
      if (frame.diagram && (source.logicalKind === undefined || source.logicalTextUnits !== undefined)) {
        if (frame.recordKind)
          await addresses.append(
            diagramLogicalAddress(frame.diagram, frame.recordKind + "-ordinal", String(frame.recordOrdinal)),
            addressValue(ref, frame.from),
            frame.order,
          );
        for (const [kind, attribute] of [
          ["node", "data-dg-node"],
          ["group", "data-dg-group"],
          ["label", "data-dg-edge-label"],
          ["edge", "data-dg-edge-record"],
        ]) {
          const id = attr(source, attribute);
          if (id !== undefined)
            await addresses.append(
              diagramLogicalAddress(frame.diagram, kind, id),
              addressValue(ref, frame.from),
              frame.order,
            );
        }
        for (const name of ["dg-nodes", "dg-groups", "dg-labels", "dg-relations"])
          if ((attr(source, "class") ?? "").split(/\s+/u).includes(name))
            await addresses.append(
              diagramLogicalAddress(frame.diagram, "layer", name),
              addressValue(ref, frame.from),
              frame.order,
            );
      }
      for (const address of frame.addresses)
        await addresses.append(address, addressValue(ref, frame.from), frame.order);
      if (source.logicalKind === "shard") {
        if (positionAnchors) addShardAnchor.run(logicalNodeAddress("node", key), source.part.ordinal);
        else await shardPositions.append(logicalNodeAddress("node", key), source.part.ordinal, frame.order);
        if (!positionAnchors)
          await addresses.append(
            logicalNodeAddress("id", source.part.id),
            addressValue(ref, frame.from),
            frame.order,
          );
      }
      // The live producer still owns these exact alias strings. Revisit its
      // lazy names instead of serializing, hashing, decoding and joining the
      // just-written text pages merely to populate the address index. Readers
      // of published fields keep the usual authenticated range path.
      const addressAliases = function* () {
        yield* aliasesFor();
        yield* frame.aliases;
      };
      for (const alias of addressAliases()) {
        signal?.throwIfAborted();
        if (positionAnchors && source.logicalKind === "shard" && alias === source.part.id) continue;
        // A transport shell still advertises all its owners to legacy search
        // and shard consumers. The native directory addresses the actual
        // paragraph/inline node so a jump need not mount the whole delivery.
        if (source.logicalKind === "shard" && alias !== source.part.id && !frame.aliases.includes(alias))
          continue;
        await addresses.append(logicalNodeAddress("id", alias), addressValue(ref, frame.from), frame.order);
      }
      // The authenticated child/flow range already owns this bounded node.
      // Keep its descriptor there as well as in the random-address directory,
      // so preparing neighbouring paragraphs reads pages rather than issuing
      // one sequential request for every paragraph's separate address file.
      if (terminal) flow.append({ node: value, key });
      if (frame.layoutRoot || (terminal && !frame.layoutCovered)) {
        const record = {
          node: ref,
          key,
          ...(positionAnchors ? {} : { from: frame.from, to: flowOrdinal }),
          textUnits: frame.textUnits,
          ...(frame.diagram
            ? { structure: "diagram", component: frame.diagram }
            : frame.structure
              ? { structure: frame.structure }
              : {}),
          ...(frame.layoutIgnored ? { ignored: true } : {}),
        };
        const presentationText = descriptor.fragments
          ? { fragments: descriptor.fragments }
          : descriptor.type === "slice"
            ? { delivery: descriptor.delivery, slice: descriptor.slice }
            : descriptor.type === "text"
              ? { text: descriptor.text }
              : frame.textRecipe
                ? { nodes: frame.textRecipe.finish() }
                : terminal
                  ? { nodes: rows([textInstruction]) }
                  : null;
        if (presentationText) {
          const context = await textContext(stack.length - 2);
          if (context) record.presentationText = { ...presentationText, context };
        }
        textLayout.append(record, span.count);
      }
      if (frame.readingRoot || (terminal && !frame.readingCovered)) {
        if (firstReadingKey === null) {
          firstReadingKey = key;
          firstReadingComponent = frame.presentation?.mount === "component";
        }
        layout.append(
          {
            node: ref,
            key,
            ...(positionAnchors ? {} : { from: frame.from, to: flowOrdinal }),
            ...(frame.diagram === key
              ? { structure: "diagram", component: key }
              : frame.structure
                ? { structure: frame.structure, textUnits: frame.textUnits }
                : {}),
            ...(frame.layoutIgnored ? { ignored: true } : {}),
          },
          span.count,
        );
        nodeObserver?.layout?.({ from: frame.from, to: flowOrdinal, ordinal: layoutOrdinal++ });
        // This is an explicit cold estimate, not a measured profile. Native
        // layout replaces just the active records; exact captures may seed the
        // same directory later without constructing a browser-wide row table.
        const estimate = frame.layoutIgnored
          ? 0
          : frame.diagram === key
            ? 640
            : source.logicalKind === "shard"
              ? shardEstimatedHeight(source.part)
              : (source.logicalKind === "markup" || source.logicalKind === "slice") &&
                  source.logicalTextUnits === undefined
                ? Math.max(32, (source.to - source.from) / 12)
                : source.nodeName === "#comment" ||
                    (source.nodeName === "#text" && !source.value?.trim()) ||
                    ["script", "template", "style", "link"].includes(source.tagName)
                  ? 0
                  : Math.max(
                      32,
                      (source.tagName === "pre"
                        ? frame.layoutTextBreaks + 1
                        : Math.max(frame.layoutTextBreaks + 1, Math.ceil(frame.layoutTextUnits / 80))) * 32,
                    );
        frame.geometry.append({ key }, estimate);
        if (estimate > 0) frame.firstLayout ??= { from: frame.from, to: flowOrdinal };
      }
      if (frame.geometryParent)
        frame.geometryParent.appendRange(frame.geometry.finish(), frame.geometryHidden ? key : undefined);
      if (source.logicalKind === "shard") {
        if (source.part.ordinal !== contentOrdinal++) throw Error("Logical native shard order differs");
        content.append({ node: ref, key });
      }
      nodeObserver?.leave?.({
        key,
        context: frame.observed,
        from: frame.from,
        to: flowOrdinal,
        terminal,
      });
      stack.pop();
      if (stack.length) {
        // A branch already has an authenticated body. Embedding it again in
        // every parent recursively copies its child recipes and directories.
        // Keep neighbouring leaves inline; completed reading units collect
        // branch descriptors once before publication, not while scrolling.
        stack.at(-1).children.append({ node: terminal ? value : ref, key }, span.count);
        stack.at(-1).shards += frame.shards;
        stack.at(-1).textUnits += frame.textUnits;
        const parentFrame = stack.at(-1);
        if (
          !parentFrame.layoutTextExcluded &&
          (parentFrame.source.tagName !== "details" ||
            attr(parentFrame.source, "open") !== undefined ||
            source.tagName === "summary")
        ) {
          parentFrame.layoutTextUnits += frame.layoutTextUnits;
          parentFrame.layoutTextBreaks += frame.layoutTextBreaks;
        }
        parentFrame.firstLayout ??= frame.firstLayout;
        if (
          source.tagName === "summary" &&
          parentFrame.source.tagName === "details" &&
          parentFrame.geometryParent
        ) {
          // The native disclosure summary remains visible; only its body is
          // nested under the details mask. No post-build range rewrite is needed.
          parentFrame.geometryParent.appendRange(parentFrame.geometry.finish());
          parentFrame.geometry = new LogicalRangeWriter(emit, { inlineBytes: 4096 });
        }
      } else {
        root = ref;
        rootSummary = {
          textUnits: frame.textUnits,
          layoutTextUnits: frame.layoutTextUnits,
          firstLayout: frame.firstLayout ?? null,
        };
      }
      await drain();
    }
    await flushBodies();
    const index = await addresses.finish();
    const bodyDirectory = await bodies.finish();
    const shardDirectory = await shardPositions.finish();
    const flowRoot = flow.finish();
    const layoutRoot = layout.finish(),
      textLayoutRoot = textLayout.finish(),
      geometryRoot = geometry.finish();
    if (
      layoutRoot.extent !== flowRoot.count ||
      textLayoutRoot.extent !== flowRoot.count ||
      geometryRoot.count !== layoutRoot.count
    )
      throw Error("Logical layout does not cover the native flow");
    const shards = typeof expectedShards === "function" ? expectedShards() : expectedShards;
    if (contentOrdinal !== shards) throw Error("Logical native shard range is incomplete");
    const contentRoot = content.finish();
    emit(rootPayload, root);
    await drain(true);
    const positions = async (range, table, field) =>
      storeRangePositions({
        store,
        root: range,
        signal,
        catalog,
        opaque: grafts.map((row) => row.manifest[field].root),
        anchors: (function* () {
          for (const row of catalog.database.prepare("SELECT key,ordinal FROM " + table).iterate())
            yield [row.key, row.ordinal];
        })(),
      });
    const flowPositions = positionAnchors ? await positions(flowRoot, "flow_anchors", "flowPositions") : null,
      contentPositions = positionAnchors
        ? await positions(contentRoot, "shard_anchors", "shardPositions")
        : null;
    let manifest = {
      version: coordinateVersion,
      root,
      index,
      bodies: bodyDirectory,
      ...(positionAnchors
        ? { layoutCoordinates: "range/1", flowPositions, shardPositions: contentPositions }
        : shardDirectory
          ? { shardPositions: shardDirectory }
          : {}),
      flow: flowRoot,
      layout: layoutRoot,
      textLayout: textLayoutRoot,
      geometry: geometryRoot,
      content: contentRoot,
      nodes,
      shards,
      nativeWindow: 1,
      presentationText: 1,
      ...(nativeText ? { nativeText: 1 } : {}),
      ...(headings ? { headings } : {}),
    };
    let composition;
    if (grafts.length) {
      const base = {
        index,
        bodies: bodyDirectory,
        flowPositions,
        shardPositions: contentPositions,
      };
      manifest = {
        ...manifest,
        ...(await composeGraftIndexes({
          store,
          signal,
          catalog,
          base,
          grafts,
          previous: previousGrafts,
        })),
      };
      composition = { base, grafts, manifest };
    }
    const outputs = await catalog.finish();
    onWork?.({
      logicalBodyDataPages: bodyDataPages,
      logicalBodyDataBytes: bodyDataBytes,
      logicalDocumentNodes: nodes,
      logicalDocumentPages: rangePages,
      logicalDocumentBytes: rangeBytes,
      logicalDocumentStructureReads: structureReads,
      logicalDocumentStructureBytes: structureBytes,
    });
    // Inline page digests authenticate their original JSON field order. The
    // generic node cache canonicalizes objects, so retain these exact bytes in
    // CAS and cache only their address, never a decoded manifest object.
    return {
      manifest: await store.put(JSON.stringify(manifest)),
      outputs,
      ...(mountGroups.length
        ? { mountGroups: await storeLogicalRangeRoots(store, mountGroups, signal) }
        : {}),
      ...(composition ? { composition } : {}),
      ...(subtree
        ? {
            subtree: {
              textUnits: rootSummary.textUnits,
              layoutTextUnits: rootSummary.layoutTextUnits,
              firstLayout: rootSummary.firstLayout,
              firstReadingKey,
              firstReadingComponent,
            },
          }
        : {}),
    };
  } finally {
    // An asynchronous source cursor may be suspended at the current unit.
    // Close every active iterator even when another close fails, before the
    // output catalogue and address spools leave their owning operation.
    try {
      await closeLogicalIterators(stack);
    } finally {
      try {
        await addresses.dispose();
      } finally {
        try {
          await bodies.dispose();
        } finally {
          try {
            await shardPositions.dispose();
          } finally {
            await catalog.dispose();
          }
        }
      }
    }
  }
}
