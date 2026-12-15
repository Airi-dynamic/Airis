import light from "@shikijs/themes/light-plus";
import dark from "@shikijs/themes/dark-plus";

/** Shiki emits opaque #RRGGBBAA even when the theme declares #RRGGBB.
 * Normalize equivalent spellings; retain meaningful alpha rather than guessing. */
export function canonicalTokenColor(color) {
  if (!/^#[\da-f]{6}(?:[\da-f]{2})?$/iu.test(color ?? "")) return null;
  const value = color.toLowerCase();
  return value.length === 9 && value.endsWith("ff") ? value.slice(0, 7) : value;
}

// A build-time palette, independent of the order in which document/source shards arrive.
// Encoded token foreground IDs refer to this immutable list, never to a growing global theme.
export const MONACO_TOKEN_COLORS = [
  ...new Set(
    [
      "#000000",
      "#d4d4d4",
      ...[light, dark].flatMap((theme) => [
        theme.fg,
        ...theme.tokenColors.map((rule) => rule.settings.foreground),
        ...Object.values(theme.colors ?? {}),
      ]),
    ]
      .map(canonicalTokenColor)
      .filter(Boolean),
  ),
].sort();
