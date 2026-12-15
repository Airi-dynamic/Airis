import { parseFragment } from "parse5";
import {
  SemanticPageState,
  preparedArticleUnits,
  isPreparedArticleRoot,
} from "../../semantic/article/semantic-page-state.mjs";
import { searchWebUnit } from "../search/web-search-unit.mjs";
import { nativeUnitDelivery } from "./unit-delivery-reader.mjs";
import { placeUnitDelivery } from "./unit-delivery.mjs";
import { immutable } from "../../kernel/value-runtime.mjs";
import { retainSearchContribution } from "../../search/projection/search-contribution.mjs";
import { materializeArticleShell } from "../article-shell.mjs";
import { ArticleCollisionIndex } from "../article-facts.mjs";
import { ArticleSearchPlan } from "../search/article-search-plan.mjs";
import { captureArticleDeliveryPlan, captureArticlePublicPlan } from "../article-delivery-plan.mjs";
import { readAcceptedArticleSearch } from "../search/article-search-store.mjs";
import {
  searchScopeForUnit,
  articleSearchUnitInput,
  articleSearchCollisionKey,
} from "../search/article-search-input.mjs";
import { nativeSearchUnitFacts } from "../../search/projection/search-unit-facts.mjs";

/** A worker/page-owned assembly state, not a second rendering pipeline.
 * Only authenticated immutable native products can keep occurrence views and
 * placement. External/transported envelopes use the ordinary lowering. */
