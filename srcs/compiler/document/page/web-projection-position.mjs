/** An occurrence view owns placement, not a copy of the unit's content.
 * Descendant wrappers and absolute coordinates are created only when read.
 * The persistent compact projection remains relative and may be frozen. */
export function positionWebProjection(root, offset, parent = null, onMaterialize) {
  if (!Number.isSafeInteger(offset) || offset < 0) throw Error("invalid Web projection offset");
  const { parentNode: _parent, childNodes, sourceCodeLocation, ...fields } = root;
  const view = { ...fields, parentNode: parent };
  onMaterialize?.();
  const owned = (name, value) =>
    Object.defineProperty(view, name, { value, writable: true, enumerable: true, configurable: true });
  if (sourceCodeLocation)
    Object.defineProperty(view, "sourceCodeLocation", {
      enumerable: true,
      configurable: true,
      get() {
        const move = (location) => ({
          ...location,
          startOffset: location.startOffset + offset,
          endOffset: location.endOffset + offset,
        });
        const value = move(sourceCodeLocation);
        if (sourceCodeLocation.startTag) value.startTag = move(sourceCodeLocation.startTag);
        if (sourceCodeLocation.endTag) value.endTag = move(sourceCodeLocation.endTag);
        owned("sourceCodeLocation", value);
        return value;
      },
      set(value) {
        owned("sourceCodeLocation", value);
      },
    });
  if (childNodes)
    Object.defineProperty(view, "childNodes", {
      enumerable: true,
      configurable: true,
      get() {
        const value = childNodes.map((child) => positionWebProjection(child, offset, view, onMaterialize));
        owned("childNodes", value);
        return value;
      },
      set(value) {
        owned("childNodes", value);
      },
    });
  return view;
}
