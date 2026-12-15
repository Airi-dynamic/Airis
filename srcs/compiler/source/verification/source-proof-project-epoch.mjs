/** Source evidence observes the repositories and Gitlinks it can read. */
import path from "node:path";
import { sourceProjectEpoch } from "../metadata/source-metadata-files.mjs";
import { keyOf } from "../../storage/content-identity.mjs";
import { sourceSafetyInput } from "./source-safety.mjs";

export async function sourceProofProjectEpoch(root, session, id) {
  session.proofEpochs ??= new Map();
  if (!session.proofEpochs.has(id))
    session.proofEpochs.set(
      id,
      (async () => {
        const observedEpoch = await sourceProjectEpoch(root, session, id),
          project = session.lock.projects[id];
        if (!project || project.kind === "local") return keyOf(observedEpoch, sourceSafetyInput(root));
        const { directory, stamps: observed } = session.projectRepositoryEpochs.get(id);
        const stamps = observed.map(([file, witness]) => [
          path.isAbsolute(file) ? path.relative(directory, file).split(path.sep).join("/") : file,
          witness,
        ]);
        return keyOf("source-project-relative-epoch/2", stamps, null, sourceSafetyInput(root));
      })(),
    );
  return session.proofEpochs.get(id);
}
