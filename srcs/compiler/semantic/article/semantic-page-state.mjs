import { canonical, digest } from "../../storage/content-identity.mjs";
import { nativeContributionTree } from "./semantic-contributions.mjs";
import { demandContributions, validDemandPart } from "../../article/demand/demand-contributions.mjs";
import { nativeSearchUnitFacts } from "../../search/projection/search-unit-facts.mjs";
import { nativePageUnitDelivery, nativeUnitDelivery } from "../../article/units/unit-delivery-reader.mjs";
import { contributionNodeAddress } from "./semantic-contribution-store.mjs";
import { isPlainSemanticDocument } from "./semantic-delivery-contract.mjs";
import { measuredSequence } from "../../kernel/measured-sequence-runtime.mjs";
import { orderedWebUnitLength } from "../../article/units/web-article-unit.mjs";
import { unitArticleShell, joinArticleShell } from "../../article/article-shell.mjs";
import { articleUnitFacts, joinArticleFacts } from "../../article/article-facts.mjs";
const preparedArticles = new WeakMap(),
  preparedRoots = new WeakSet();
const emptyOutputs = Object.freeze({});
const joinOutputs = (left, right) =>
  left === right || left === emptyOutputs
    ? right
    : right === emptyOutputs
      ? left
      : Object.freeze({ ...left, ...right });
export const isPreparedArticleRoot = (root) => preparedRoots.has(root);
export const preparedArticleRoot = (candidate) => preparedArticles.get(candidate);
export function* preparedArticleUnits(root) {
  yield* units(root);
}
/** Placement prefixes live on the same immutable preparation tree. Looking up
 * one occurrence never enumerates preceding bodies or delivery envelopes. */
export function preparedArticleUnitAt(root, ordinal, onVisit) {
  if (!Number.isSafeInteger(ordinal) || ordinal < 0 || ordinal >= (root?.count ?? 0))
    throw Error("prepared article ordinal is outside this generation");
  let node = root,
    index = ordinal,
    htmlOffset = 0,
    firstShard = 0;
  while (node.left) {
    onVisit?.();
    if (index < node.left.count) node = node.left;
    else {
      index -= node.left.count;
      htmlOffset += node.left.htmlUnits;
      firstShard += node.left.shards;
      node = node.right;
    }
  }
  onVisit?.();
  return {
    unit: node.value.unit,
    block: node.value.block,
    palette: node.value.palette,
    htmlOffset,
    firstShard,
  };
}

const publicFactsKeys = new WeakMap();
function publicUnitKey(unit, palette) {
  if (!unit.delivery && !unit.searchOnly) return digest(canonical(["literal", unit.html, palette]));
  const value = unit.value,
    proof = unit.delivery ?? unit.searchOnly;
  let facts = publicFactsKeys.get(value);
  if (!facts) {
    facts = digest(
      canonical([
        value.root,
        value.owners,
        value.events,
        value.closedMarkup,
        proof.collisionIds,
        proof.evidence,
      ]),
    );
    publicFactsKeys.set(value, facts);
  }
  return digest(
    canonical([
      unit.reference?.digest ?? unit.digest,
      unit.htmlUnits,
      unit.searchOnly ? unit.shardCount : unit.delivery.parts.filter((row) => row.kind === "shard").length,
      facts,
      palette,
    ]),
  );
}
const publicLeafKey = (unit, key, symbolOutputs) =>
  digest(canonical([unit.occurrence ?? null, key, symbolOutputs]));
// Public text facts alone cannot certify an unchanged Web envelope. Include
// its real CAS bindings as well, so encoding/reading/resource changes still
// reach the consumer even when the normalized visible body is identical.
const webUnitKey = (unit, publicIdentity) =>
  unit.searchOnly
    ? null
    : digest(
        canonical([
          publicIdentity,
          unit.reference
            ? [
                unit.reference.body,
                unit.reference.analysis,
                unit.reference.presentation,
                unit.reference.facts,
                unit.reference.delivery,
              ]
            : null,
          ...(unit.sourceOccurrences ? [unit.sourceOccurrences] : []),
        ]),
      );
