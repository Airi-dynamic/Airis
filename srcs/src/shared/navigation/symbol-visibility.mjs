/** Explicit new preferences win; an old explicit preference migrates to both roles. */
export function symbolVisibility(
  { primary, secondary, legacy },
  defaults = { primary: true, secondary: false },
) {
  const read = (value, fallback) => (value === "1" ? true : value === "0" ? false : fallback);
  return {
    primary: read(primary, read(legacy, defaults.primary)),
    secondary: read(secondary, read(legacy, defaults.secondary)),
  };
}

/** The old shortcut shows both from a mixed state, and hides both from all-on. */
export function toggleSymbolGroup(state) {
  const visible = !(state.primary && state.secondary);
  return { primary: visible, secondary: visible };
}
