import type { LogicalDocument, LogicalDocumentNode } from "../logical-document";
import type { LogicalOwnerState } from "./logical-reading-state";

type Attributes = readonly { name: string; value: string }[];
type Fold = { hidden: boolean; open?: boolean };
export function liveLogicalElement(
  node: Pick<LogicalDocumentNode, "key" | "tag">,
  attributes: Attributes,
): HTMLElement | null {
  const named = attributes.find((row) => row.name === "id")?.value;
  const live =
    (node.key && document.querySelector(`[data-logical-node="${node.key}"]`)) ||
    (named && document.getElementById(named));
  return live instanceof HTMLElement &&
    !live.closest("[data-reading-render-sandbox],[data-minimap-root]") &&
    (!node.tag || live.localName === node.tag)
    ? live
    : null;
}

/** Reader snapshots and native component projections use one hierarchy rule.
 * Only candidate owners and their ancestor paths are read, with a fixed
 * frontier. DOM absence does not mean hidden; live controls may override the
 * compiled fold default when the legacy outer reader still owns that shell. */
export async function logicalOwnerStates(
  source: LogicalDocument,
  owners: Map<string, boolean>,
  signal: AbortSignal,
  options: {
    live?: boolean;
    read?: (keys: string[], signal: AbortSignal) => Promise<Map<string, unknown>>;
  } = {},
): Promise<Map<string, LogicalOwnerState>> {
  const result = new Map<string, LogicalOwnerState>(),
    tasks = owners.entries();
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      for (let next = tasks.next(); !next.done; next = tasks.next()) {
        const [id, compiled] = next.value,
          target = await source.resolve(id, signal);
        if (!target) {
          result.set(id, { hidden: true, folded: compiled });
          continue;
        }
        const path: { key: string; folded: boolean; live?: Fold }[] = [];
        let child = target,
          hidden = false;
        for await (const node of source.ancestors(target, signal)) {
          const attributes = await source.attributes(node, signal),
            has = (name: string) => attributes.some((row) => row.name === name),
            live = options.live ? liveLogicalElement(node, attributes) : null;
          if (
            has("data-section-body") ||
            has("data-search-folded") ||
            (node.tag === "details" && child.tag !== "summary")
          )
            path.push({
              key: node.key,
              folded: has("hidden") || (node.tag === "details" && !has("open")),
              ...(live
                ? {
                    live: {
                      hidden: live.hidden,
                      ...(live instanceof HTMLDetailsElement ? { open: live.open } : {}),
                    },
                  }
                : {}),
            });
          else if (live ? live.hidden : has("hidden")) hidden = true;
          child = node;
        }
        const changes = await options.read?.(
          path.map((node) => node.key),
          signal,
        );
        const folded =
          path.some((node) => {
            const value = node.live ?? (changes?.get(node.key) as Fold | undefined);
            return value ? value.hidden || value.open === false : node.folded;
          }) ||
          (!path.length && compiled);
        result.set(id, { hidden, folded });
      }
    }),
  );
  return result;
}
