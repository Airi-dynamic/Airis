/** Autonomous observation is independent of the motion clock. Native hit tests
 * can walk a very large paint tree; one sample per frame avoids turning an
 * otherwise smooth replan into a synchronous batch of two dozen hit tests. */
export function createReticleSamplePool<T>(request = requestAnimationFrame, cancel = cancelAnimationFrame) {
  let sources: readonly ((turn: number) => T)[] = [];
  let values: (T | undefined)[] = [];
  const turns: number[] = [];
  const pending = new Set<number>();
  let frame = 0,
    cursor = 0;
  const schedule = () => {
    if (!frame && pending.size) frame = request(sample);
  };
  const sample = () => {
    frame = 0;
    const index = pending.values().next().value;
    if (index === undefined) return;
    pending.delete(index);
    const source = sources[index];
    if (source) {
      const turn = turns[index] ?? 0;
      turns[index] = turn + 1;
      values[index] = source(turn);
    }
    schedule();
  };
  const invalidate = () => {
    if (frame) cancel(frame);
    frame = 0;
    pending.clear();
    values = [];
    sources = [];
    cursor = 0;
  };
  return {
    next(next: readonly ((turn: number) => T)[], refresh = 2): T[] {
      sources = next;
      // Fill the first survey progressively. Thereafter rotate only a small
      // part of the stable field; user input/layout changes invalidate it.
      for (let index = 0; index < next.length; index++) if (values[index] === undefined) pending.add(index);
      if (!pending.size)
        for (let count = 0; count < Math.min(refresh, next.length); count++) {
          pending.add(cursor);
          cursor = (cursor + 1) % next.length;
        }
      schedule();
      return values.filter((value): value is T => value !== undefined);
    },
    invalidate,
  };
}
