import { projectArticleSearch } from "../../../render/search/project-article-search.mjs";
import { allocateSearchOwner } from "../../../scripts/search/search-owner-allocation.mjs";
import { htmlSearchAdapter } from "../../../scripts/search/search-html-adapter.mjs";
import { articleSearchCollisionKey } from "./article-search-input.mjs";
import { searchSectionIdentity } from "../../../src/shared/search/search-projection.mjs";
import { measuredSequence } from "../../kernel/measured-sequence-runtime.mjs";
import { captureSearchProjectionPlan } from "../../search/projection/search-projection-plan.mjs";
import { captureArticleSearchHashCounts } from "./article-search-hash-counts.mjs";

const attr = htmlSearchAdapter.attr;
const joinedIdentities = new WeakMap();
function joinIdentity(left, right) {
  let pairs = joinedIdentities.get(left);
  if (!pairs) {
    pairs = new WeakMap();
    joinedIdentities.set(left, pairs);
  }
  let value = pairs.get(right)?.deref();
  if (!value) {
    value = Object.freeze({});
    pairs.set(right, new WeakRef(value));
  }
  return value;
}
const sequence = measuredSequence({
  leaf: (value) => ({ value, indexIdentity: value.indexIdentity, indexRows: value.projected?.length ?? 0 }),
  branch: (left, right) => ({
    indexIdentity: joinIdentity(left.indexIdentity, right.indexIdentity),
    indexRows: left.indexRows + right.indexRows,
  }),
});
const seedSequence = measuredSequence({
  leaf: (value) => ({ value, indexRows: value.projected.length }),
  branch: (left, right) => ({ indexRows: left.indexRows + right.indexRows }),
});
const sameIndexRow = (a, b) =>
  a && b && ["id", "txt", "s", "role", "folded", "kind", "source"].every((key) => a[key] === b[key]);
const sameSeedRow = (a, b) =>
  sameIndexRow(a, b) &&
  JSON.stringify(a.folds) === JSON.stringify(b.folds) &&
  a.o === b.o &&
  a.a.length === b.a.length &&
  a.a.every((value, index) => value === b.a[index]);
const sameRows = (a, b, compare) =>
  a?.length === b?.length && a.every((row, index) => compare(row, b[index]));
const sectionKey = searchSectionIdentity;
const textKey = (id) => id.slice(0, id.lastIndexOf("-"));
const headings = (view) => JSON.stringify(view.value.events.filter((event) => event.kind === "heading"));
const sameState = (a, b) => a.ordinal === b.ordinal && a.next === b.next;
function groupAt(root, index) {
  while (root.left) {
    if (index < root.left.count) root = root.left;
    else {
      index -= root.left.count;
      root = root.right;
    }
  }
  return root.value;
}
function* groups(root) {
  if (!root) return;
  if (root.left) {
    yield* groups(root.left);
    yield* groups(root.right);
  } else yield root.value;
}
const descriptor = (owner, identity) =>
  Object.freeze({
    owner,
    identity,
    id: attr(owner, "id"),
    marked: attr(owner, "data-search-owner") !== null,
    at: owner.sourceCodeLocation.startTag.endOffset - 1,
  });
const counters = () => ({
  searchPlanUnitsAnalyzed: 0,
  searchPlanGroupsReprojected: 0,
  searchPlanSegmentsReprojected: 0,
  searchPlanOwnersAllocated: 0,
  searchPlanHashPostingsVisited: 0,
  searchPlanNodesChanged: 0,
  searchPlanFullCaptures: 0,
  searchPlanRowsExported: 0,
  searchPlanAcceptedGroupsInherited: 0,
  searchPlanAcceptedRowsInherited: 0,
  searchPlanCompactNodesChanged: 0,
  searchPlanCompactGroupsInherited: 0,
  searchPlanCompactGroupsSpliced: 0,
  searchPlanSeedNodesChanged: 0,
  searchPlanSeedGroupsInherited: 0,
  searchPlanSeedGroupsSpliced: 0,
});