const preparedIdentities = new WeakMap();
/** Diff and logical composition consumers need content identities. Ordinary
 * page assembly can use the prepared nodes and their existing CAS addresses. */
export function preparedArticleIdentities(node) {
  let identities = preparedIdentities.get(node);
  if (identities) return identities;
  if (node.left) {
    const left = preparedArticleIdentities(node.left),
      right = preparedArticleIdentities(node.right);
    identities = {
      publicIdentity: digest(canonical([left.publicIdentity, right.publicIdentity])),
      webIdentity:
        left.webIdentity && right.webIdentity
          ? digest(canonical([left.webIdentity, right.webIdentity]))
          : null,
    };
  } else {
    const { unit, palette, symbolOutputs } = node.value;
    const publicContent = publicUnitKey(unit, palette),
      publicIdentity = publicLeafKey(unit, publicContent, symbolOutputs);
    identities = { publicContent, publicIdentity, webIdentity: webUnitKey(unit, publicIdentity) };
  }
  Object.freeze(identities);
  preparedIdentities.set(node, identities);
  return identities;
}
const sequence = measuredSequence({ leaf: (value) => ({ value }), branch: () => ({}) });
function* units(root) {
  if (!root) return;
  if (root.left) {
    yield* units(root.left);
    yield* units(root.right);
  } else yield root.value.unit;
}
function rowCharge(unit) {
  // The owning worker admits a page-sized budget. Keep only one accepted plan;
  // do not make a second unbounded cache of prior document generations.
  return (
    (unit.factsBytes ??
      unit.reference?.factsBytes ??
      unit.reference?.analysisBytes ??
      unit.work?.analysisBytes ??
      0) *
      4 +
    (unit.html?.length ?? 0) * 2 +
    (unit.delivery?.parts?.reduce((sum, part) => sum + (part.text?.length ?? 0), 0) ?? 0) * 2 +
    256
  );
}
/** Preparation is a function of immutable delivery content, not author placement.
 * Shared contribution subtrees carry their previously authenticated products.
 * The assembly boundary may enumerate them; preparation never does so to find
 * a cache hit. Foreign/wire plans enter the same producer after full validation. */
