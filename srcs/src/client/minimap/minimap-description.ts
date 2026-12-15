/** Read immutable fragment inputs before expanding their payloads. This key is
 * about description bytes; live CSS still discovers native formatting roots,
 * and native geometry still places the complete current source skeleton. */
import { portableIndexCodec } from "../../shared/search/index-codec.mjs";
import { minimapSearchPlacementInput } from "../../shared/wire/shard-placement.mjs";
import { readRichHeadingsById } from "../reading/windows/rich-heading-content";
import { shardFoldSource } from "../reading/windows/shard-fold-state";
import {
  minimapShardShell,
  minimapAncestorInputs,
  stripMinimapPreviewMetadata,
  projectMinimapHeadingMarkup,
} from "./capture/minimap-fragments";
const keyOf = (value: unknown) => portableIndexCodec.keyOf(value);
type HeadingDependency = [string, string | null];
export type MinimapDescriptionInput = {
  version: 1;
  key: string;
  bound: string;
  bindings: string[];
  headingProvider: boolean;
};
const attributes = (node: Element) => [...node.attributes].map((attr) => [attr.name, attr.value]);

function previewShell(root: HTMLElement): HTMLElement {
  const shell = minimapShardShell(root);
  stripMinimapPreviewMetadata(shell);
  return shell;
}
function provider() {
  const marker = document.getElementById("airi-rich-headings");
  return marker?.dataset.shardDigest && (marker.dataset.shardFile || marker.dataset.shardInline)
    ? marker
    : null;
}

export function describeMinimapInput(
  root: HTMLElement,
  article: HTMLElement,
  signal: AbortSignal,
  articleAttributes = attributes(article),
): MinimapDescriptionInput {
  signal.throwIfAborted();
  const bindings: string[] = [],
    searchPlacements: (string | null)[] = [];
  const snapshot = (node: HTMLElement): unknown => {
    if (node.matches("[data-shard]")) {
      searchPlacements.push(node.dataset.shardPlacement ?? null);
      const inline = node.nextElementSibling,
        window = inline?.matches("[data-window-content]") ? inline : null;
      const content = window
        ? { kind: "inline", wire: keyOf(window.textContent ?? "") }
        : node.dataset.shardDigest && node.dataset.shardFile
          ? {
              kind: "cas",
              digest: node.dataset.shardDigest,
              file: new URL(node.dataset.shardFile, document.baseURI).href,
            }
          : { kind: "resident", html: keyOf(node.innerHTML) };
      return {
        kind: "shard",
        tag: node.localName,
        namespace: node.namespaceURI,
        shell: attributes(previewShell(node)),
        content,
        placement: minimapSearchPlacementInput(node.dataset.shardPlacement),
        folds: shardFoldSource(node) ?? null,
      };
    }
    const clone = node.cloneNode(true) as HTMLElement,
      originals = [...node.querySelectorAll<HTMLElement>("[data-shard]")],
      nested = [...clone.querySelectorAll<HTMLElement>("[data-shard]")],
      children = [];
    // Root discovery assigns this placement locator before preflight. The
    // fragment producer removes it; rich-heading IDs remain real input.
    clone.removeAttribute("data-minimap-flow-id");
    for (let i = 0; i < nested.length; i++) {
      const input = snapshot(originals[i]);
      children.push(input);
      bindings.push(originals[i].id);
      const token = document.createElement("template");
      token.dataset.minimapDescriptionChild = String(i);
      nested[i].replaceWith(token);
    }
    // Heading lookup precedes metadata stripping in the real producer. Even a
    // reserved-looking authored ID can select different catalogue content.
    const headings = [
      ...(clone.matches("[data-rich-heading]") ? [clone] : []),
      ...clone.querySelectorAll<HTMLElement>("[data-rich-heading]"),
    ]
      .filter((heading) => heading.querySelector("[data-rich-heading-placeholder]"))
      .map((heading) => heading.id);
    stripMinimapPreviewMetadata(clone);
    return { kind: "literal", html: keyOf(clone.outerHTML), children, headings };
  };
  const input = {
    version: 1,
    root: snapshot(root),
    ancestors: minimapAncestorInputs(root, article),
    article: articleAttributes,
    base: document.baseURI,
    headingProvider: !!provider(),
  };
  return {
    version: 1,
    key: keyOf(input),
    bound: keyOf([input, bindings, searchPlacements]),
    bindings,
    headingProvider: input.headingProvider,
  };
}

/** Dynamic catalog reads are learned from the real producer, including a
 * missing entry. A changed unrelated heading never invalidates this root. */
export function createMinimapHeadingEvidence() {
  const used = new Map<string, string | null>();
  return {
    observe(id: string, markup: string | undefined) {
      used.set(id, markup === undefined ? null : keyOf(markup));
    },
    entries(): HeadingDependency[] {
      return [...used].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    },
  };
}
export async function readMinimapHeadingEvidence(
  ids: string[],
  signal: AbortSignal,
): Promise<HeadingDependency[]> {
  const marker = provider();
  if (!marker) return ids.map((id) => [id, null]);
  const catalogue = await readRichHeadingsById(marker, ids, signal);
  signal.throwIfAborted();
  return ids.map((id) => {
    const markup = projectMinimapHeadingMarkup(catalogue.get(id));
    return [id, markup === undefined ? null : keyOf(markup)];
  });
}
