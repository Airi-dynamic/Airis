import { searchObservations } from "../../../src/shared/search/search-projection.mjs";
import { nativeUnitDelivery } from "../../article/units/unit-delivery-reader.mjs";
import { independentWebUnitRoot } from "../../article/regions/web-unit-boundary.mjs";
import { nativeSearchUnitFacts } from "./search-unit-facts.mjs";

// Views belong to UnitArticleState. No transported analysis flag or arbitrary
// DOM node can register a reusable contribution. Only one visibility variant is
// retained per owned view; dropping the view releases its event references.
const contributions = new WeakMap();
export function retainSearchContribution(root, value, delivery) {
  if (
    !(nativeUnitDelivery(value, delivery) || nativeSearchUnitFacts(value, delivery)) ||
    !independentWebUnitRoot(root.tagName)
  )
    return;
  contributions.set(root, { value, cached: null });
}
export function readSearchContribution(root, context, adapter, work) {
  const record = contributions.get(root);
  if (!record) return null;
  const key = Number(context.parentFolded) + 2 * Number(context.parentVisible);
  if (record.cached?.key === key) {
    work.searchContributionsReused++;
    return record.cached;
  }
  // Canonical checkpoint admission happens before any event/virtual-body work.
  // A current accepted product may consume the whole closed contribution.
  let captured;
  const load = () => {
    if (captured) return captured;
    let folded = context.parentFolded;
    const events = [
      ...searchObservations(
        root,
        { ...adapter, observations: undefined },
        {
          ...context,
          onEnd: (state) => {
            folded = state.folded;
          },
        },
      ),
    ].filter(Boolean);
    captured = Object.freeze({ key, events: Object.freeze(events), folded });
    record.cached = captured;
    work.searchContributionsComputed++;
    work.searchContributionEventsComputed += events.length;
    return captured;
  };
  return {
    get events() {
      return load().events;
    },
    get folded() {
      return load().folded;
    },
  };
}
