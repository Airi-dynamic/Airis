import { gunzipSync } from "node:zlib";
import { LogicalRangeWriter } from "../storage/logical-range-writer.mjs";
import { storeLogicalRangeEntries } from "../storage/logical-range-store.mjs";
import { nativeResourceDirectory } from "../../symbols/acceptance/native-resource-directory.mjs";
import { storeNativeProgramStorage } from "../../storage/native/native-program-storage-producer.mjs";
import { unwrapPayload } from "../../../scripts/page/payload-script.mjs";
import { prepareLogicalUnitView } from "../composition/logical-unit-view-preparation.mjs";
import {
  logicalSourceChildren,
  logicalLiteralFormattingView,
  logicalSectionMetadataView,
} from "../logical-formatting-fields.mjs";
import { nativePageUnitDelivery } from "../../article/units/unit-delivery-reader.mjs";
import { logicalNativeNodePolicy } from "./logical-native-policy.mjs";
import { storeNativeWebField } from "./logical-native-field-product.mjs";
export { readNativeLogicalProgram } from "./logical-native-program-reader.mjs";
export { visitNativeLogicalProgram } from "./logical-native-program-resources.mjs";

const sourceFields = [
  "nodeName",
  "tagName",
  "namespaceURI",
  "attrs",
  "value",
  "data",
  "logicalKind",
  "from",
  "to",
  "logicalTextUnits",
  "logicalTextBreaks",
];
const unavailable = () =>
  Object.assign(Error("Native logical program is unavailable"), {
    code: "NATIVE_LOGICAL_PROGRAM_UNAVAILABLE",
  });

/** These inherited policy inputs affect the emitted native instruction tree. */
export const nativeLogicalProgramContext = (context = {}) => ({
  structure: context.structure ?? null,
  diagram: Boolean(context.diagram),
  layoutIgnored: Boolean(context.layoutIgnored),
  layoutCovered: Boolean(context.layoutCovered || context.layoutRoot),
  readingCovered: Boolean(context.readingCovered || context.readingRoot),
});

async function closeProgramIterators(stack) {
  const settled = await Promise.allSettled(stack.map((frame) => frame.iterator.return?.()));
  const failure = settled.find((result) => result.status === "rejected");
  if (failure) throw failure.reason;
}

/** Persist the existing native lowering, not an HTML5 tree. Inline formatting
 * stays one markup recipe; source/Context ranges keep their original cuts.
 * Local row ordinals identify program instructions, never public DOM owners. */
