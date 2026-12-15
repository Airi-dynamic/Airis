import path from "node:path";
import { canonical, digest } from "../../storage/content-identity.mjs";
import { nativeSearchProjectionPlan } from "../../search/projection/search-projection-plan.mjs";
import { openUnitPlanStore } from "../../storage/storage-access.mjs";
import { immutable } from "../../kernel/value-runtime.mjs";
import { isSearchOwnerInsertion, isSearchOwnerScope } from "../../../src/shared/search/search-owner-id.mjs";
import { ContentPublicationBuffer } from "../../content/content-publication-buffer.mjs";
import { DistinctKeySpool } from "../../storage/distinct-key-spool.mjs";
import { searchFoldProofValid } from "../../../src/shared/search/search-projection.mjs";
const hash = /^[a-f0-9]{64}$/u,
  natural = (value) => Number.isSafeInteger(value) && value >= 0;
const packedRoot = (store) =>
  typeof store.root === "string" &&
  path.basename(store.root) === "shared" &&
  path.basename(path.dirname(store.root)) === "compiler";
const unavailable = () =>
  Object.assign(Error("accepted article search product unavailable"), { code: "ARTICLE_SEARCH_UNAVAILABLE" });
const identityOf = (identity) => digest(canonical(["article-accepted-search/1", identity]));
const locatorOf = (identity) =>
  Object.freeze({ version: 1, kind: "unit-plan-catalogue", identity: identityOf(identity) });
const validReference = (ref) =>
  ref?.version === 1 &&
  ref.kind === "article-accepted-search" &&
  hash.test(ref.body) &&
  hash.test(ref.producer);
const context = (value) =>
  value &&
  typeof value.slug === "string" &&
  typeof value.title === "string" &&
  Number.isSafeInteger(value.depth) &&
  value.depth >= 1 &&
  value.depth <= 6 &&
  Array.isArray(value.crumb) &&
  value.crumb.every((text) => typeof text === "string") &&
  Array.isArray(value.headings) &&
  value.headings.every(
    (row) =>
      Number.isSafeInteger(row?.depth) && row.depth >= 1 && row.depth <= 6 && typeof row.text === "string",
  );
const section = (value) =>
  value &&
  typeof value.slug === "string" &&
  typeof value.title === "string" &&
  Number.isSafeInteger(value.d) &&
  value.d >= 1 &&
  value.d <= 6 &&
  Array.isArray(value.crumb) &&
  value.crumb.every((text) => typeof text === "string");
function validateProduct(value, input) {
  if (
    ![1, 2].includes(value?.version) ||
    value.kind !== "closed-article-search" ||
    value.scope !== input.scope ||
    value.input !== input.key ||
    !isSearchOwnerScope(input.scope) ||
    !context(value.context) ||
    typeof value.context.parentFolded !== "boolean" ||
    typeof value.context.parentVisible !== "boolean" ||
    !value.context.metadata ||
    !["prose", "code", "dsl"].includes(value.context.metadata.kind) ||
    !context(value.output) ||
    typeof value.headings !== "string" ||
    typeof value.folded !== "boolean" ||
    !Array.isArray(value.edits) ||
    value.edits.some(
      (row, i) =>
        !natural(row?.at) ||
        row.at >= input.htmlUnits ||
        !isSearchOwnerInsertion(row.text) ||
        (i && row.at <= value.edits[i - 1].at),
    ) ||
    !Array.isArray(value.sections) ||
    value.sections.some((row) => !natural(row?.s) || !section(row.section)) ||
    !Array.isArray(value.rows)
  )
    throw unavailable();
  const sections = new Set(value.sections.map((row) => row.s));
  if (sections.size !== value.sections.length) throw unavailable();
  const ids = new Set();
  for (const row of value.rows) {
    const prefix = "airi-t-" + input.scope + ".s",
      slot = typeof row?.id === "string" && row.id.startsWith(prefix) ? row.id.slice(prefix.length) : "";
    if (
      !row ||
      typeof row !== "object" ||
      Array.isArray(row) ||
      Object.keys(row).some(
        (key) => !["id", "txt", "o", "a", "s", "kind", "source", "role", "folded", "folds"].includes(key),
      ) ||
      !/^(?:0|[1-9][0-9]*)$/u.test(slot) ||
      !natural(Number(slot)) ||
      ids.has(row.id) ||
      typeof row.txt !== "string" ||
      typeof row.o !== "string" ||
      !["prose", "code", "dsl"].includes(row.kind) ||
      (row.source !== undefined && typeof row.source !== "string") ||
      (row.role !== undefined && typeof row.role !== "string") ||
      (row.folded !== undefined && row.folded !== true) ||
      (row.folds !== undefined && (value.version !== 2 || !searchFoldProofValid(row.folds))) ||
      !sections.has(row.s) ||
      !Array.isArray(row.a) ||
      !row.a.every(natural)
    )
      throw unavailable();
    ids.add(row.id);
  }
  return immutable(value);
}

