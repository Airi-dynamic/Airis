import { minimapFragment } from "./minimap-fragments";
import {
  describeMinimapInput,
  createMinimapHeadingEvidence,
  readMinimapHeadingEvidence,
} from "../minimap-description";
import type { ReadingRenderResource } from "../../reading/windows/reading-render-fragment";
let scope:
  | { article: HTMLElement; roots: HTMLElement[]; attributes: [string, string][]; signal: AbortSignal }
  | undefined;
const current = () => {
  if (!scope) throw Error("Native description scope is not connected");
  return scope;
};
/** This exact compiled producer owns both preflight evidence and expansion. */
export const minimapNativeDescription = {
  connect(
    article: HTMLElement,
    roots: HTMLElement[],
    signal: AbortSignal,
    attributes: [string, string][] = [...article.attributes].map((attr) => [attr.name, attr.value]),
  ) {
    scope = { article, roots, attributes, signal };
  },
  input(i: number) {
    const { article, roots, signal, attributes } = current();
    return describeMinimapInput(roots[i], article, signal, attributes);
  },
  inputBatch(from: number, count: number) {
    const { roots } = current(),
      rows = [];
    for (let i = from; i < Math.min(roots.length, from + count); i++) rows.push({ i, input: this.input(i) });
    return rows;
  },
  headings(ids: string[]) {
    return readMinimapHeadingEvidence(ids, current().signal);
  },
  async describe(i: number): Promise<{
    id: string;
    resource: ReadingRenderResource;
    headings: [string, string | null][];
    searchPlacementStable: boolean;
  }> {
    const { article, roots, signal, attributes } = current(),
      evidence = createMinimapHeadingEvidence();
    let searchPlacementStable = true;
    const resource = {
      ...(await minimapFragment(roots[i], article, signal, evidence.observe, (stable) => {
        searchPlacementStable &&= stable;
      })),
      articleAttributes: attributes,
    };
    return {
      id: roots[i].id || roots[i].dataset.minimapFlowId || "",
      resource,
      headings: evidence.entries(),
      searchPlacementStable,
    };
  },
  dispose() {
    scope = undefined;
  },
};
declare global {
  interface Window {
    minimapNativeDescription: typeof minimapNativeDescription;
  }
}
window.minimapNativeDescription = minimapNativeDescription;
