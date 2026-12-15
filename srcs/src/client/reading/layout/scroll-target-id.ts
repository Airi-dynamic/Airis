let nextScrollTarget = 0;

export function scrollTargetId(target: HTMLElement): string {
  if (target.id) return target.id;
  const root = target.getRootNode();
  const scope = root instanceof Document || root instanceof DocumentFragment ? root : target.ownerDocument;
  let id: string;
  do {
    id = `airi-scroll-target-${++nextScrollTarget}`;
  } while (scope.getElementById(id));
  target.id = id;
  return id;
}
