import rehypeRaw from "rehype-raw";
import { toHtml } from "hast-util-to-html";
import { reusableGeneratedWebChildren } from "../../document/domain/generated-web.mjs";

const SLOT = "airiCodePayload";
const CONTEXT_SLOT = "airiContextPayload";
const WEB_SLOT = "airiGeneratedWebPayload";
const raw = rehypeRaw();
const stitched = rehypeRaw({ passThrough: [SLOT, WEB_SLOT] });
const stitchedContext = rehypeRaw({ passThrough: [SLOT, CONTEXT_SLOT, WEB_SLOT] });
const htmlVoids = new Set("area base br col embed hr img input link meta param source track wbr".split(" "));

/** Normalize a closed generated fragment through the same HTML5/HAST boundary
 * as the serial renderer. Attribute names, quoted values, entities and foreign
 * content are parser responsibilities, never a growing attribute whitelist.
 *
 * The synthetic section is a scope proof: repaired/unclosed markup cannot be
 * isolated from the rest of the document and must use the whole-parser path.
 */
export function normalizeContextMarkup(value, { onWork, transform } = {}) {
  if (typeof value !== "string") throw TypeError("generated Context markup must be a string");
  const started = performance.now();
  const wrapped = "<section>" + value + "</section>";
  const parsed = raw(
    { type: "root", children: [{ type: "raw", value: wrapped }] },
    { value: wrapped, data: {} },
  );
  const section = parsed.children[0];
  const reject = (reason) => {
    const error = Error("generated Context requires whole HTML5 parsing: " + reason);
    error.code = "GENERATED_HTML_BOUNDARY";
    error.reason = reason;
    throw error;
  };
  if (
    parsed.children.length !== 1 ||
    section?.tagName !== "section" ||
    section.position?.start?.offset !== 0 ||
    section.position?.end?.offset !== wrapped.length
  )
    reject("escaped-section");
  let nodes = 0;
  const pending = [{ node: section, svg: false }];
  while (pending.length) {
    const { node, svg } = pending.pop();
    nodes++;
    const tag = node.tagName;
    const inSvg = svg || tag === "svg";
    if (tag) {
      if (unsafeAncestors.has(tag) && tag !== "svg") reject("context-sensitive-" + tag);
      const offset = node.position?.end?.offset;
      if (!Number.isSafeInteger(offset)) reject("implied-element");
      if (!(htmlVoids.has(tag) && !inSvg)) {
        const tail = wrapped.slice(wrapped.lastIndexOf("<", offset - 1), offset);
        const close = /^<\/([^\s/>]+)\s*>$/u.exec(tail);
        if (!(close && close[1].toLowerCase() === tag.toLowerCase()) && !(inSvg && /\/>$/u.test(tail)))
          reject("unclosed-" + tag);
      }
    }
    for (const child of node.children ?? [])
      pending.push({ node: child, svg: inSvg && tag !== "foreignObject" });
  }
  const context = { type: "root", children: section.children };
  if (transform) {
    const result = transform(context);
    if (result !== undefined && result !== context)
      throw TypeError("Context transforms must mutate the provided tree synchronously");
  }
  const normalized = toHtml(context, { allowDangerousHtml: true });
  onWork?.({ nodes, inputCodeUnits: value.length, totalMs: performance.now() - started });
  return normalized;
}
const unsafeAncestors = new Set([
  "svg",
  "math",
  "select",
  "option",
  "textarea",
  "title",
  "script",
  "style",
  "xmp",
  "plaintext",
  "iframe",
  "noembed",
  "noframes",
  "template",
]);

function tokenTree(children) {
  const pending = [...children];
  let count = 0;
  while (pending.length) {
    const node = pending.pop();
    count++;
    if (node.type === "text") {
      if (typeof node.value !== "string" || /[\0\r]/u.test(node.value)) return 0;
    } else if (node.type === "element" && node.tagName === "span") {
      const props = node.properties ?? {};
      if (
        Object.keys(props).some(
          (key) => !["class", "className", "style", "dataAiriTokenType"].includes(key),
        ) ||
        (Object.hasOwn(props, "class") && Object.hasOwn(props, "className"))
      )
        return 0;
      for (const [key, value] of Object.entries(props)) {
        if (key === "dataAiriTokenType") {
          if (!Number.isInteger(value) || value < 0 || value > 3) return 0;
          continue;
        }
        const values = Array.isArray(value) ? value : [value];
        if (values.some((item) => typeof item !== "string" || /[\0\r]/u.test(item))) return 0;
        if (key === "style" && Array.isArray(value)) return 0;
        // The HTML adapter normalizes class whitespace; only already canonical
        // lists may bypass it. Shiki emits simple class names such as `line`.
        if (key !== "style" && values.some((item) => !/^[^\s]+(?: [^\s]+)*$/u.test(item))) return 0;
      }
      for (const child of node.children ?? []) pending.push(child);
    } else return 0;
  }
  return count;
}

