import { createMinimapPixels } from "./minimap-build-pixels.mjs";
/** Keep the native capture/reduction producer unchanged. Encoding final strips
 * has its own dependency, so codec changes reuse every cached native block. */
export function createMinimapDeliveryPixels(page, { lossless }) {
  const native = createMinimapPixels(page);
  let ready;
  const initialize = () =>
    (ready ??= (async () => {
      await page.addScriptTag({ content: lossless });
      await page.evaluate(async () => {
        await window.minimapLosslessReady;
      });
    })());
  const encode = async (png) => {
    await initialize();
    return page.evaluate((source) => window.minimapLosslessEncode(source), png);
  };
  return {
    resize: native.resize,
    encode,
    async compose(...args) {
      return encode(await native.compose(...args));
    },
  };
}
