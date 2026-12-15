/**
 * \u7ec8\u7aef\u5355\u5143\u683c\uff1aCJK/\u5168\u89d2\u5b57\u7b26\u4e0e emoji \u5360\u4e24\u5217\u3002
 *
 * \u5bbd\u5ea6\u6d4b\u91cf\u672c\u8eab\u5728 `text-width.mjs`\uff08\u6784\u5efa\u671f\u3001\u6d4f\u89c8\u5668\u4e0e CLI \u5171\u7528\u4e00\u4efd\uff09\u3002
 * \u8fd9\u91cc\u53ea\u8d1f\u8d23\u7ec8\u7aef\u7279\u6709\u7684\u4e00\u4ef6\u4e8b\uff1a\u5148\u5265\u6389 ANSI \u8f6c\u4e49\u4e0e\u63a7\u5236\u7b26\uff0c\u518d\u4ea4\u7ed9\u5b83\u6d4b\u3002
 */
import { textWidth, wrapToWidth } from "../text-width.mjs";

export const clean = (value) =>
  String(value)
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/gu, "")
    .replace(/[\x00-\x1f\x7f]/gu, " ");

export function terminalWidth(value) {
  return textWidth(clean(value));
}

export function wrapTerminal(value, columns) {
  return wrapToWidth(clean(value), columns);
}
