import { canonical, immutable } from "./value-runtime.mjs";
const capturedPlans = new WeakSet();
import { measuredSequence } from "./measured-sequence-runtime.mjs";
const orders = new WeakMap();
const allocations = new WeakMap();
const sequence = measuredSequence({
  leaf: (value) => ({ value, span: value.gap + value.length, groups: Number(Boolean(value.group)) }),
  branch: (left, right) => ({ span: left.span + right.span, groups: left.groups + right.groups }),
});
function orderOf(plan) {
  let root = orders.get(plan);
  if (root !== undefined) return root;
  let end = 0;
  const groups = new Map((plan.compilationUnits ?? []).map((group) => [group.occurrences[0], group]));
  const rows = plan.units.map((unit) => {
    const gap = unit.start === null ? 0 : unit.start - end;
    const length = unit.start === null ? 0 : unit.end - unit.start;
    if (unit.start !== null) end = unit.end;
    return { unit, gap, length, group: groups.get(unit.occurrence) ?? null };
  });
  root = sequence.capture(rows);
  orders.set(plan, root);
  return root;
}
function located(root, index) {
  if (!root || !Number.isSafeInteger(index) || index < 0 || index >= root.count)
    throw Error("invalid document unit index");
  let prefix = 0;
  while (root.left) {
    if (index < root.left.count) root = root.left;
    else {
      index -= root.left.count;
      prefix += root.left.span;
      root = root.right;
    }
  }
  const { unit, gap, length } = root.value;
  return {
    row: root.value,
    unit:
      unit.start === null
        ? unit
        : Object.freeze({
            ...unit,
            start: prefix + gap,
            end: prefix + gap + length,
          }),
  };
}
export function documentPlanUnitAt(plan, index) {
  if (!capturedPlans.has(plan)) plan = captureDocumentPlan(plan);
  return located(orderOf(plan), index).unit;
}
/** Resolve one author offset through the same measured order tree. Gaps and
 * generated zero-length nodes have no authored content; no compatibility
 * units array is materialized after an insertion or relocation. */
export function documentPlanUnitContaining(plan, offset) {
  if (!Number.isSafeInteger(offset) || offset < 0) throw Error("invalid document source offset");
  if (!capturedPlans.has(plan)) plan = captureDocumentPlan(plan);
  let node = orderOf(plan),
    prefix = 0;
  if (!node || offset >= node.span) return null;
  while (node.left) {
    if (offset < prefix + node.left.span) node = node.left;
    else {
      prefix += node.left.span;
      node = node.right;
    }
  }
  const { unit, gap, length } = node.value,
    start = prefix + gap,
    end = start + length;
  if (unit.start === null || offset < start || offset >= end) return null;
  return unit.start === start && unit.end === end ? unit : Object.freeze({ ...unit, start, end });
}
/** Change one admitted unit's gap and span without rewriting its suffix.
 * Public arrays remain a lazy serialization/compatibility boundary. */
export function relocateDocumentPlanUnit(plan, index, start, end, onMaterialize) {
  if (!capturedPlans.has(plan)) plan = captureDocumentPlan(plan);
  const root = orderOf(plan),
    old = located(root, index);
  const gap = old.row.gap + start - old.unit.start;
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    end < start ||
    old.unit.start === null ||
    !Number.isSafeInteger(gap) ||
    gap < 0
  )
    throw Error("invalid document unit relocation");
  // The previous positioned unit ends at old.start-old.gap. A nonnegative
  // new gap preserves that boundary; suffix positions shift by end-old.end.
  const next = sequence.replace(root, index, { ...old.row, gap, length: end - start });
  return viewOrder(plan, next, onMaterialize);
}

