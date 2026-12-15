import { keyOf } from "../../storage/content-identity.mjs";
import {
  encodeMinimapProfileTable,
  minimapRowSummary,
} from "../../../src/shared/minimap/minimap-profile-table.mjs";
import { encodeBase64 } from "../../../src/shared/base64.mjs";

/** Deliver the same native geometry and pixels, with cheap selection headers
 * and bodies that hydrate only when the reader uses that profile. */
export function projectNativeMinimapProduct(product) {
  let append = product.append;
  for (const [pattern, geometry] of [
    [/<script\b(?=[^>]*\bid=["']reading-live-layout["'])[^>]*>/u, false],
    [/<script\b(?=[^>]*\bid=["']reading-layout-seed["'])[^>]*>/u, true],
  ]) {
    const marker = pattern.exec(append);
    if (!marker) continue;
    const from = marker.index + marker[0].length,
      to = append.indexOf("</script>", from);
    if (to < 0) throw Error("Incomplete native layout");
    const raw = JSON.parse(append.slice(from, to)),
      value = geometry ? { version: 1, profiles: raw } : raw;
    const tag = marker[0].replace(/\btype=["'][^"']*["']/u, 'type="application/x-airi-minimap-profiles"');
    append = append.slice(0, marker.index) + tag + encodeMinimapProfileTable(value) + append.slice(to);
  }
  return { ...product, append };
}

export const nativeMinimapProjectionKey = keyOf(
  "native-minimap-startup-projection/1",
  projectNativeMinimapProduct.toString(),
  encodeMinimapProfileTable.toString(),
  minimapRowSummary.toString(),
  encodeBase64.toString(),
);
