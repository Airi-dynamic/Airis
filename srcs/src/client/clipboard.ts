let nativeTextCopy = false;
export function isReaderTextCopy(): boolean {
  return nativeTextCopy;
}

/** Clipboard API may be unavailable on local files or restricted HTTP origins. */
export async function copyReaderText(value: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(value);
    return;
  } catch {
    /* Keep the user-initiated copy available through the legacy browser path. */
  }
  const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const selection = getSelection();
  const ranges = selection
    ? Array.from({ length: selection.rangeCount }, (_, i) => selection.getRangeAt(i).cloneRange())
    : [];
  const field = document.createElement("textarea");
  field.value = value;
  field.setAttribute("aria-hidden", "true");
  field.style.cssText = "position:fixed;top:0;left:0;opacity:0;pointer-events:none";
  document.body.append(field);
  try {
    field.select();
    nativeTextCopy = true;
    try {
      if (!document.execCommand("copy")) throw Error("浏览器未允许复制，请选中文字后按 Ctrl/Cmd+C");
    } finally {
      nativeTextCopy = false;
    }
  } finally {
    field.remove();
    active?.focus({ preventScroll: true });
    selection?.removeAllRanges();
    for (const range of ranges) selection?.addRange(range);
  }
}