// Contexts and section definitions repeat across many unchanged units. Keep
// them in the same packed CAS instead of multiplying long heading paths in
// every product. Decode each shared metadata body once per restoration.
function productReader(objects, { charge = () => {} } = {}) {
  const metadata = new Map();
  let resident = 0;
  const read = async (body) => {
    if (!hash.test(body)) throw unavailable();
    let value = metadata.get(body);
    if (!value) {
      const bytes = await objects.get(body);
      if (!bytes) throw unavailable();
      charge(bytes.length);
      value = {
        value: immutable(JSON.parse(bytes)),
        identity: String(bytes),
        bytes: bytes.length * 4 + 256,
      };
      if (value.bytes <= 4 * 2 ** 20) {
        while (metadata.size && resident + value.bytes > 4 * 2 ** 20) {
          const first = metadata.keys().next().value;
          resident -= metadata.get(first).bytes;
          metadata.delete(first);
        }
        metadata.set(body, value);
        resident += value.bytes;
      }
    } else {
      metadata.delete(body);
      metadata.set(body, value);
    }
    return value;
  };
  return async (value, input) => {
    if (
      !Array.isArray(value?.sections) ||
      value.sections.some((row) => !natural(row?.s) || !hash.test(row.section))
    )
      throw unavailable();
    const entry = await read(value.context),
      output = await read(value.output),
      sections = [];
    for (const row of value.sections) sections.push({ s: row.s, section: (await read(row.section)).value });
    const product = validateProduct(
      { ...value, context: entry.value, output: output.value, sections },
      input,
    );
    return { product, contextIdentity: entry.identity };
  };
}

/** Persist the real accepted closed products in the existing packed unit-plan
 * object store. Placement ordinals/absolute Markdown positions are excluded. */
