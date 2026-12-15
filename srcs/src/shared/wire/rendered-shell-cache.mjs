/** Advisory SSR reuse for a retained document renderer. The only omitted
 * React input is the source digest; AppShell prints its twelve-hex prefix in
 * exactly one boot line. The caller keys every other AppShell input. */
const MARKER = '<code class="boot-output-line">sha256 <!-- -->';
const MAX_SHELL = 4 * 2 ** 20;

export class RenderedShellCache {
  entry = null;

  render(key, sourceDigest, compute) {
    const prefix = sourceDigest?.slice(0, 12);
    if (typeof key !== "string" || !/^[a-f0-9]{12}$/u.test(prefix) || typeof compute !== "function")
      return { html: compute(), reused: false };
    const previous = this.entry;
    if (previous?.key === key) return { html: previous.before + prefix + previous.after, reused: true };
    const html = compute();
    if (html.length > MAX_SHELL || (previous && html.length < previous.length))
      return { html, reused: false };
    const marker = html.indexOf(MARKER);
    if (
      marker < 0 ||
      html.indexOf(MARKER, marker + MARKER.length) !== -1 ||
      html.slice(marker + MARKER.length, marker + MARKER.length + 12) !== prefix ||
      html.slice(marker + MARKER.length + 12, marker + MARKER.length + 19) !== "</code>"
    )
      return { html, reused: false };
    const at = marker + MARKER.length;
    this.entry = { key, before: html.slice(0, at), after: html.slice(at + 12), length: html.length };
    return { html, reused: false };
  }
}