/** A compiler-only safe boundary, not a replacement HTML parser. The real
 * pre/code shells still pass through HTML tree construction. Only closed,
 * validated span/text token trees can bypass that redundant round trip.
 * Authored HTML always uses the original whole-document parsing behavior. */
export function parseReaderRaw(tree, file, { hasAuthorHtml = true, fastContextRaw = false } = {}) {
  const profile = file?.data?.profileReaderRaw
    ? (file.data.readerRawProfile = {
        readerRawSlotsMs: 0,
        readerRawParseMs: 0,
        readerRawRestoreMs: 0,
        readerRawRawNodes: 0,
        readerRawContextNodes: 0,
        readerRawDslNodes: 0,
        readerRawOtherNodes: 0,
        readerRawNonRootDslNodes: 0,
        readerRawDslParentElements: 0,
        readerRawWalkMs: 0,
        readerRawContextNormalizeMs: 0,
        readerRawContextCanonicalNodes: 0,
        readerRawContextCanonicalCodeUnits: 0,
        readerRawContextFallbacks: 0,
      })
    : null;
  const started = profile && performance.now();
  if (hasAuthorHtml) return raw(tree, file);
  const slots = [],
    webSlots = [],
    contextSlots = [],
    pending = [[tree, null, -1]];
  while (pending.length) {
    const [node, parent, index] = pending.pop();
    const webCount = reusableGeneratedWebChildren(node);
    if (webCount) {
      const id = webSlots.length;
      webSlots.push({ node, children: node.children, count: webCount });
      node.children = [{ type: WEB_SLOT, value: id }];
      continue;
    }
    if (profile && node.type === "raw") {
      profile.readerRawRawNodes++;
      if (node.value.startsWith('<div class="ctx-source">')) profile.readerRawContextNodes++;
      else if (node.value.startsWith('<div class="custom-block')) {
        profile.readerRawDslNodes++;
        if (parent?.type !== "root") profile.readerRawNonRootDslNodes++;
        if (parent?.type === "element") profile.readerRawDslParentElements++;
      } else profile.readerRawOtherNodes++;
    }
    if (fastContextRaw && node.type === "raw" && node.value.startsWith('<div class="ctx-source">')) {
      const id = contextSlots.length;
      contextSlots.push({ parent, index, node });
      parent.children[index] = { type: CONTEXT_SLOT, value: id };
      continue;
    }
    const classes = node.properties?.className ?? node.properties?.class ?? [];
    const readerCode =
      node.type === "element" &&
      node.tagName === "pre" &&
      (Array.isArray(classes) ? classes : String(classes).split(/\s+/u)).includes("astro-code");
    const code = readerCode && node.children?.length === 1 && node.children[0];
    const count = code?.type === "element" && code.tagName === "code" && tokenTree(code.children ?? []);
    if (count) {
      const id = slots.length;
      slots.push({ code, children: code.children, count });
      code.children = [{ type: SLOT, value: id }];
    } else for (let i = 0; i < (node.children?.length ?? 0); i++) pending.push([node.children[i], node, i]);
  }
  if (profile) profile.readerRawSlotsMs = performance.now() - started;
  if (!slots.length && !contextSlots.length && !webSlots.length) return raw(tree, file);
  let result,
    failed = false;
  const parseStarted = profile && performance.now();
  try {
    result = contextSlots.length ? stitchedContext(tree, file) : stitched(tree, file);
  } catch {
    failed = true;
  } finally {
    for (const slot of slots) slot.code.children = slot.children;
    for (const slot of webSlots) slot.node.children = slot.children;
    for (const slot of contextSlots) slot.parent.children[slot.index] = slot.node;
  }
  if (profile) profile.readerRawParseMs = performance.now() - parseStarted;
  if (failed) return raw(tree, file);
  const replacements = [],
    webReplacements = [],
    contextReplacements = [],
    seen = new Set(),
    webSeen = new Set(),
    contextSeen = new Set(),
    visit = [[result, false, null]];
  const walkStarted = profile && performance.now();
  let valid = true;
  while (visit.length) {
    const [node, inheritedUnsafe, parent] = visit.pop();
    const unsafe = inheritedUnsafe || unsafeAncestors.has(node.tagName);
    for (let index = 0; index < (node.children?.length ?? 0); index++) {
      const child = node.children[index];
      if (child.type === SLOT) {
        const id = child.value;
        if (
          !Number.isSafeInteger(id) ||
          !slots[id] ||
          seen.has(id) ||
          unsafe ||
          node.type !== "element" ||
          node.tagName !== "code" ||
          parent?.tagName !== "pre" ||
          node.children.length !== 1
        )
          valid = false;
        seen.add(id);
        replacements.push([node, id]);
      } else if (child.type === WEB_SLOT) {
        const id = child.value;
        if (
          !Number.isSafeInteger(id) ||
          !webSlots[id] ||
          webSeen.has(id) ||
          unsafe ||
          node.type !== "element" ||
          node.tagName !== webSlots[id]?.node.tagName ||
          node.children.length !== 1
        )
          valid = false;
        webSeen.add(id);
        webReplacements.push([node, id]);
      } else if (child.type === CONTEXT_SLOT) {
        const id = child.value;
        const classes = node.properties?.className ?? [];
        if (
          !Number.isSafeInteger(id) ||
          !contextSlots[id] ||
          contextSeen.has(id) ||
          unsafe ||
          node.tagName !== "section" ||
          !classes.includes("source-context")
        )
          valid = false;
        contextSeen.add(id);
        contextReplacements.push([node, index, id]);
      } else visit.push([child, unsafe, node]);
    }
  }
  if (
    !valid ||
    seen.size !== slots.length ||
    contextSeen.size !== contextSlots.length ||
    webSeen.size !== webSlots.length
  )
    return raw(tree, file);
  if (profile) profile.readerRawWalkMs = performance.now() - walkStarted;
  for (const [code, id] of replacements) code.children = slots[id].children;
  for (const [node, id] of webReplacements) node.children = webSlots[id].children;
  const normalizeStarted = profile && performance.now();
  try {
    for (const [parent, index, id] of contextReplacements)
      parent.children[index] = {
        type: "raw",
        value: normalizeContextMarkup(contextSlots[id].node.value, {
          // Opaque fragments still execute required semantic visitors, using
          // this already-parsed tree rather than retaining a second full HAST.
          transform(context) {
            for (const transform of file?.data?.readerContextTransforms ?? []) {
              const result = transform(context, file);
              if (result !== undefined && result !== context)
                throw TypeError("Context transforms must mutate the provided tree synchronously");
            }
          },
          onWork(work) {
            if (profile) {
              profile.readerRawContextCanonicalNodes += work.nodes;
              profile.readerRawContextCanonicalCodeUnits += work.inputCodeUnits;
            }
          },
        }),
      };
  } catch (error) {
    if (error.code !== "GENERATED_HTML_BOUNDARY") throw error;
    file.data ??= {};
    file.data.readerRawContextFallbackReason = error.reason;
    if (profile) profile.readerRawContextFallbacks++;
    return raw(tree, file);
  } finally {
    if (profile) profile.readerRawContextNormalizeMs = performance.now() - normalizeStarted;
  }
  if (profile) profile.readerRawRestoreMs = performance.now() - parseStarted - profile.readerRawParseMs;
  file.data ??= {};
  file.data.readerRawReusedCodeBlocks = slots.length;
  file.data.readerRawReusedTokenNodes = slots.reduce((sum, slot) => sum + slot.count, 0);
  file.data.readerRawReusedContextBlocks = contextSlots.length;
  file.data.readerRawReusedWebUnits = webSlots.length;
  file.data.readerRawReusedWebNodes = webSlots.reduce((sum, slot) => sum + slot.count, 0);
  return result;
}

export default function rehypeReaderRaw() {
  return (tree, file) =>
    parseReaderRaw(tree, file, {
      hasAuthorHtml: file.data.readerHasAuthorHtml !== false,
      fastContextRaw: file.data.fastContextRaw === true,
    });
}
