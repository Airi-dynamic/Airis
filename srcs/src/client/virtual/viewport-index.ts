/** A DOM-order index with lazy native geometry. Scrolling within the cached
 * window needs no layout reads; geometry changes invalidate numeric positions,
 * and folds invalidate membership. No content is mounted by this index. */
export function createViewportIndex(elements: HTMLElement[]) {
  let membershipDirty = true;
  let hidden = new WeakMap<Element, boolean>();
  let ordered: HTMLElement[] = [];
  let first = 0;
  let epoch = 0;
  let closed = false;
  const geometry = new WeakMap<
    HTMLElement,
    {
      element: HTMLElement;
      top: number;
      bottom: number;
      width: number;
      height: number;
      epoch: number;
    }
  >();
  const isHidden = (element: Element): boolean => {
    const cached = hidden.get(element);
    if (cached !== undefined) return cached;
    const value =
      element.hasAttribute("hidden") ||
      Boolean(
        element.parentElement &&
        (isHidden(element.parentElement) ||
          (element.parentElement instanceof HTMLDetailsElement &&
            !element.parentElement.open &&
            element !== element.parentElement.querySelector(":scope > summary"))),
      );
    hidden.set(element, value);
    return value;
  };
  return {
    isHidden,
    dispose() {
      closed = true;
      ordered = [];
      hidden = new WeakMap();
    },
    invalidate(folds = false) {
      epoch++;
      if (folds) {
        membershipDirty = true;
        hidden = new WeakMap();
      }
    },
    range(from: number, to: number) {
      if (closed) return [];
      if (membershipDirty) {
        const previous = ordered[first];
        ordered = elements.filter((element) => !isHidden(element));
        first = previous ? Math.max(0, ordered.indexOf(previous)) : 0;
        membershipDirty = false;
      }
      const scroll = scrollY;
      const box = (element: HTMLElement) => {
        let value = geometry.get(element);
        if (!value || value.epoch !== epoch) {
          const rect = element.getBoundingClientRect();
          value = {
            element,
            top: rect.top + scroll,
            bottom: rect.bottom + scroll,
            width: rect.width,
            height: rect.height,
            epoch,
          };
          geometry.set(element, value);
        }
        return value;
      };
      // Start at the previous window. Repeatedly probing the middle of a
      // long document forces native layout in distant skipped subtrees after
      // every local mount. Exponential search still handles a distant jump,
      // while ordinary scrolling measures only the neighboring boundaries.
      const before = (index: number) => box(ordered[index]).bottom < scroll + from;
      let lo = 0,
        hi = ordered.length;
      if (ordered.length) {
        const hint = Math.min(first, ordered.length - 1);
        let step = 1;
        if (before(hint)) {
          lo = hint + 1;
          while (hint + step < ordered.length && before(hint + step)) {
            lo = hint + step + 1;
            step *= 2;
          }
          hi = Math.min(ordered.length, hint + step + 1);
        } else {
          hi = hint;
          while (hint - step >= 0 && !before(hint - step)) {
            hi = hint - step;
            step *= 2;
          }
          lo = Math.max(0, hint - step + 1);
        }
      }
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (before(mid)) lo = mid + 1;
        else hi = mid;
      }
      first = lo;
      const result: ReturnType<typeof box>[] = [];
      for (let i = lo; i < ordered.length; i++) {
        const value = box(ordered[i]);
        if (value.top > scroll + to) break;
        result.push(value);
      }
      return result;
    },
  };
}