export async function saveAcceptedArticleSearch(store, projection, identity, { signal, work = {} } = {}) {
  const plan = nativeSearchProjectionPlan(projection);
  if (!plan || !plan.collisionIdentity || !packedRoot(store)) return null;
  const producer = identityOf(identity),
    objects = await openUnitPlanStore(store.root, locatorOf(identity), {
      write: true,
      signal,
      headerStore: store,
    });
  const binding = objects.bindingIdentity;
  const publications = new ContentPublicationBuffer(objects, {
      signal,
      onPublished: (entries, _, bytes) => {
        work.articleSearchObjectsSubmitted = (work.articleSearchObjectsSubmitted ?? 0) + entries.size;
        work.articleSearchPublicationBatches = (work.articleSearchPublicationBatches ?? 0) + 1;
        work.articleSearchPublicationPeakBytes = Math.max(work.articleSearchPublicationPeakBytes ?? 0, bytes);
        work.articleSearchPublicationPeakObjects = Math.max(
          work.articleSearchPublicationPeakObjects ?? 0,
          entries.size,
        );
      },
    }),
    put = (value, ordered = false) => {
      // Seed row property order is output data. Preserve the canonical producer's
      // JSON order instead of sorting rows through the metadata serializer.
      return publications.append(ordered ? JSON.stringify(value) : canonical(value));
    };
  const save = async (node) => {
    if (!node) return null;
    signal?.throwIfAborted();
    if (node.left) {
      const left = await save(node.left),
        right = await save(node.right);
      if (!left) return right;
      if (!right) return left;
      return {
        body: await put({
          version: 1,
          kind: "article-search-branch",
          count: left.count + right.count,
          left,
          right,
        }),
        count: left.count + right.count,
      };
    }
    const group = node.value,
      input = group.searchInput;
    if (!input || !group.output || typeof group.folded !== "boolean") return null;
    let product;
    if (
      group.accepted &&
      group.projected === group.accepted.rows &&
      group.accepted.storageIdentity === binding
    ) {
      product = group.accepted.reference;
      work.articleSearchProductLeavesReused = (work.articleSearchProductLeavesReused ?? 0) + 1;
    } else {
      const seen = new Set(),
        sections = [];
      for (const row of group.projected)
        if (!seen.has(row.s)) {
          seen.add(row.s);
          sections.push({ s: row.s, section: plan.sections[row.s] });
        }
      const value = {
        version: group.projected.some((row) => row.folds !== undefined) ? 2 : 1,
        kind: "closed-article-search",
        scope: input.scope,
        input: input.key,
        context: group.context,
        output: group.output,
        folded: group.folded,
        headings: group.headings,
        sections,
        edits: group.edits,
        rows: group.projected,
      };
      validateProduct(value, input);
      const sectionReferences = [];
      for (const row of value.sections)
        sectionReferences.push({ s: row.s, section: await put(row.section, true) });
      product = await put(
        {
          ...value,
          context: await put(value.context),
          output: await put(value.output),
          sections: sectionReferences,
        },
        true,
      );
      work.articleSearchProductRowsSerialized =
        (work.articleSearchProductRowsSerialized ?? 0) + group.projected.length;
    }
    return {
      body: await put({ version: 1, kind: "article-search-leaf", count: 1, input, product }),
      count: 1,
    };
  };
  const root = await save(plan.root);
  if (!root) return null;
  await publications.flush();
  signal?.throwIfAborted();
  if (objects.bindingIdentity !== binding)
    throw Object.assign(Error("accepted search container changed during publication"), {
      code: "UNIT_DIRECTORY_CONCURRENT",
    });
  const header = {
    version: 1,
    kind: "article-accepted-search",
    producer,
    objects: objects.locator,
    root,
    collision: plan.collisionIdentity,
  };
  const body = await store.put(canonical(header));
  return Object.freeze({ version: 1, kind: header.kind, body, producer });
}

/** A decoded directory offers current-input products only. It grants no page
 * resource authority; ordinary unit readers still admit the current resources. */
export async function readAcceptedArticleSearch(
  store,
  reference,
  identity,
  inputs,
  collision,
  { signal, work = {}, onObject, maxBytes = 64 * 2 ** 20 } = {},
) {
  if (!packedRoot(store) || !validReference(reference) || reference.producer !== identityOf(identity))
    return null;
  try {
    const bytes = await store.get(reference.body);
    if (!bytes) throw unavailable();
    const header = JSON.parse(bytes),
      locator = locatorOf(identity);
    if (
      header?.version !== 1 ||
      header.kind !== reference.kind ||
      header.producer !== reference.producer ||
      canonical(header.objects) !== canonical(locator) ||
      !hash.test(header.collision)
    )
      throw unavailable();
    if (header.collision !== collision) {
      work.articleSearchCollisionMisses = (work.articleSearchCollisionMisses ?? 0) + 1;
      return null;
    }
    const objects = await openUnitPlanStore(store.root, locator, { signal, headerStore: store, onObject });
    if (!natural(maxBytes)) throw unavailable();
    const binding = objects.bindingIdentity;
    let charge = bytes.length;
    const chargeBytes = (length) => {
      charge += length;
      if (charge > maxBytes) {
        work.articleSearchBudgetMisses = (work.articleSearchBudgetMisses ?? 0) + 1;
        throw unavailable();
      }
    };
    const hydrate = productReader(objects, { charge: chargeBytes });
    const products = new Map(),
      seen = new Set();
    const visit = async (ref, depth = 0) => {
      signal?.throwIfAborted();
      if (
        !ref ||
        !hash.test(ref.body) ||
        !natural(ref.count) ||
        !ref.count ||
        depth > 64 ||
        seen.has(ref.body)
      )
        throw unavailable();
      seen.add(ref.body);
      const bytes = await objects.get(ref.body);
      if (!bytes) throw unavailable();
      chargeBytes(bytes.length);
      const value = JSON.parse(bytes);
      if (value?.version !== 1 || value.count !== ref.count) throw unavailable();
      if (value.kind === "article-search-branch") {
        if (!value.left || !value.right || value.left.count + value.right.count !== ref.count)
          throw unavailable();
        await visit(value.left, depth + 1);
        await visit(value.right, depth + 1);
      } else {
        if (
          value.kind !== "article-search-leaf" ||
          value.count !== 1 ||
          typeof value.input?.scope !== "string" ||
          !hash.test(value.input.key) ||
          !natural(value.input.htmlUnits) ||
          !hash.test(value.product)
        )
          throw unavailable();
        const input = inputs.get(value.input.scope);
        if (input && input.key === value.input.key) {
          if (products.has(input.scope)) throw unavailable();
          const bytes = await objects.get(value.product);
          if (!bytes) throw unavailable();
          chargeBytes(bytes.length);
          const { product, contextIdentity } = await hydrate(JSON.parse(bytes), input);
          products.set(
            input.scope,
            Object.freeze({
              ...product,
              reference: value.product,
              storageIdentity: binding,
              contextIdentity,
            }),
          );
          work.articleSearchProductsRestored = (work.articleSearchProductsRestored ?? 0) + 1;
        }
      }
      seen.delete(ref.body);
    };
    await visit(header.root);
    if (objects.bindingIdentity !== binding) throw unavailable();
    return Object.freeze({
      get(input, context, currentCollision) {
        if (currentCollision !== collision) return null;
        const product = input && products.get(input.scope);
        return product && product.input === input.key && product.contextIdentity === canonical(context)
          ? product
          : null;
      },
    });
  } catch (error) {
    if (
      error.code === "ARTICLE_SEARCH_UNAVAILABLE" ||
      error.code === "UNIT_PLAN_INVALID" ||
      error instanceof SyntaxError
    ) {
      work.articleSearchRestoreMisses = (work.articleSearchRestoreMisses ?? 0) + 1;
      return null;
    }
    throw error;
  }
}

