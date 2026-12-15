// Invocation-owned reference authority. Serializable flags cannot create it.
const bound = new WeakMap(),
  contents = new WeakMap();
/** The directory grants this identity only to an admitted immutable content
 * record. Author position and scheduling ordinal remain occurrence properties. */
export function bindUnitResultContent(result, content) {
  contents.set(result, content);
}
export function unitResultContent(result) {
  return contents.get(result) ?? null;
}
export function bindUnitTicket(node, ticket) {
  bound.set(node, ticket);
}
export function unitTicket(node) {
  return bound.get(node);
}
export function transferUnitTicket(from, to) {
  const ticket = bound.get(from);
  if (ticket) bound.set(to, ticket);
}
export function unitDirectoryFallback(reason) {
  throw Object.assign(Error(reason), { code: "UNIT_DIRECTORY_COMPATIBILITY" });
}
