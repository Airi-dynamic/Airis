import { logicalRecordRows } from "../logical/storage/logical-record-store.mjs";
export { storeLogicalRecords as storeDocumentPlanSections } from "../logical/storage/logical-record-store.mjs";

/** Section records use the shared range grammar; full arrays remain an
 * explicit compatibility/export operation owned by the document-plan reader. */
export async function* readDocumentPlanSections(store, root, options) {
  try {
    yield* logicalRecordRows(store, root, options);
  } catch (error) {
    if (error.code === "LOGICAL_RECORD_UNAVAILABLE")
      throw Object.assign(Error("invalid persisted section directory"), { code: "UNIT_PLAN_INVALID" });
    throw error;
  }
}