/** Typed retention follows this optional derived forest without restoring a
 * native search/page capability or depending on any historical source offset. */
export async function retainAcceptedArticleSearch(store, reference, { onObject, signal } = {}) {
  if (!packedRoot(store) || !validReference(reference)) return false;
  const scopes = new DistinctKeySpool(store.root, signal);
  try {
    const bytes = await store.get(reference.body);
    if (!bytes) throw unavailable();
    const header = JSON.parse(bytes),
      locator = { version: 1, kind: "unit-plan-catalogue", identity: reference.producer };
    if (
      header?.version !== 1 ||
      header.kind !== reference.kind ||
      header.producer !== reference.producer ||
      canonical(header.objects) !== canonical(locator) ||
      !hash.test(header.collision)
    )
      throw unavailable();
    const objects = await openUnitPlanStore(store.root, locator, { signal, headerStore: store, onObject });
    const binding = objects.bindingIdentity;
    const seen = new Set(),
      hydrate = productReader(objects);
    const visit = async (ref, depth = 0) => {
      if (
        !ref ||
        !hash.test(ref.body) ||
        !natural(ref.count) ||
        !ref.count ||
        depth > 64 ||
        seen.has(ref.body)
      )
        throw unavailable();
      seen.add(ref.body);
      signal?.throwIfAborted();
      const bytes = await objects.get(ref.body);
      if (!bytes) throw unavailable();
      const node = JSON.parse(bytes);
      if (node?.version !== 1 || node.count !== ref.count) throw unavailable();
      if (node.kind === "article-search-branch") {
        if (!node.left || !node.right || node.left.count + node.right.count !== ref.count)
          throw unavailable();
        await visit(node.left, depth + 1);
        await visit(node.right, depth + 1);
      } else {
        const input = node.input;
        if (
          node.kind !== "article-search-leaf" ||
          node.count !== 1 ||
          typeof input?.scope !== "string" ||
          !hash.test(input.key) ||
          !natural(input.htmlUnits) ||
          !hash.test(node.product) ||
          !(await scopes.claim(input.scope))
        )
          throw unavailable();
        const bytes = await objects.get(node.product);
        if (!bytes) throw unavailable();
        await hydrate(JSON.parse(bytes), input);
      }
      seen.delete(ref.body);
    };
    await visit(header.root);
    if (objects.bindingIdentity !== binding) throw unavailable();
    return true;
  } catch (error) {
    if (
      error.code === "ARTICLE_SEARCH_UNAVAILABLE" ||
      error.code === "UNIT_PLAN_INVALID" ||
      error instanceof SyntaxError
    )
      return false;
    throw error;
  } finally {
    await scopes.dispose();
  }
}