export class UnitArticleState {
  preparation = new SemanticPageState();
  #source = null;
  #tree = null;
  #views = new Map();
  #viewsByContent = new WeakMap();
  #viewCount = 0;
  #viewCandidates = new WeakMap();
  #claimedViews = new WeakMap();
  #retiredViews = new Set();
  #changedShell = false;
  #scopedViews = false;
  #placements = new Map();
  #busy = false;
  #partCount = 0;
  #shell;
  #collisions = new ArticleCollisionIndex();
  #search = new ArticleSearchPlan();
  #searchDirty = new Set();
  #viewOrdinals = new WeakMap();
  #searchAdmitted = true;
  #assembly;
  #assemblyCandidate;
  #ownerOrdinals = new WeakMap();
  #acceptedProducts = null;
  reuseAssembly(root, work) {
    const old = this.#assembly;
    if (!root || !old || root.shell !== old.root.shell) return null;
    const changed = [];
    const visit = (before, after, ordinal) => {
      work.unitArticleOrderNodesVisited++;
      if (before === after) return true;
      if (
        before?.left &&
        after?.left &&
        before.left.count === after.left.count &&
        before.count === after.count
      )
        return (
          visit(before.left, after.left, ordinal) &&
          visit(before.right, after.right, ordinal + after.left.count)
        );
      if (!before || !after || before.left || after.left) return false;
      if (after.value.unit.delivery || after.value.unit.searchOnly) {
        const row = old.byOrdinal.get(ordinal);
        if (!row) return false;
        changed.push({ row, unit: after.value.unit });
      }
      return true;
    };
    if (!visit(old.root, root, 0)) return null;
    work.unitArticleOrderPartsInherited = root.count - changed.length;
    return { ...old, changed };
  }
  stageAssembly(root, records, source) {
    this.#assemblyCandidate = root
      ? {
          root,
          records,
          source,
          slots:
            this.#assembly?.source === source
              ? this.#assembly.slots
              : Object.freeze(records.map(({ ordinal, from, to }) => Object.freeze({ ordinal, from, to }))),
          byOrdinal:
            this.#assembly?.root.shell === root.shell
              ? this.#assembly.byOrdinal
              : new Map(records.map((row) => [row.ordinal, row])),
        }
      : null;
  }
  get deliveryPlan() {
    return this.#assembly?.deliveryPlan ?? null;
  }
  get publicPlan() {
    return this.#assembly?.publicPlan ?? null;
  }
  get pendingPublicPlan() {
    return this.#assemblyCandidate?.publicPlan ?? null;
  }
  stageDeliveryPlan(root, projection, paletteHtml, boundary) {
    if (this.#assemblyCandidate) {
      const { source, slots } = this.#assemblyCandidate;
      this.#assemblyCandidate.deliveryPlan = captureArticleDeliveryPlan(
        root,
        projection,
        paletteHtml,
        boundary,
        source,
        slots,
      );
      this.#assemblyCandidate.publicPlan =
        this.#assemblyCandidate.deliveryPlan ??
        captureArticlePublicPlan(root, projection, paletteHtml, boundary, source, slots);
    }
    return this.#assemblyCandidate?.deliveryPlan ?? null;
  }
  async restoreAcceptedSearch(root, store, accepted, { signal, force, onWork } = {}) {
    this.#acceptedProducts = null;
    if (!isPreparedArticleRoot(root) || force || !accepted?.reference) return;
    const inputs = new Map(),
      slots = new Map(),
      work = {};
    for (const unit of preparedArticleUnits(root)) {
      if (!unit.delivery && !unit.searchOnly) continue;
      const scope = searchScopeForUnit(unit, slots),
        input = articleSearchUnitInput(unit, scope);
      if (input) inputs.set(scope, input);
    }
    const collisions = this.collisions(root, work);
    this.#acceptedProducts = await readAcceptedArticleSearch(
      store,
      accepted.reference,
      accepted.identity,
      inputs,
      articleSearchCollisionKey(collisions),
      { signal, work },
    );
    onWork?.(work);
  }
  viewOrdinal(root) {
    return this.#viewOrdinals.get(root);
  }
  projectSearch(article, options) {
    if (!this.#searchAdmitted) {
      this.#search.clear();
      return null;
    }
    return this.#search.project(article, {
      ...options,
      acceptedProducts: this.#acceptedProducts,
      changed: this.#searchDirty,
      recapture: this.#changedShell,
      viewAt: (ordinal) => this.#views.get(ordinal),
      viewOrdinal: (root) => this.#viewOrdinals.get(root),
      unitOf: (owner) => this.#ownerOrdinals.get(owner),
    });
  }
  collisions(root, work) {
    if (this.#busy) throw Error("unit article assembly is already active");
    return this.#collisions.update(root, work);
  }
  shell(root, work) {
    if (this.#busy) throw Error("unit article assembly is already active");
    if (this.#shell?.root === root) {
      work.unitArticleShellInherited++;
      return this.#shell.value;
    }
    const value = materializeArticleShell(root);
    work.unitArticleShellUnitsMaterialized += root?.count ?? 0;
    this.#shell = { root, value };
    return value;
  }
  begin(source, work, changedOrdinals) {
    if (this.#busy) throw Error("unit article assembly is already active");
    this.#busy = true;
    this.#searchDirty = new Set();
    this.#searchAdmitted = true;
    this.#assemblyCandidate = null;
    this.#claimedViews = new WeakMap();
    this.#viewCandidates = new WeakMap();
    this.#retiredViews.clear();
    this.#changedShell = false;
    this.#scopedViews = changedOrdinals !== undefined;
    if (this.#scopedViews) {
      const eligible = new Map();
      for (const ordinal of changedOrdinals) {
        const entry = this.#views.get(ordinal);
        if (!entry) continue;
        const entries = eligible.get(entry.value) ?? [];
        entries.push(entry);
        eligible.set(entry.value, entries);
      }
      for (const [value, entries] of eligible) this.#viewCandidates.set(value, entries.values());
    }
    if (this.#source === source && this.#tree) {
      work.unitArticleSkeletonReused++;
      return this.#tree;
    }
    // Placement may change while immutable content stays valid. Retire only
    // occurrences not claimed by this assembly; repeated bodies stay distinct.
    this.#changedShell = true;
    for (const entry of this.#views.values()) this.#retiredViews.add(entry);
    work.unitArticleSkeletonParsed++;
    try {
      return parseFragment(source, { sourceCodeLocationInfo: true });
    } catch (error) {
      this.#busy = false;
      throw error;
    }
  }
  view(ordinal, unit, parent, onOwner, work, searchScope = null) {
    const native =
      nativeUnitDelivery(unit.value, unit.delivery) || nativeSearchUnitFacts(unit.value, unit.searchOnly);
    if (!native) this.#searchAdmitted = false;
    const previous = this.#views.get(ordinal);
    let entry = native && previous;
    if (
      entry &&
      (entry.value !== unit.value ||
        (this.#claimedViews.has(entry) && this.#claimedViews.get(entry) !== ordinal))
    )
      entry = null;
    if (!entry && native) {
      let candidates = this.#viewCandidates.get(unit.value);
      if (!candidates && !this.#scopedViews) {
        candidates = this.#viewsByContent.get(unit.value)?.values();
        if (candidates) this.#viewCandidates.set(unit.value, candidates);
      }
      for (let next = candidates?.next(); next && !next.done; next = candidates.next())
        if (!this.#claimedViews.has(next.value)) {
          entry = next.value;
          break;
        }
      if (entry) work.unitArticleViewsRelocated++;
    }
    if (!entry) {
      const owners = [];
      entry = { value: unit.value, root: null, owners, bindOwners: null };
      const root = searchWebUnit(unit.value, {
        offset: 0,
        parent,
        proof: unit.delivery ?? unit.searchOnly,
        defer: true,
        onOwner: (owner) => owners.push(owner),
        onMaterialize: () => {
          entry.onMaterialize?.();
          entry.bindOwners?.();
        },
      });
      entry.root = root;
      if (native) retainSearchContribution(root, unit.value, unit.delivery ?? unit.searchOnly);
      if (native) {
        const entries = this.#viewsByContent.get(unit.value) ?? new Set();
        entries.add(entry);
        this.#viewsByContent.set(unit.value, entries);
        this.#viewCount++;
      }
      work.unitArticleViewsBuilt++;
    } else {
      entry.root.parentNode = parent;
      work.unitArticleViewsReused++;
    }
    if (previous !== entry || entry.searchScope !== searchScope) {
      this.#searchDirty.add(ordinal);
      if (previous) this.#retiredViews.add(previous);
    }
    entry.searchScope = searchScope;
    this.#claimedViews.set(entry, ordinal);
    if (native) this.#views.set(ordinal, entry);
    else this.#views.delete(ordinal);
    this.#viewOrdinals.set(entry.root, ordinal);
    entry.onMaterialize = () => work.unitArticleViewBodiesBuilt++;
    entry.bindOwners = () => {
      for (const [local, owner] of entry.owners.entries()) {
        this.#ownerOrdinals.set(owner, ordinal);
        onOwner(owner, local);
      }
    };
    entry.bindOwners();
    return entry.root;
  }
  place(ordinal, delivery, options, work) {
    // view() admitted the exact immutable value/delivery pair for this slot.
    const view = this.#views.get(ordinal);
    const native = view && nativeUnitDelivery(view.value, delivery);
    const old = native && this.#placements.get(ordinal);
    const same =
      old &&
      old.delivery === delivery &&
      old.firstShard === options.firstShard &&
      old.edits.length === options.edits.length &&
      old.edits.every(
        (edit, index) => edit.at === options.edits[index].at && edit.text === options.edits[index].text,
      );
    if (same) {
      // Resource tickets still belong to the current authenticated reader.
      // Replay the small reference list, never retain an old filesystem proof.
      let compatible = true;
      for (const resource of old.resources) {
        const file = options.emitReference(resource.body, resource.bytes, resource.kind);
        compatible &&= file === resource.file;
      }
      if (compatible) {
        work.unitArticlePlacementsReused++;
        return old.result;
      }
    }
    const resources = [];
    const result = placeUnitDelivery(delivery, {
      ...options,
      emitReference: (body, bytes, kind) => {
        const file = options.emitReference(body, bytes, kind);
        resources.push({ body, bytes, kind, file });
        return file;
      },
    });
    if (native)
      this.#placements.set(ordinal, {
        delivery,
        firstShard: options.firstShard,
        edits: options.edits.map((edit) => ({ at: edit.at, text: edit.text })),
        resources,
        result: immutable(result),
      });
    else this.#placements.delete(ordinal);
    work.unitArticlePlacementsBuilt++;
    return result;
  }
  end(source, tree, partCount, accepted, work) {
    this.#busy = false;
    if (this.#changedShell && accepted)
      for (const [ordinal, entry] of this.#views)
        if (this.#claimedViews.get(entry) !== ordinal) this.#views.delete(ordinal);
    if (!accepted) {
      this.clear();
      return;
    }
    this.#source = source;
    this.#tree = tree;
    this.#assembly = this.#assemblyCandidate;
    this.#assemblyCandidate = null;
    if (partCount < this.#partCount) {
      for (const [index, entry] of this.#views)
        if (index >= partCount) {
          this.#retiredViews.add(entry);
          this.#views.delete(index);
        }
      for (const index of this.#placements.keys()) if (index >= partCount) this.#placements.delete(index);
    }
    for (const entry of this.#retiredViews)
      if (this.#views.get(this.#claimedViews.get(entry)) !== entry)
        if (this.#viewsByContent.get(entry.value)?.delete(entry)) this.#viewCount--;
    this.#retiredViews.clear();
    this.#viewCandidates = new WeakMap();
    this.#partCount = partCount;
    if (work) {
      work.unitArticleResidentViews = this.#views.size;
      work.unitArticleIndexedViews = this.#viewCount;
    }
  }
  clear() {
    if (this.#busy) throw Error("cannot clear active unit article assembly");
    this.#source = null;
    this.#tree = null;
    this.#partCount = 0;
    this.#shell = undefined;
    this.#collisions.clear();
    this.#acceptedProducts = null;
    this.#search.clear();
    this.#searchDirty.clear();
    this.#viewOrdinals = new WeakMap();
    this.#assembly = null;
    this.#assemblyCandidate = null;
    this.#ownerOrdinals = new WeakMap();
    this.#views.clear();
    this.#viewCount = 0;
    this.#viewsByContent = new WeakMap();
    this.#viewCandidates = new WeakMap();
    this.#retiredViews.clear();
    this.#claimedViews = new WeakMap();
    this.#changedShell = false;
    this.#placements.clear();
    this.preparation.clear();
  }
}
export const newUnitArticleWork = () => ({
  unitArticleOrderNodesVisited: 0,
  unitArticleOrderPartsInherited: 0,
  unitArticleSkeletonNodesVisited: 0,
  unitArticleFactNodesVisited: 0,
  unitArticleFactLeavesRead: 0,
  unitArticleShellInherited: 0,
  unitArticleShellUnitsMaterialized: 0,
  unitArticleSkeletonParsed: 0,
  unitArticleSkeletonReused: 0,
  unitArticleViewsBuilt: 0,
  unitArticleViewBodiesBuilt: 0,
  unitArticleViewsRelocated: 0,
  unitArticleViewsReused: 0,
  unitArticlePlacementsBuilt: 0,
  unitArticlePlacementsReused: 0,
});
