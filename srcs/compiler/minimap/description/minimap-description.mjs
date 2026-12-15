/** Small immutable evidence connects an input snapshot to the ordinary native
 * font/layout producers. It contains no expanded resource HTML. */
import { canonical, keyOf } from "../../storage/content-identity.mjs";
import { minimapContentAddress } from "../delivery/minimap-content-address.mjs";
import { minimapResourceCssFacts } from "../delivery/minimap-cache-inputs.mjs";
const immutableResourceFacts = new WeakMap();
export function minimapDescriptionKeys(input, epoch) {
  return {
    canonical: keyOf("minimap-description/1", epoch, input.key),
    bound: keyOf("minimap-description/1", epoch, input.bound),
  };
}
export function captureMinimapDescription(resource, input, projected, headings) {
  let slots = null;
  if (projected.placement) {
    const unique = new Set(input.bindings);
    if (unique.size !== input.bindings.length) return null;
    slots = projected.placement.map((id) => input.bindings.indexOf(id));
    // A new producer can legitimately add a binding source. Until that source
    // has an input witness, perform normal description rather than guessing.
    if (slots.some((index) => index < 0)) return null;
  } else if (!input.bindings.length) slots = [];
  const addressResource = projected.addressResource ?? resource;
  if (!Object.isFrozen(resource))
    return {
      version: 1,
      resourceKey: keyOf(projected.resource),
      content: minimapContentAddress(addressResource),
      css: minimapResourceCssFacts(resource),
      headings,
      slots,
    };
  // Profiles share the actual immutable descriptor and its projected resources.
  // Only resource facts are shared; current heading evidence and placement-slot
  // validation above still belong to this particular input/binding occurrence.
  let facts = immutableResourceFacts.get(resource);
  if (!facts) {
    facts = { css: minimapResourceCssFacts(resource), keys: new WeakMap(), addresses: new WeakMap() };
    immutableResourceFacts.set(resource, facts);
  }
  if (!facts.keys.has(projected.resource)) facts.keys.set(projected.resource, keyOf(projected.resource));
  if (!facts.addresses.has(addressResource))
    facts.addresses.set(addressResource, minimapContentAddress(addressResource));
  return {
    version: 1,
    resourceKey: facts.keys.get(projected.resource),
    content: facts.addresses.get(addressResource),
    css: facts.css,
    headings,
    slots,
  };
}
export function bindMinimapDescription(metadata, input) {
  if (metadata.slots === null) return { valid: true, placement: undefined };
  if (metadata.slots.some((index) => index >= input.bindings.length)) return { valid: false };
  return {
    valid: true,
    placement: metadata.slots.length ? metadata.slots.map((index) => input.bindings[index]) : undefined,
  };
}
export const sameMinimapDescription = (before, after) => canonical(before) === canonical(after);
