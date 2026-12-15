import { createMinimapNativeSandbox } from "./minimap-native-sandbox";
import {
  createReadingFragmentTree,
  type ReadingRenderResource,
  type ReadingRenderProfile,
} from "../../reading/windows/reading-render-fragment";
import { nativeFontDependencies } from "./minimap-font-dependencies";

type FontPlan = Parameters<typeof nativeFontDependencies>[1];
let sandbox: ReturnType<typeof createMinimapNativeSandbox> | undefined;
const scope = () => (sandbox ??= createMinimapNativeSandbox());
export const minimapNativeProof = {
  context() {
    return { css: scope().css };
  },
  measure(
    resource: ReadingRenderResource,
    profile: ReadingRenderProfile,
    styles: FontPlan,
    boundaries: FontPlan,
    retainLayout = false,
  ) {
    const current = scope();
    current.configure(profile);
    const tree = createReadingFragmentTree(resource, profile),
      { host } = tree;
    if (retainLayout) {
      const retained = window.minimapNativeLayout.retainProofTree(
        resource,
        profile,
        tree,
        styles,
        boundaries,
        current.css,
      );
      if (retained) return retained;
    }
    current.body.append(host);
    try {
      return {
        fonts: nativeFontDependencies(host, styles),
        boundary: nativeFontDependencies(host, boundaries),
      };
    } finally {
      host.remove();
    }
  },
  dispose() {
    sandbox?.dispose();
    sandbox = undefined;
  },
};
declare global {
  interface Window {
    minimapNativeProof: typeof minimapNativeProof;
  }
}
window.minimapNativeProof = minimapNativeProof;
