import path from "node:path";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { writeIfChanged } from "./playground-files.mjs";
import { prepareFrameworkReview } from "../../playground/framework/source-range/prepare-review.mjs";

export const reviewRangeDocument = "11-【审查范围检查】折叠、双栏与横向滚动.md";

/** Install only the resource's real source binding, after its consumer exists.
 * No copy of this generated binding remains in the committed root lock. */
export async function bindFrameworkSourceRange(root, sourceRangeDocument) {
  const fragment = JSON.parse(
      await readFile(path.join(root, "srcs/playground/framework/source-range/symbols.lock.json")),
    ),
    file = path.join(root, "symbols.lock.json"),
    lock = JSON.parse(await readFile(file));
  Object.assign(lock.projects, fragment.projects);
  lock.collections["playground/framework"] ??= { documents: {} };
  lock.collections["playground/framework"].documents[sourceRangeDocument] =
    fragment.collections["playground/framework"].documents[sourceRangeDocument];
  return writeIfChanged(file, JSON.stringify(lock, null, 2) + "\n");
}

/** The review producer owns the fixed Git input and manifest. Compare its
 * result before replacing the public source, so an unchanged Make invocation
 * keeps the compiler's source witness and all existing incremental products. */
export async function generateFrameworkReview(root, destination, signal) {
  const cache = path.join(root, ".cache/site/playground/framework/review-input"),
    temporary = await mkdtemp(path.join(path.dirname(destination), ".review-resource-"));
  try {
    signal?.throwIfAborted();
    const generated = path.join(temporary, reviewRangeDocument);
    await prepareFrameworkReview(cache, generated);
    signal?.throwIfAborted();
    let changed = Number(await writeIfChanged(destination, await readFile(generated)));
    changed += Number(
      await writeIfChanged(
        path.join(path.dirname(destination), "collection.yaml"),
        await readFile(path.join(root, "srcs/playground/framework/source-range/review.collection.yaml")),
      ),
    );
    return changed;
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}