/** A page-owned index of closed search contributions. Text/metadata analysis,
 * public owner allocation and duplicate-text placement have separate inputs.
 * Native owner/text identities belong to a contribution and local slot. Only
 * unowned HTML retains duplicate-prefix and dense allocation transitions.
 *
 * The literal shell certifies parent visibility, heading order and metadata
 * ancestry. A changed shell/heading boundary re-enters the canonical traversal;
 * it never reuses an old context on the basis of similar text. JSON arrays are
 * materialized only when an output consumer explicitly requests the projection.
 */
export class ArticleSearchPlan {
  #root = null;
  #compactRoot = null;
  #compactGroups = [];
  #seedRoot = null;
  #seedGroups = [];
  #groups = new Map();
  #units = new Map();
  #owners = new WeakMap();
  #ownerUsers = new Map();
  #bindings = new Map();
  #hashes = new Map();
  #postings = new Map();
  #hashCountChanges = new Map();
  #hashCountSnapshot = null;
  #hashCountComplete = false;
  #hashCountCompatible = true;
  #sections = [];
  #sectionKeys = new Map();
  #literalGroups = new Set();
  #literalIdentity = Object.freeze({});
  #collisionRevision;
  #reservations;
  #sectionOccurrences = new Map();
  #sectionFirst = new Map();
  #sectionLayout(patches, apply = false) {
    const firsts = (raw) => {
      const out = new Map();
      raw.forEach((entry, index) => {
        if (!out.has(entry.record.s)) out.set(entry.record.s, index);
      });
      return out;
    };
    const changes = new Map();
    for (const group of patches) {
      const before = firsts(this.#groups.get(group.index).raw),
        after = firsts(group.raw);
      for (const section of new Set([...before.keys(), ...after.keys()])) {
        if (before.get(section) === after.get(section)) continue;
        if (!changes.has(section)) changes.set(section, new Map());
        changes.get(section).set(group.index, after.get(section) ?? null);
      }
    }
    const compare = (a, b) => a[0] - b[0] || a[1] - b[1],
      nextFirst = new Map();
    for (const [section, delta] of changes) {
      const old = this.#sectionFirst.get(section);
      let first = old && (!delta.has(old[0]) || delta.get(old[0]) === old[1]) ? old : null;
      if (!first)
        for (const [group, index] of this.#sectionOccurrences.get(section) ?? []) {
          const at = delta.has(group) ? delta.get(group) : index;
          if (at !== null && (!first || compare([group, at], first) < 0)) first = [group, at];
        }
      for (const [group, index] of delta)
        if (index !== null && (!first || compare([group, index], first) < 0)) first = [group, index];
      if (!first) return false;
      nextFirst.set(section, first);
    }
    for (const [section, first] of nextFirst) {
      const previous = nextFirst.get(section - 1) ?? this.#sectionFirst.get(section - 1);
      const following = nextFirst.get(section + 1) ?? this.#sectionFirst.get(section + 1);
      if ((previous && compare(previous, first) >= 0) || (following && compare(first, following) >= 0))
        return false;
    }
    if (apply)
      for (const [section, delta] of changes) {
        const current = this.#sectionOccurrences.get(section);
        for (const [group, index] of delta)
          if (index === null) current.delete(group);
          else current.set(group, index);
        this.#sectionFirst.set(section, nextFirst.get(section));
      }
    return true;
  }
  clear() {
    this.#root = null;
    this.#groups = new Map();
    this.#units = new Map();
    this.#owners = new WeakMap();
    this.#compactRoot = null;
    this.#compactGroups = [];
    this.#seedRoot = null;
    this.#seedGroups = [];
    this.#ownerUsers.clear();
    this.#bindings.clear();
    this.#hashes.clear();
    this.#postings.clear();
    this.#hashCountChanges.clear();
    this.#hashCountSnapshot = null;
    this.#hashCountComplete = false;
    this.#hashCountCompatible = true;
    this.#sectionOccurrences.clear();
    this.#sectionFirst.clear();
    this.#sections = [];
    this.#sectionKeys.clear();
    this.#literalGroups = new Set();
    this.#literalIdentity = Object.freeze({});
    this.#collisionRevision = undefined;
    this.#reservations = undefined;
  }
  #set(group, work) {
    this.#groups.set(group.index, group);
    if (this.#root)
      this.#root = sequence.replace(this.#root, group.index, group, () => work.searchPlanNodesChanged++);
  }
  #index(group, step) {
    const counts = new Map();
    // Legacy paragraph replacement proves global FNV numbering. Native scoped
    // IDs and restored closed products use their own accepted owner semantics.
    if (group.accepted) this.#hashCountCompatible = false;
    for (const entry of group.raw) {
      if (entry.identity) this.#hashCountCompatible = false;
      if (!entry.identity) counts.set(entry.hash, (counts.get(entry.hash) ?? 0) + 1);
      const users = this.#ownerUsers.get(entry.owner) ?? new Set();
      if (step > 0) users.add(group.index);
      else users.delete(group.index);
      if (users.size) this.#ownerUsers.set(entry.owner, users);
      else this.#ownerUsers.delete(entry.owner);
    }
    for (const [hash, count] of counts) {
      const values = this.#hashes.get(hash) ?? new Map();
      if (step > 0) values.set(group.index, count);
      else values.delete(group.index);
      if (values.size) this.#hashes.set(hash, values);
      else this.#hashes.delete(hash);
    }
    return counts;
  }
  #posting(hash, work) {
    let prefix = 0;
    const positions = new Map();
    for (const [index, count] of [...(this.#hashes.get(hash) ?? [])].sort((a, b) => a[0] - b[0])) {
      positions.set(index, prefix);
      prefix += count;
      work.searchPlanHashPostingsVisited++;
    }
    this.#hashCountChanges.set(hash, prefix);
    if (positions.size) this.#postings.set(hash, positions);
    else this.#postings.delete(hash);
    return positions;
  }
  #allocate(dirty, reservations, affected, work) {
    const scheduled = [...dirty].sort((a, b) => a - b);
    let cursor = 0;
    while (cursor < scheduled.length) {
      let index = scheduled[cursor++];
      while (index < this.#groups.size) {
        const group = this.#groups.get(index);
        const input = index ? this.#groups.get(index - 1).out : { ordinal: 0, next: 0 };
        const required = dirty.has(index);
        if (!required && sameState(input, group.in)) break;
        if (group.accepted) {
          this.#set(Object.freeze({ ...group, in: input, out: input }), work);
          index++;
          while (cursor < scheduled.length && scheduled[cursor] < index) cursor++;
          continue;
        }
        let state = { ...input };
        const allocated = group.owners.map((owner, ownerIndex) => {
          const value = allocateSearchOwner(owner, state, reservations);
          state = { ordinal: state.ordinal + Number(!owner.identity), next: value.next };
          const old = this.#bindings.get(owner.owner);
          if (!old || old.id !== value.id || old.addition !== value.addition)
            for (const user of this.#ownerUsers.get(owner.owner) ?? []) affected.add(user);
          this.#bindings.set(owner.owner, value);
          this.#owners.set(owner.owner, { group: index, index: ownerIndex });
          work.searchPlanOwnersAllocated++;
          return Object.freeze({ ...owner, ...value });
        });
        if (
          this.#literalGroups.has(index) &&
          (!group.allocated ||
            allocated.some(
              (owner, i) =>
                owner.id !== group.allocated[i]?.id || owner.addition !== group.allocated[i]?.addition,
            ))
        )
          this.#literalIdentity = Object.freeze({});
        this.#set(
          Object.freeze({
            ...group,
            in: input,
            out: state,
            allocated,
            // Owner identity follows first observation; HTML insertion order is
            // independently canonical. A parent may first appear after its child.
            edits: Object.freeze(
              allocated
                .map((owner) => Object.freeze({ at: owner.at, text: owner.addition }))
                .sort((a, b) => a.at - b.at),
            ),
          }),
          work,
        );
        index++;
        while (cursor < scheduled.length && scheduled[cursor] < index) cursor++;
      }
    }
  }
  #project(affected, work) {
    for (const index of affected) {
      const group = this.#groups.get(index),
        seen = new Map();
      if (group.accepted) continue;
      const projected = group.raw.map(({ record, owner, hash, identity }) => {
        let id = identity;
        if (!id) {
          const ordinal = (this.#postings.get(hash)?.get(index) ?? 0) + (seen.get(hash) ?? 0);
          seen.set(hash, (seen.get(hash) ?? 0) + 1);
          id = hash + "-" + ordinal;
        }
        const binding = this.#bindings.get(owner);
        if (!binding) throw Error("search contribution has no owner allocation");
        work.searchPlanSegmentsReprojected++;
        return record.id === id && record.o === binding.id
          ? record
          : Object.freeze({ ...record, id, o: binding.id });
      });
      work.searchPlanGroupsReprojected++;
      const unchanged =
        group.projected?.length === projected.length &&
        projected.every((row, i) => sameIndexRow(row, group.projected[i]));
      this.#set(
        Object.freeze({
          ...group,
          projected: Object.freeze(projected),
          indexIdentity: unchanged ? group.indexIdentity : Object.freeze({}),
          seedIdentity: sameRows(group.projected, projected, sameSeedRow)
            ? group.seedIdentity
            : Object.freeze({}),
        }),
        work,
      );
    }
  }
  #capture(article, options, work) {
    // A native view belongs to one claimed occurrence, even when several
    // occurrences share immutable unit content. Retain only its compact-row
    // witness; canonical traversal still determines every new owner/section.
    const previousGroups = this.#groups;
    const previousViews = new Map(
      [...this.#groups.values()].filter((group) => group.view).map((group) => [group.view, group]),
    );
    const compactRoot = this.#compactRoot,
      compactGroups = this.#compactGroups,
      seedRoot = this.#seedRoot,
      seedGroups = this.#seedGroups;
    this.clear();
    this.#compactRoot = compactRoot;
    this.#compactGroups = compactGroups;
    this.#seedRoot = seedRoot;
    this.#seedGroups = seedGroups;
    const { unitOf, viewOrdinal, viewAt } = options;
    const rows = [],
      byOwner = new Map();
    let literal;
    const create = (data) => {
      const group = { index: rows.length, owners: [], raw: [], ...data };
      rows.push(group);
      return group;
    };
    const result = projectArticleSearch(options.materialize?.() ?? article, {
      ...options,
      retainRecords: false,
      onContribution: (root, context) => {
        const ordinal = viewOrdinal(root);
        if (ordinal === undefined) return;
        const previous = previousViews.get(root);
        const searchInput = options.inputForView?.(root),
          accepted = options.acceptedProducts?.get(searchInput, context, options.collisionIdentity);
        const group = create({
          ordinal,
          context,
          searchInput,
          view: root,
          headings: accepted?.headings ?? headings(viewAt(ordinal)),
          ...(previous ? { projected: previous.projected, indexIdentity: previous.indexIdentity } : {}),
        });
        this.#units.set(ordinal, group.index);
        if (accepted) {
          group.accepted = accepted;
          return accepted;
        }
      },
      onAcceptedContribution: ({ node, product, rows: projected, remapped }) => {
        const group = rows[this.#units.get(viewOrdinal(node))];
        Object.assign(group, {
          projected,
          edits: product.edits,
          output: product.output,
          folded: product.folded,
          indexIdentity: Object.freeze({}),
        });
        work.searchPlanAcceptedGroupsInherited++;
        work.searchPlanAcceptedRowsInherited += projected.length;
        if (remapped) work.searchPlanSegmentsReprojected += projected.length;
      },
      onContributionEnd: (root, output, folded) => {
        const group = rows[this.#units.get(viewOrdinal(root))];
        if (group) {
          group.output = output;
          group.folded = folded;
        }
      },
      onOwner: ({ owner }) => {
        const ordinal = unitOf(owner);
        const group = ordinal === undefined ? (literal = create({})) : rows[this.#units.get(ordinal)];
        if (!group) throw Error("search owner precedes its contribution");
        group.owners.push(descriptor(owner, options.ownerIdentity?.(owner)));
        byOwner.set(owner, group);
        if (ordinal === undefined) this.#literalGroups.add(group.index);
      },
      onSegment: ({ segment, record, owner, sectionIdentity }) => {
        const ordinal = unitOf(owner);
        const group = ordinal === undefined ? (literal ?? create({})) : rows[this.#units.get(ordinal)];
        literal = undefined;
        if (!byOwner.has(owner) || !group) throw Error("unowned search observation");
        group.raw.push({
          record: Object.freeze(record),
          owner,
          hash: segment.identity ? null : textKey(segment.id),
          identity: segment.identity,
          sectionIdentity,
        });
      },
    });
    this.#sections = Object.freeze(
      result.sections.map((section) =>
        Object.freeze({ ...section, crumb: Object.freeze([...section.crumb]) }),
      ),
    );
    this.#sectionKeys = new Map(result.sections.map((section, index) => [sectionKey(section), index]));
    for (const group of rows) {
      this.#groups.set(group.index, Object.freeze(group));
      this.#index(group, 1);
      group.raw.forEach((entry, index) => {
        const section = entry.record.s;
        const occurrences = this.#sectionOccurrences.get(section) ?? new Map();
        if (!occurrences.has(group.index)) occurrences.set(group.index, index);
        this.#sectionOccurrences.set(section, occurrences);
        if (!this.#sectionFirst.has(section)) this.#sectionFirst.set(section, [group.index, index]);
      });
    }
    for (const hash of this.#hashes.keys()) this.#posting(hash, work);
    this.#hashCountComplete = true;
    const all = new Set(this.#groups.keys());
    this.#allocate(all, options.collisionIds, all, work);
    this.#project(all, work);
    // A restored product re-enters the current context traversal, but exact
    // output equality still owns the old compact/seed witnesses. Literal shell
    // groups may use the same ordinal only after comparing every output row.
    for (const [index, group] of this.#groups) {
      const before = previousViews.get(group.view) ?? previousGroups.get(index);
      this.#groups.set(
        index,
        Object.freeze({
          ...group,
          indexIdentity: sameRows(before?.projected, group.projected, sameIndexRow)
            ? before.indexIdentity
            : group.indexIdentity,
          seedIdentity: sameRows(before?.projected, group.projected, sameSeedRow)
            ? before.seedIdentity
            : Object.freeze({}),
        }),
      );
    }
    this.#root = sequence.capture([...this.#groups.values()]);
    this.#collisionRevision = options.collisionIds.revision;
    work.searchPlanFullCaptures++;
    work.searchPlanUnitsAnalyzed += this.#units.size - work.searchPlanAcceptedGroupsInherited;
  }
  #syncCompact(work) {
    const before = this.#compactGroups,
      after = [...groups(this.#root)];
    // Match accepted occurrence witnesses, never content hashes or ordinals.
    // Separate insertions/deletions leave the intervening native subtree owned.
    const positions = new Map(before.map((group, index) => [group.indexIdentity, index]));
    let previous = 0,
      next = 0,
      position = 0;
    while (previous < before.length || next < after.length) {
      if (
        previous < before.length &&
        next < after.length &&
        before[previous].indexIdentity === after[next].indexIdentity
      ) {
        previous++;
        next++;
        position++;
        work.searchPlanCompactGroupsInherited++;
        continue;
      }
      let end = next,
        at = before.length;
      for (; end < after.length; end++) {
        const candidate = positions.get(after[end].indexIdentity);
        if (candidate !== undefined && candidate >= previous) {
          at = candidate;
          break;
        }
      }
      const inserted = after.slice(next, end);
      this.#compactRoot = sequence.splice(
        this.#compactRoot,
        position,
        at - previous,
        inserted,
        () => work.searchPlanCompactNodesChanged++,
      );
      position += inserted.length;
      work.searchPlanCompactGroupsSpliced += inserted.length;
      previous = at;
      next = end;
    }
    // Unchanged leaves may retain old owner locators. Only compact consumers
    // receive this tree; the page seed and placement keep the current #root.
    this.#compactGroups = after;
  }
  #syncSeed(work) {
    const before = this.#seedGroups,
      after = [...groups(this.#root)];
    const positions = new Map(before.map((group, index) => [group.seedIdentity, index]));
    let previous = 0,
      next = 0,
      position = 0;
    while (previous < before.length || next < after.length) {
      if (
        previous < before.length &&
        next < after.length &&
        before[previous].seedIdentity === after[next].seedIdentity
      ) {
        previous++;
        next++;
        position++;
        work.searchPlanSeedGroupsInherited++;
        continue;
      }
      let end = next,
        at = before.length;
      for (; end < after.length; end++) {
        const candidate = positions.get(after[end].seedIdentity);
        if (candidate !== undefined && candidate >= previous) {
          at = candidate;
          break;
        }
      }
      const inserted = after.slice(next, end);
      this.#seedRoot = seedSequence.splice(
        this.#seedRoot,
        position,
        at - previous,
        inserted,
        () => work.searchPlanSeedNodesChanged++,
      );
      position += inserted.length;
      work.searchPlanSeedGroupsSpliced += inserted.length;
      previous = at;
      next = end;
    }
    this.#seedGroups = after;
  }
  project(article, options) {
    const work = counters(),
      previousCounts = this.#hashCountSnapshot;
    this.#hashCountChanges = new Map();
    this.#hashCountComplete = false;
    const { changed, viewAt, collisionIds, onWork } = options;
    const collisionIdentity = articleSearchCollisionKey(collisionIds);
    const analysis = {
      searchTextAnalysesComputed: 0,
      searchTextAnalysesReused: 0,
      searchTextCodeUnitsAnalyzed: 0,
      searchMetadataAnalyses: 0,
      searchContributionsComputed: 0,
      searchContributionsReused: 0,
      searchContributionEventsComputed: 0,
    };
    options = {
      ...options,
      collisionIdentity,
      onWork: (event) => {
        for (const [key, value] of Object.entries(event)) analysis[key] = (analysis[key] ?? 0) + value;
      },
    };
    const sameReservations =
      collisionIds.revision !== undefined
        ? collisionIds.revision === this.#collisionRevision
        : this.#reservations &&
          collisionIds.size === this.#reservations.size &&
          [...this.#reservations].every((id) => collisionIds.has(id));
    // Restored groups deliberately omit their canonical event/first-section
    // tables. Re-enter the checkpoint traversal when any group changes; the
    // same accepted products still bypass their bodies with current contexts.
    const hasAccepted = [...this.#groups.values()].some((group) => group.accepted);
    if (
      options.recapture ||
      !this.#root ||
      (hasAccepted && (!sameReservations || changed.size)) ||
      [...changed].some((ordinal) => {
        const group = this.#groups.get(this.#units.get(ordinal));
        return !group || group.accepted || group.headings !== headings(viewAt(ordinal));
      })
    ) {
      this.#capture(article, options, work);
    } else {
      // Analyze changed units before mutating any accepted index. An unsupported
      // section context causes a canonical capture, not partially accepted data.
      const patches = [];
      let unavailable = false;
      for (const ordinal of changed) {
        const group = this.#groups.get(this.#units.get(ordinal)),
          view = viewAt(ordinal),
          owners = [],
          raw = [];
        let output, folded;
        const local = projectArticleSearch(view.root, {
          ...options,
          retainRecords: false,
          context: group.context,
          onContribution: undefined,
          onContributionEnd: (_root, next, endFolded) => {
            output = next;
            folded = endFolded;
          },
          onOwner: ({ owner }) => owners.push(descriptor(owner, options.ownerIdentity?.(owner))),
          onSegment: ({ segment, record, owner, sectionIdentity }) =>
            raw.push({
              record,
              owner,
              hash: segment.identity ? null : textKey(segment.id),
              identity: segment.identity,
              sectionIdentity,
            }),
        });
        work.searchPlanUnitsAnalyzed++;
        const sections = local.sections.map((section) => this.#sectionKeys.get(sectionKey(section)));
        if (sections.some((index) => index === undefined)) {
          unavailable = true;
          break;
        }
        patches.push(
          Object.freeze({
            ...group,
            view: view.root,
            owners,
            accepted: null,
            output,
            folded,
            searchInput: options.inputForView?.(view.root),
            raw: raw.map((entry) => ({
              ...entry,
              record: Object.freeze({ ...entry.record, s: sections[entry.record.s] }),
            })),
          }),
        );
      }
      if (unavailable || !this.#sectionLayout(patches, true)) this.#capture(article, options, work);
      else {
        const affected = new Set(),
          hashChanges = new Map(),
          allocation = new Set();
        for (const group of patches) {
          const before = this.#groups.get(group.index);
          const oldCounts = this.#index(before, -1),
            newCounts = this.#index(group, 1);
          for (const owner of before.owners) this.#bindings.delete(owner.owner);
          this.#set(group, work);
          affected.add(group.index);
          allocation.add(group.index);
          for (const hash of new Set([...oldCounts.keys(), ...newCounts.keys()])) {
            const from = hashChanges.get(hash);
            if (oldCounts.get(hash) !== newCounts.get(hash))
              hashChanges.set(hash, Math.min(from ?? group.index, group.index));
          }
        }
        for (const hash of hashChanges.keys()) {
          const previous = this.#postings.get(hash);
          for (const [index, prefix] of this.#posting(hash, work))
            if (previous?.get(index) !== prefix) affected.add(index);
        }
        // Same counts retain their existing prefix positions, including hashes
        // whose spelling merely changed within this unit.
        if (!sameReservations) for (const index of this.#groups.keys()) allocation.add(index);
        this.#allocate(allocation, collisionIds, affected, work);
        this.#project(affected, work);
        this.#collisionRevision = collisionIds.revision;
      }
    }
    if (!this.#compactRoot && !this.#seedRoot) {
      // The first capture has no older row or locator witnesses to preserve.
      // Its immutable sequence already represents both sets of output rows.
      this.#compactGroups = this.#seedGroups = [...this.#groups.values()];
      this.#compactRoot = this.#seedRoot = this.#root;
    } else {
      this.#syncCompact(work);
      this.#syncSeed(work);
    }
    if (collisionIds.revision === undefined) this.#reservations = new Set(collisionIds);
    const root = this.#root,
      sections = this.#sections,
      units = this.#units,
      locations = this.#owners;
    const literalGroups = this.#literalGroups;
    let exported, literalEdits;
    const result = {
      sections,
      literalIdentity: this.#literalIdentity,
      get b() {
        if (!exported) {
          exported = Object.freeze([...groups(root)].flatMap((group) => group.projected));
          onWork?.({ searchPlanRowsExported: exported.length });
        }
        return exported;
      },
      recordsForUnit: (ordinal) => {
        const index = units.get(ordinal);
        return index === undefined ? Object.freeze([]) : groupAt(root, index).projected;
      },
      editsForUnit: (ordinal) => {
        const index = units.get(ordinal);
        return index === undefined ? [] : groupAt(root, index).edits;
      },
      scopeForUnit: (ordinal) => {
        const index = units.get(ordinal);
        return index === undefined ? null : (groupAt(root, index).searchInput?.scope ?? null);
      },
      get literalEdits() {
        if (!literalEdits) {
          literalEdits = Object.freeze(
            [...literalGroups]
              .flatMap((index) => groupAt(root, index).allocated)
              .filter((owner) => owner.addition)
              .map((owner) => Object.freeze({ at: owner.at, to: owner.at, text: owner.addition }))
              .sort((a, b) => a.at - b.at),
          );
          onWork?.({ searchPlanLiteralEditsExported: literalEdits.length });
        }
        return literalEdits;
      },
      idForOwner: (owner) => {
        const location = locations.get(owner);
        return location && groupAt(root, location.group).allocated[location.index].id;
      },
    };
    onWork?.({
      ...analysis,
      ...work,
      searchPlanRetainedGroups: this.#groups.size,
      searchPlanRetainedOwners: this.#bindings.size,
      searchPlanRetainedHashes: this.#hashes.size,
    });
    this.#hashCountSnapshot = this.#hashCountCompatible
      ? captureArticleSearchHashCounts(previousCounts, root, this.#hashCountChanges, {
          complete: this.#hashCountComplete,
        })
      : null;
    this.#hashCountChanges.clear();
    return captureSearchProjectionPlan(Object.freeze(result), root, sections, this.#compactRoot, {
      collisionIdentity,
      hashCounts: this.#hashCountSnapshot,
      seedRoot: this.#seedRoot,
    });
  }
}
