/** Do not manufacture a total object count from incrementally executed work.
 * Older explicit closure enumerators remain supported for callers/tests that
 * actually requested a complete inventory. Publication creates its own exact
 * inventory; normal prebuild need not serialize it again just for counters. */
import { validateRef } from "../../navigation/navigation-protocol.mjs";
export function prebuiltClosureReport(result) {
  if (result == null) return { counters: { objectInventory: "deferred" } };
  if (Array.isArray(result)) {
    for (const ref of result) validateRef(ref);
    return {
      counters: {
        objectInventory: "enumerated",
        objects: result.length,
        decodedBytes: result.reduce((sum, ref) => sum + ref.bytes, 0),
      },
    };
  }
  if (
    result.schema !== "PrebuiltOwnedClosure/1" ||
    !["executed", "reused"].includes(result.status) ||
    !/^[a-f0-9]{64}$/u.test(result.proof ?? "") ||
    !/^[a-f0-9]{64}$/u.test(result.verifier ?? "")
  )
    throw Error("completed owned prebuild closure required");
  validateRef(result.root);
  const names = ["decodedObjects", "sourceReads", "sourceBytes", "proofsExecuted", "proofsReused"];
  for (const name of names)
    if (!Number.isSafeInteger(result.work?.[name]) || result.work[name] < 0)
      throw Error("invalid prebuild closure work counter: " + name);
  return {
    closureProof: result,
    counters: {
      objectInventory: "not-enumerated",
      verifiedObjects: result.work.decodedObjects,
      verificationSourceReads: result.work.sourceReads,
      verificationSourceBytes: result.work.sourceBytes,
      verificationProofsExecuted: result.work.proofsExecuted,
      verificationProofsReused: result.work.proofsReused,
    },
  };
}