function viewOrder(plan, next, onMaterialize, serial = allocationLimit(plan)) {
  let units, groups;
  const result = Object.freeze({
    version: plan.version,
    document: plan.document,
    title: plan.title,
    sections: plan.sections,
    get units() {
      if (!units) {
        const rows = [];
        const walk = (node, prefix) => {
          if (!node) return;
          if (node.left) {
            walk(node.left, prefix);
            walk(node.right, prefix + node.left.span);
            return;
          }
          const { unit, gap, length } = node.value;
          rows.push(
            unit.start === null
              ? unit
              : Object.freeze({ ...unit, start: prefix + gap, end: prefix + gap + length }),
          );
        };
        walk(next, 0);
        units = Object.freeze(rows);
        onMaterialize?.(rows.length);
      }
      return units;
    },
    ...(plan.version === 2
      ? {
          get compilationUnits() {
            if (!groups) {
              const rows = [],
                walk = (node) => {
                  if (!node?.groups) return;
                  if (node.left) {
                    walk(node.left);
                    walk(node.right);
                  } else rows.push(node.value.group);
                };
              walk(next);
              groups = Object.freeze(rows);
            }
            return groups;
          },
        }
      : {}),
  });
  orders.set(result, next);
  allocations.set(result, serial);
  capturedPlans.add(result);
  return result;
}
function occurrenceSerial(plan, identity) {
  const prefix = plan.document + "#unit-b";
  if (!identity.startsWith(prefix)) return null;
  const digits = identity.slice(prefix.length),
    value = Number.parseInt(digits, 36);
  return /^[0-9a-z]+$/.test(digits) &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value.toString(36) === digits &&
    Number.isSafeInteger(value + 1)
    ? value
    : null;
}
function allocationLimit(plan) {
  if (allocations.has(plan)) return allocations.get(plan);
  let next = 0;
  for (const unit of plan.units) {
    const serial = occurrenceSerial(plan, unit.occurrence);
    if (serial === null) {
      next = null;
      break;
    }
    next = Math.max(next, serial + 1);
  }
  allocations.set(plan, next);
  return next;
}
const scopeError = () =>
  Object.assign(Error("document plan splice is not a closed native occurrence range"), {
    code: "DOCUMENT_PLAN_SCOPE_UNAVAILABLE",
  });

/** Structural updates require whole compilation groups. Stable syntax IDs are
 * monotone allocations: newly introduced IDs must exceed the accepted frontier,
 * or belong to the removed range. This proves global uniqueness without scanning
 * retained occurrences; foreign/opaque IDs keep the complete validation path. */
export function spliceDocumentPlanUnits(plan, from, remove, patch, followingStart, onMaterialize) {
  plan = captureDocumentPlan(plan);
  patch = captureDocumentPlan(patch);
  if (
    plan.version !== 2 ||
    patch.version !== 2 ||
    patch.document !== plan.document ||
    patch.title !== plan.title ||
    canonical(patch.sections) !== canonical(plan.sections)
  )
    throw scopeError();
  const root = orderOf(plan),
    limit = allocationLimit(plan);
  if (
    limit === null ||
    !Number.isSafeInteger(from) ||
    !Number.isSafeInteger(remove) ||
    from < 0 ||
    remove < 0 ||
    from + remove > (root?.count ?? 0)
  )
    throw scopeError();
  const atStart = from < (root?.count ?? 0) ? located(root, from) : null;
  const atEnd = from + remove < (root?.count ?? 0) ? located(root, from + remove) : null;
  if ((atStart && !atStart.row.group) || (atEnd && !atEnd.row.group)) throw scopeError();
  const removed = new Set();
  for (let i = from; i < from + remove; i++) removed.add(located(root, i).unit.occurrence);
  let nextSerial = limit;
  for (const unit of patch.units) {
    const serial = occurrenceSerial(plan, unit.occurrence);
    if (serial === null || (!removed.has(unit.occurrence) && serial < limit) || unit.start === null)
      throw scopeError();
    nextSerial = Math.max(nextSerial, serial + 1);
  }
  const [before, rest] = sequence.split(root, from),
    [, tail] = sequence.split(rest, remove);
  let cursor = before?.span ?? 0;
  const groups = new Map(patch.compilationUnits.map((group) => [group.occurrences[0], group]));
  const rows = patch.units.map((unit) => {
    const gap = unit.start - cursor,
      length = unit.end - unit.start;
    if (gap < 0) throw scopeError();
    cursor = unit.end;
    return { unit, gap, length, group: groups.get(unit.occurrence) ?? null };
  });
  let after = tail;
  if (after) {
    if (!Number.isSafeInteger(followingStart) || followingStart < cursor) throw scopeError();
    const row = located(after, 0).row;
    after = sequence.replace(after, 0, { ...row, gap: followingStart - cursor });
  }
  const next = sequence.join(sequence.join(before, sequence.capture(rows)), after);
  return viewOrder(plan, next, onMaterialize, nextSerial);
}