export class SemanticPageState {
  #accepted = null;
  clear() {
    this.#accepted = null;
  }
  begin(
    document,
    {
      identity,
      consumer,
      force = false,
      maxBytes = 64 * 2 ** 20,
      requiredCapability = "search",
      family = "semantic",
      canReuse,
    } = {},
  ) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0)
      throw Error("invalid semantic page residency budget");
    if (!["semantic", "demand"].includes(family)) throw Error("invalid preparation contribution family");
    const native =
      family === "semantic" ? nativeContributionTree(document) : demandContributions.native(document);
    if (
      !native &&
      !(family === "semantic"
        ? isPlainSemanticDocument(document)
        : document?.version === 1 &&
          document.kind === "development-demand" &&
          Array.isArray(document.parts) &&
          document.parts.every(validDemandPart))
    )
      throw Error("invalid semantic page plan");
    const root = native?.root ?? sequence.capture(document.parts.map((content) => ({ content })));
    const base =
      !force &&
      native &&
      this.#accepted?.family === family &&
      this.#accepted.identity === identity &&
      this.#accepted.consumer === consumer
        ? this.#accepted
        : null;
    const work = {
      semanticPlanNodesVisited: 0,
      semanticUnitsPrepared: 0,
      semanticUnitsValidated: 0,
      semanticUnitsInherited: 0,
      semanticPreparedPlanBytes: 0,
    };
    if (!["page", "search"].includes(requiredCapability)) throw Error("invalid preparation capability");
    const capable = (node) =>
      (requiredCapability !== "page" || node?.pageCapable) && (!canReuse || canReuse(node));
    const pending = [];
    const select = (next, previous, prepared, ordinal = 0) => {
      work.semanticPlanNodesVisited++;
      // Order changes may rebalance or move a whole immutable subtree. Its
      // prepared product does not depend on the old tree's ordinal/shape.
      const retained = next && base?.preparedNodes?.get(next)?.deref();
      if (retained && capable(retained)) {
        work.semanticUnitsInherited += next.count;
        return { retained };
      }
      const address = contributionNodeAddress(next);
      if (
        prepared &&
        prepared !== retained &&
        (next === previous || (address && address === contributionNodeAddress(previous))) &&
        capable(prepared)
      ) {
        work.semanticUnitsInherited += next.count;
        return { retained: prepared };
      }
      if (!next) return null;
      if (next.left) {
        const aligned =
          previous?.left && previous.left.count === next.left.count && previous.count === next.count;
        return {
          source: next,
          previous: aligned ? prepared : null,
          left: select(next.left, aligned ? previous.left : null, aligned ? prepared?.left : null, ordinal),
          right: select(
            next.right,
            aligned ? previous.right : null,
            aligned ? prepared?.right : null,
            ordinal + next.left.count,
          ),
        };
      }
      const index = pending.length;
      pending.push({ ordinal, part: next.value.content });
      return { index, previous: prepared, source: next };
    };
    const selected = select(root, base?.root, base?.prepared);
    let finished = false;
    return {
      pending,
      count: root?.count ?? 0,
      work,
      finish: (values) => {
        if (finished || values.length !== pending.length) throw Error("incomplete semantic page preparation");
        finished = true;
        const preparedNodes = base?.preparedNodes ?? new WeakMap(),
          registered = [];
        const remember = (node, product) => {
          registered.push([node.source, product]);
          return product;
        };
        const build = (node) => {
          if (!node) return null;
          if (node.retained) return node.retained;
          if (node.left) {
            const left = build(node.left),
              right = build(node.right);
            return remember(
              node,
              Object.freeze({
                left,
                right,
                count: left.count + right.count,
                shell: joinArticleShell(left.shell, right.shell, node.previous?.shell),
                facts: joinArticleFacts(left.facts, right.facts),
                htmlUnits: left.htmlUnits + right.htmlUnits,
                shards: left.shards + right.shards,
                hasDelivery: left.hasDelivery || right.hasDelivery,
                hasSearchOnly: left.hasSearchOnly || right.hasSearchOnly,
                pageCapable: left.pageCapable && right.pageCapable,
                publicCapable: left.publicCapable && right.publicCapable,
                symbolOutputs: joinOutputs(left.symbolOutputs, right.symbolOutputs),
                palette: Object.freeze([...new Set([...left.palette, ...right.palette])]),
                charge: left.charge + right.charge,
              }),
            );
          }
          const value = values[node.index];
          if (
            !value?.unit ||
            !Array.isArray(value.palette) ||
            value.palette.some((rule) => typeof rule !== "string")
          )
            throw Error("invalid prepared semantic page contribution");
          const htmlUnits = orderedWebUnitLength(value.unit);
          work.semanticUnitsValidated++;
          const unit = Object.freeze({
            ...value.unit,
            ...(node.source.value.occurrence ? { occurrence: node.source.value.occurrence } : {}),
            ...(value.unit.regions
              ? { regions: Object.freeze(value.unit.regions.map((row) => Object.freeze({ ...row }))) }
              : {}),
          });
          const palette = Object.freeze([...new Set(value.palette)]);
          const symbolOutputs =
            value.symbolOutputs && Object.keys(value.symbolOutputs).length
              ? Object.freeze({ ...value.symbolOutputs })
              : emptyOutputs;
          return remember(
            node,
            Object.freeze({
              count: 1,
              htmlUnits,
              shards: unit.searchOnly
                ? unit.shardCount
                : (unit.delivery?.parts.filter((part) => part.kind === "shard").length ?? 0),
              hasDelivery: Boolean(unit.delivery || unit.searchOnly),
              hasSearchOnly: Boolean(unit.searchOnly),
              pageCapable:
                !unit.searchOnly && (!unit.delivery || nativePageUnitDelivery(unit.value, unit.delivery)),
              publicCapable: unit.searchOnly
                ? nativeSearchUnitFacts(unit.value, unit.searchOnly)
                : unit.delivery
                  ? nativeUnitDelivery(unit.value, unit.delivery)
                  : typeof unit.html === "string",
              symbolOutputs,
              shell: unitArticleShell(unit, node.previous?.shell),
              facts: articleUnitFacts(unit),
              value: Object.freeze({ ...value, unit, palette, symbolOutputs }),
              palette,
              charge: rowCharge(value.unit),
            }),
          );
        };
        const prepared = build(selected);
        work.semanticUnitsPrepared = pending.length;
        work.semanticPreparedPlanBytes = prepared?.charge ?? 0;
        if (!Number.isSafeInteger(prepared?.htmlUnits ?? 0))
          throw Error("prepared article exceeds coordinate range");
        const candidate = {
          palette: prepared?.palette ?? [],
          units: () => units(prepared),
          commit: () => {
            // Same-process products remain usable even when a cache copy is
            // evicted. Final delivery still validates every emitted resource.
            if (native && prepared && prepared.charge <= maxBytes) {
              // Failed/uncommitted trials never become a reuse authority.
              // Weak keys AND values avoid retaining old products merely because
              // a syntax/document cache still owns a retired generation.
              for (const [node, product] of registered) preparedNodes.set(node, new WeakRef(product));
              this.#accepted = { root, prepared, identity, consumer, preparedNodes, family };
            } else this.#accepted = null;
          },
        };
        if (prepared) preparedRoots.add(prepared);
        preparedArticles.set(candidate, prepared);
        return Object.freeze(candidate);
      },
    };
  }
}

