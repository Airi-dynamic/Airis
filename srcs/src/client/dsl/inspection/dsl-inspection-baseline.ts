import type { LogicalDocument } from "../../logical/logical-document";
import type { LogicalVisibilityReference } from "../../logical/state/logical-visibility";

/** The producer certifies which indivisible layout rows belong to members.
 * Missing alignment keeps the existing path; author offsets never substitute
 * for this proof. Reading and native pixel capture consume the same root. */
export function dslInspectionBaseline(source: LogicalDocument): LogicalVisibilityReference | undefined {
  const directory = source.sourceMembers?.reference;
  return directory?.coverageLayout
    ? { document: directory.document, layout: directory.layout, root: directory.coverageLayout }
    : undefined;
}
