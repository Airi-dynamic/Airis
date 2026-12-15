import type { LogicalDocument } from "../../logical/logical-document";
import type { LogicalVisibility } from "../../logical/state/logical-visibility";

type Context = {
  root: HTMLElement;
  source: LogicalDocument;
  /** The immutable candidate being measured, including before its commit. */
  visibility?: LogicalVisibility;
  signal: AbortSignal;
};
type Decorator = (context: Context) => void | Promise<void>;
const decorators = new Set<Decorator>();
const tails = new WeakMap<Node, string>();

/** A member footer follows its native parent's complete logical interval,
 * including body ranges omitted from the current sparse window. */
export function bindReadingWindowTail(node: Node, owner: string): void {
  tails.set(node, owner);
}
export function isReadingWindowTail(node: Node, owner: string | undefined): boolean {
  return owner !== undefined && tails.get(node) === owner;
}
/** Stateless window adornments run before native measurement. They may only
 * decorate this prepared window; active components keep their renderer and
 * resource lifecycle. No post-commit toolbar insertion can shift the reader. */
export function registerReadingWindowDecorator(decorate: Decorator, signal: AbortSignal) {
  signal.throwIfAborted();
  decorators.add(decorate);
  signal.addEventListener("abort", () => decorators.delete(decorate), { once: true });
}
export async function decorateReadingWindow(context: Context) {
  for (const decorate of decorators) {
    context.signal.throwIfAborted();
    await decorate(context);
  }
  context.signal.throwIfAborted();
}