export async function storeNativeLogicalProgram({
  store,
  source,
  unit,
  block,
  context = {},
  sourceMetadata,
  sourceCoordinateField,
  signal,
  onWork,
}) {
  const sourceRoot = source;
  let view = null,
    nativeText = true;
  if (unit) {
    if (!nativePageUnitDelivery(unit.value, unit.delivery)) throw unavailable();
    // These are the native producer's own placeholder insertions. The placed
    // search allocator later binds them by their authenticated insertion sites.
    view = await prepareLogicalUnitView({ unit, block, edits: unit.delivery.owners }, { store, signal });
    source = view.root;
    nativeText = unit.value.nativeText === true;
  } else {
    view = await logicalLiteralFormattingView(source, [], context.structure ?? null, signal);
    if (view) source = view.root;
  }
  const resources = nativeResourceDirectory(store, signal),
    emit = resources.emit,
    drain = () => resources.flush(),
    rangeOptions = {
      inlineBytes: 4096,
      onReference: (ref) => resources.record(ref.digest),
      onPublish: drain,
    },
    nodes = new LogicalRangeWriter(emit),
    parts = [],
    publicBodies = new Set(),
    coordinates = [],
    coordinateSlots = new Map(),
    knownParts = new WeakMap(),
    stack = [];
  const partFor = async (part) => {
    if (part?.kind !== "shard") return null;
    if (knownParts.has(part)) return knownParts.get(part);
    const ordinal = parts.length,
      { edits: _edits, ...value } = part,
      bytes = await store.get(part.body);
    if (!bytes) throw unavailable();
    resources.record(part.body);
    publicBodies.add(part.body);
    const raw = gunzipSync(unwrapPayload(bytes)).toString("utf8"),
      field = await storeNativeWebField(store, raw, { signal, resources });
    parts.push({ part: value, field });
    knownParts.set(part, ordinal);
    return ordinal;
  };
  const push = async (node, parent, currentView = view) => {
    signal?.throwIfAborted();
    let metadata = sourceMetadata?.(node === view?.root ? sourceRoot : node);
    if (!currentView) {
      currentView =
        (await logicalSectionMetadataView(node, parent.structure ?? null, signal)) ??
        (await logicalLiteralFormattingView(node, [], parent.structure ?? null, signal));
      if (currentView) node = currentView.root;
    }
    if (metadata?.occurrence && sourceCoordinateField) {
      const value = metadata.occurrence,
        name = value.occurrence + ":" + value.offset;
      if (!coordinateSlots.has(name)) {
        coordinateSlots.set(name, coordinates.length);
        coordinates.push(sourceCoordinateField(value));
      }
      metadata = { ...metadata, coordinate: coordinateSlots.get(name) };
    }
    const policy = logicalNativeNodePolicy(node, parent),
      children = currentView ? currentView.children(node) : logicalSourceChildren(node),
      row = {
        source: Object.fromEntries(
          sourceFields.filter((name) => node[name] !== undefined).map((name) => [name, node[name]]),
        ),
        policy,
        ...(sourceMetadata ? { metadata } : {}),
        part: ["shard", "slice"].includes(node.logicalKind) ? await partFor(node.part) : null,
      };
    if (!currentView && !policy.nativeText) nativeText = false;
    if (node.logicalKind === "markup") {
      const fragments = async function* () {
        for (const html of currentView.fragments(node))
          yield await storeNativeWebField(store, html, { signal, resources });
      };
      row.fragments = await storeLogicalRangeEntries(store, fragments(), signal, rangeOptions);
    }
    if (node.nodeName === "#text" && stack.at(-1)?.row.source.tagName === "style")
      row.stylesheet = await storeNativeWebField(store, "<style>" + node.value + "</style>", {
        signal,
        resources,
      });
    if (currentView)
      row.aliases = await storeLogicalRangeEntries(store, currentView.aliases(node), signal, rangeOptions);
    stack.push({
      row,
      view: currentView,
      // These instruction-local edges and names are usually empty or a few
      // entries. Keep them inside the owning program page using the existing
      // inline wire; larger groups retain the same bounded range pages.
      children: new LogicalRangeWriter(emit, { inlineBytes: 4096 }),
      iterator: children[Symbol.asyncIterator]?.() ?? children[Symbol.iterator](),
    });
  };
  let count = 0,
    root;
  try {
    await push(source, context);
    while (stack.length) {
      signal?.throwIfAborted();
      const frame = stack.at(-1),
        next = await frame.iterator.next();
      if (!next.done) {
        await push(next.value, frame.row.policy, frame.view);
        continue;
      }
      root = count++;
      nodes.append({ ...frame.row, children: frame.children.finish() });
      stack.pop();
      stack.at(-1)?.children.append(root);
      await drain();
    }
    const value = {
      version: 1,
      kind: "native-logical-program",
      root,
      nodes: nodes.finish(),
      parts: await storeLogicalRangeEntries(store, parts, signal, rangeOptions),
      coordinates: await storeLogicalRangeEntries(store, coordinates, signal, rangeOptions),
      nativeText,
      context: {
        structure: context.structure ?? null,
        layoutIgnored: Boolean(context.layoutIgnored),
        layoutCovered: Boolean(context.layoutCovered || context.layoutRoot),
        readingCovered: Boolean(context.readingCovered || context.readingRoot),
        diagram: Boolean(context.diagram),
      },
    };
    value.resources = await resources.finish();
    onWork?.({ nativeLogicalProgramNodes: count, nativeLogicalProgramParts: parts.length });
    const body = await store.put(JSON.stringify(value));
    return {
      body,
      nodes: count,
      storage: await storeNativeProgramStorage({
        store,
        body,
        resources: value.resources,
        publicBodies,
        signal,
      }),
    };
  } finally {
    try {
      await closeProgramIterators(stack);
    } finally {
      await resources.dispose();
    }
  }
}
