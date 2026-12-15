import { nativeFontDependencies } from "./minimap-font-dependencies";
import {
  mountSidebarNativeRow,
  type SidebarNativeContext,
  type SidebarNativeInput,
} from "./minimap-sidebar-native-surface";
export function proveSidebarNativeRows(
  context: SidebarNativeContext,
  inputs: SidebarNativeInput[],
  plan: Parameters<typeof nativeFontDependencies>[1],
) {
  const mounted: ReturnType<typeof mountSidebarNativeRow>[] = [];
  try {
    for (const input of inputs) mounted.push(mountSidebarNativeRow(context, input));
    return mounted.map(({ live }) => nativeFontDependencies(live, plan));
  } finally {
    for (const row of mounted) row.dispose();
  }
}
declare global {
  interface Window {
    minimapSidebarProof: typeof proveSidebarNativeRows;
  }
}
window.minimapSidebarProof = proveSidebarNativeRows;
