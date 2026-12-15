import { scopedSearchOwnerParts } from "../../src/shared/search/search-owner-id.mjs";

/** Native generated owners use their current contribution/owner identity.
 * Unowned HTML keeps a separate dense fallback cursor. Authored reservations
 * and collision escapes never consume another native owner's identity. */
export function allocateSearchOwner(owner, { ordinal, next }, reservations) {
  let id = owner.id,
    addition = owner.marked ? "" : " data-search-owner";
  if (!id) {
    if (owner.identity) {
      if (!scopedSearchOwnerParts(owner.identity)) throw Error("invalid native search owner identity");
      id = owner.identity;
      let attempt = 0;
      while (reservations.has(id)) id = owner.identity + ".x" + attempt++;
    } else {
      let value = Math.max(ordinal, next);
      while (reservations.has("airi-search-" + value)) value++;
      id = "airi-search-" + value;
      next = value + 1;
    }
    addition += ' id="' + id + '"';
  }
  return { id, addition, next };
}
