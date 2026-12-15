import { keyOf } from "../../storage/content-identity.mjs";

/** Closed content and actual placement policy name an export. The enclosing
 * source compilation request and its author offsets do not. Native source
 * preparation shares this identity without importing placed-product storage. */
export const closedContributionInput = (part, analysisKey, placement) =>
  keyOf(
    "closed-contribution-input/1",
    part.kind === "block"
      ? {
          body: part.body,
          utf8Bytes: part.utf8Bytes,
          utf16Length: part.utf16Length,
          palette: part.palette ?? [],
        }
      : { text: part.text, sourceOccurrences: part.sourceOccurrences ?? null },
    analysisKey,
    placement ?? null,
  );
