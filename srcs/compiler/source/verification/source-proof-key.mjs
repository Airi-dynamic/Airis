import { closureKey } from "../../storage/dependencies/algorithm-keys.mjs";
/** The caller captures installed dependencies and lock projection alongside
 * worker sources. Unknown dependency bytes cannot mint a reusable proof key. */
export function sourceProofKeys({ root, workerClosure, runtime, dependencyIdentity }) {
  if (!/^[a-f0-9]{64}$/u.test(dependencyIdentity ?? ""))
    throw Error("source verification requires a captured dependency identity");
  return {
    algorithm: closureKey(
      root,
      workerClosure,
      "source-verification-algorithm/3",
      runtime,
      dependencyIdentity,
    ),
  };
}