export function isDocumentPlan(value) {
  if (capturedPlans.has(value)) return true;
  if (!value || typeof value !== "object") return false;
  const plan = value;
  if (
    ![1, 2].includes(plan.version) ||
    typeof plan.document !== "string" ||
    !plan.document ||
    !(plan.title === null || typeof plan.title === "string") ||
    !Array.isArray(plan.sections) ||
    !Array.isArray(plan.units)
  )
    return false;
  const sections = new Set();
  for (const entry of plan.sections) {
    if (
      !Array.isArray(entry) ||
      entry.length !== 2 ||
      typeof entry[0] !== "string" ||
      !entry[0] ||
      sections.has(entry[0]) ||
      !entry[1] ||
      typeof entry[1] !== "object" ||
      Array.isArray(entry[1]) ||
      entry[1].id !== entry[0]
    )
      return false;
    sections.add(entry[0]);
  }
  let end = 0;
  const occurrences = new Set();
  for (const unit of plan.units) {
    if (
      !unit ||
      typeof unit.occurrence !== "string" ||
      !unit.occurrence ||
      occurrences.has(unit.occurrence) ||
      typeof unit.kind !== "string" ||
      !unit.kind ||
      !(unit.section === null || sections.has(unit.section))
    )
      return false;
    occurrences.add(unit.occurrence);
    if (unit.start === null || unit.end === null) {
      if (unit.start !== null || unit.end !== null) return false;
    } else {
      if (
        !Number.isSafeInteger(unit.start) ||
        !Number.isSafeInteger(unit.end) ||
        unit.start < end ||
        unit.end < unit.start
      )
        return false;
      end = unit.end;
    }
  }
  if (plan.version === 2) {
    if (!Array.isArray(plan.compilationUnits)) return false;
    const ids = new Set();
    let ordinal = 0;
    for (const unit of plan.compilationUnits) {
      if (
        !unit ||
        typeof unit.id !== "string" ||
        !unit.id ||
        ids.has(unit.id) ||
        !["block", "context-source", "region"].includes(unit.kind) ||
        !Array.isArray(unit.occurrences) ||
        !unit.occurrences.length ||
        unit.occurrences.length !== (unit.kind === "context-source" ? 2 : 1)
      )
        return false;
      ids.add(unit.id);
      for (const occurrence of unit.occurrences)
        if (occurrence !== plan.units[ordinal++]?.occurrence) return false;
      if (unit.kind === "context-source" && plan.units[ordinal - 2].kind !== "code:context") return false;
    }
    if (ordinal !== plan.units.length) return false;
  }
  try {
    canonical(plan);
  } catch {
    return false;
  }
  return true;
}

export function captureDocumentPlan(value) {
  if (!isDocumentPlan(value)) throw Error("invalid document plan");
  if (capturedPlans.has(value)) return value;
  // Preserve section metadata serialization order, not just canonical identity.
  const plan = immutable(structuredClone(value));
  capturedPlans.add(plan);
  allocationLimit(plan);
  orderOf(plan);
  return plan;
}
