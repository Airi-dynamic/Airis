export function diagramFocusables(root: HTMLElement): HTMLElement[] {
  const eligible = (node: HTMLElement) => {
    const excluded = node.closest("[hidden],[inert]");
    // A measurement host is inert; member-internal visibility still owns its
    // logical focus order when that member is presented in the reader.
    return (
      node.tabIndex >= 0 &&
      !node.matches(":disabled") &&
      !(excluded && root.contains(excluded)) &&
      getComputedStyle(node).display !== "none"
    );
  };
  return [
    root,
    ...root.querySelectorAll<HTMLElement>("button,a[href],[tabindex],input,select,textarea"),
  ].filter(eligible);
}