/** Bind public facts to already accepted Web references, or explicitly selected
 * freshly authenticated deliveries. Comparison never generates another body.
 * The weak pairing follows immutable public subtrees across edits and moves. */
export class PublicArticleBindingState {
  #accepted = null;
  #products = new WeakMap();
  #references = new Map();
  #referenceOwner = null;
  #referenceLimit = 0;
  clear() {
    this.#accepted = null;
    this.#products = new WeakMap();
    this.#references.clear();
    this.#referenceOwner = null;
  }
  #rememberReference(node) {
    if (
      node.left ||
      !node.value.block?.input ||
      !nativeUnitDelivery(node.value.unit.value, node.value.unit.delivery)
    )
      return;
    const input = node.value.block.input;
    this.#references.delete(input);
    this.#references.set(input, new WeakRef(node));
    while (this.#references.size > this.#referenceLimit)
      this.#references.delete(this.#references.keys().next().value);
  }
  references(before) {
    if (!preparedRoots.has(before) || before.hasSearchOnly)
      throw Error("source reference binding requires an accepted native Web root");
    const work = {
      unitProducerBindingNodesIndexed: 0,
      unitProducerBindingHits: 0,
      unitProducerBindingMisses: 0,
    };
    this.#referenceLimit = 2 * (before.count + 16);
    if (this.#referenceOwner?.deref() !== before && this.#accepted?.deref() !== before) {
      this.#references.clear();
      const visit = (node) => {
        work.unitProducerBindingNodesIndexed++;
        if (node.left) {
          visit(node.left);
          visit(node.right);
        } else this.#rememberReference(node);
      };
      visit(before);
      this.#referenceOwner = new WeakRef(before);
    }
    return {
      work,
      lookup: (input) => {
        const entry = this.#references.get(input),
          node = entry?.deref();
        if (!node) {
          work.unitProducerBindingMisses++;
          this.#references.delete(input);
          return null;
        }
        this.#references.delete(input);
        this.#references.set(input, entry);
        work.unitProducerBindingHits++;
        return node.value;
      },
    };
  }
  begin(before, after, { onWork } = {}) {
    if (!preparedRoots.has(before) || before.hasSearchOnly || !preparedRoots.has(after))
      throw Error("public binding requires native accepted Web and public roots");
    const work = {
      unitPublicBindingNodesVisited: 0,
      unitPublicBindingNodesIndexed: 0,
      unitPublicBindingUnitsInherited: 0,
      unitPublicBindingUnitsRequested: 0,
      unitPublicBindingUnitsPromoted: 0,
    };
    let index, content;
    if (this.#accepted?.deref() !== before) {
      index = new Map();
      content = new Map();
      const visit = (node) => {
        work.unitPublicBindingNodesIndexed++;
        const { publicIdentity, publicContent } = preparedArticleIdentities(node);
        index.set(publicIdentity, node);
        if (node.left) {
          visit(node.left);
          visit(node.right);
        } else if (node.value.unit.delivery) content.set(publicContent, node);
      };
      visit(before);
    }
    const pending = [],
      registered = [];
    const keep = (source, product) => {
      registered.push([source, product]);
      work.unitPublicBindingUnitsInherited += source.count;
      return { retained: product };
    };
    const select = (source, previous, ordinal = 0) => {
      work.unitPublicBindingNodesVisited++;
      const { publicIdentity, publicContent, webIdentity } = preparedArticleIdentities(source);
      const known = this.#products.get(source)?.deref() ?? index?.get(publicIdentity);
      const reusable = (node) => {
        if (!node || node.hasSearchOnly) return false;
        const candidate = preparedArticleIdentities(node);
        return (
          candidate.publicIdentity === publicIdentity &&
          (source.hasSearchOnly || (webIdentity && webIdentity === candidate.webIdentity))
        );
      };
      if (reusable(known)) return keep(source, known);
      if (reusable(previous)) return keep(source, previous);
      if (source.left) {
        const aligned =
          previous?.left && previous.count === source.count && previous.left.count === source.left.count;
        return {
          source,
          left: select(source.left, aligned ? previous.left : null, ordinal),
          right: select(source.right, aligned ? previous.right : null, ordinal + source.left.count),
        };
      }
      if (!source.hasSearchOnly) return keep(source, source);
      const inherited =
        previous &&
        preparedArticleIdentities(previous).publicContent === publicContent &&
        previous.value.unit.delivery
          ? previous
          : content?.get(publicContent);
      if (inherited) {
        work.unitPublicBindingUnitsInherited++;
        return { source, inherited };
      }
      pending.push(ordinal);
      return { source, ordinal };
    };
    const selected = select(after, before);
    work.unitPublicBindingUnitsRequested = pending.length;
    let finished = false;
    return {
      pending: Object.freeze(pending),
      work,
      finish: (promotions = new Map()) => {
        if (finished) throw Error("public binding trial already finished");
        finished = true;
        const build = (node) => {
          if (node.retained) return node.retained;
          const source = node.source;
          let product;
          if (node.left) {
            const left = build(node.left),
              right = build(node.right);
            product = Object.freeze({
              ...source,
              left,
              right,
              hasSearchOnly: false,
              pageCapable: left.pageCapable && right.pageCapable,
              charge: left.charge + right.charge,
            });
          } else {
            const inherited = node.inherited?.value;
            let unit = inherited?.unit ?? promotions.get(node.ordinal);
            if (
              !unit?.delivery ||
              !nativeUnitDelivery(unit.value, unit.delivery) ||
              publicUnitKey(unit, source.value.palette) !== preparedArticleIdentities(source).publicContent
            )
              throw Error("selected Web delivery differs from authenticated public facts");
            const { occurrence: _oldOccurrence, ...content } = unit;
            unit = Object.freeze({
              ...content,
              ...(source.value.unit.occurrence ? { occurrence: source.value.unit.occurrence } : {}),
            });
            product = Object.freeze({
              ...source,
              value: Object.freeze({
                ...source.value,
                unit,
                block: unit.semanticBlock ?? inherited?.block ?? source.value.block,
              }),
              hasSearchOnly: false,
              pageCapable: nativePageUnitDelivery(unit.value, unit.delivery),
              charge: rowCharge(unit),
            });
            if (!node.inherited) work.unitPublicBindingUnitsPromoted++;
          }
          registered.push([source, product]);
          preparedRoots.add(product);
          return product;
        };
        const root = build(selected);
        preparedRoots.add(root);
        onWork?.(work);
        return {
          root,
          commit: () => {
            for (const [source, product] of registered) {
              this.#products.set(source, new WeakRef(product));
              this.#rememberReference(product);
            }
            this.#accepted = new WeakRef(root);
          },
        };
      },
    };
  }
}
