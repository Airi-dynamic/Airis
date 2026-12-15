import { isArticleDeliveryPlan } from "../article/article-delivery-plan.mjs";
import { preparedArticleUnits } from "../semantic/article/semantic-page-state.mjs";
import { placedUnitDeliveryParts } from "../article/units/unit-delivery.mjs";
import { storeLogicalAddresses } from "./composition/logical-addresses.mjs";
import { logicalAddressFile } from "../../src/shared/logical/logical-addresses.mjs";

/** Export owner placement from the certified native article, before DOM exists.
 * The cursor shares its rebinding and shard order with ordinary HTML delivery;
 * it reads no deferred bodies and keeps no all-owner or all-unit map. */
export async function storeLogicalOwnerAddresses({ html, plan, payloads, store, signal, onWork }) {
  if (!isArticleDeliveryPlan(plan) || !plan.root.shards) return html;
  async function* entries() {
    let ordinal = 0,
      firstShard = 0;
    for (const unit of preparedArticleUnits(plan.root)) {
      signal?.throwIfAborted();
      if (unit.delivery) {
        for (const part of placedUnitDeliveryParts(unit.delivery, {
          edits: plan.projection.editsForUnit(ordinal),
          firstShard,
        })) {
          if (part.kind !== "shard") continue;
          yield [part.id, part.ordinal];
          for (const owner of part.owners) yield [owner, part.ordinal];
          firstShard = part.ordinal + 1;
        }
      }
      ordinal++;
    }
  }
  const index = await storeLogicalAddresses({
    store,
    entries: entries(),
    signal,
    onWork: (work) =>
      onWork?.(
        Object.fromEntries(
          Object.entries(work).map(([key, value]) => ["owner" + key[0].toUpperCase() + key.slice(1), value]),
        ),
      ),
    emit: (payload, hash) => {
      const file = logicalAddressFile(hash);
      payloads.set(file, payload);
      return file;
    },
  });
  const at = html.lastIndexOf("</body>");
  if (at < 0) throw Error("Logical owner directory has no document boundary");
  const wire = JSON.stringify({ version: 1, shards: plan.root.shards, index }).replaceAll("<", "\\u003c");
  return (
    html.slice(0, at) +
    '<script type="application/json" id="airi-content-addresses" data-search-ignore>' +
    wire +
    "</script>" +
    html.slice(at)
  );
}
