/** Root elements whose certified, closed markup is composable in a flow
 * container. HTML5-sensitive tables, foreign content and raw text stay outside
 * this contract even when a producer happens to emit one balanced element. */
const roots = new Set([
  "div",
  "section",
  "figure",
  "pre",
  "p",
  "ul",
  "ol",
  "blockquote",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
]);
export const independentWebUnitRoot = (tag) => roots.has(tag);
