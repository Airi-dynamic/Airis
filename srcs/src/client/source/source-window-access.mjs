import { createSourceWindowPositions } from "../../shared/source/source-window-positions.mjs";

/** One immutable file per access lifetime. Offset reads share its current
 * authenticated window; hot coordinate indexes retain at most four windows. */
export function createSourceWindowAccess(load, signal) {
  let current, encodedWindow, encoded;
  const encoder = new TextEncoder(),
    positions = new Map();
  const utf8 = (window) => {
    if (encodedWindow !== window.start) {
      encodedWindow = window.start;
      encoded = encoder.encode(window.text);
    }
    return encoded;
  };
  const read = async (address) => {
    signal.throwIfAborted();
    if (
      address.offset !== undefined &&
      current &&
      address.offset >= current.start &&
      (address.offset < current.end || (address.offset === current.end && current.end === current.bytes))
    )
      return current;
    const window = await load(address);
    signal.throwIfAborted();
    current = window;
    return window;
  };
  const point = (window, offset) => {
    let index = positions.get(window.start);
    if (!index) index = createSourceWindowPositions(window);
    positions.delete(window.start);
    positions.set(window.start, index);
    if (positions.size > 4) positions.delete(positions.keys().next().value);
    return index(offset);
  };
  return { read, point, utf8 };
}
