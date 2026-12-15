import { initLogicalSelection } from "./state/logical-selection";

/** Keep the entry points for native multi-source documents together.
 * A single-article build can omit this dependency graph entirely. */
export const composedReader = {
  initLogicalSelection,
  load: () => import("./logical-reader"),
  inspect: async () => (await import("../dsl/inspection/dsl-inspection-reader")).initDslInspectionReader(),
};
