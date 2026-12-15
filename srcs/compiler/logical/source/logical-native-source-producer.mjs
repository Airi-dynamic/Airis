import { captureLogicalNativeSource } from "./logical-native-source-capture.mjs";
import { storeNativeSourceProgram } from "./logical-native-source-program.mjs";
import { visitNativeSourceProgram } from "./logical-native-source-resources.mjs";
import { ownedNativeSourceReuse } from "./logical-native-source-reuse.mjs";
import { prepareNativeLogicalProgram } from "../program/logical-native-product.mjs";

/** This producer has no page-placement or logical-writer dependency. Its
 * native input is the already admitted original contribution stream. */
export async function prepareNativeSourceProduct(prepare, options) {
  const product = options.nativeSource,
    owned = await ownedNativeSourceReuse({ store: options.store, product, signal: options.signal }),
    raw = {
      ...options,
      placeContribution: undefined,
      nativeSource: undefined,
      contributionProducts: owned?.contributions ?? {
        preparation: async () => null,
        prior: async () => null,
      },
    };
  const completed = [],
    completionBytes = options.maxBytes ?? 4 * 2 ** 20;
  let pendingBytes = 0;
  const flush = async () => {
      if (!completed.length) return;
      const programs = completed.slice(0, 32);
      await product.completed?.({
        kind: "native-logical-programs",
        input: product.input,
        implementation: product.implementation,
        programs,
      });
      completed.splice(0, programs.length);
      pendingBytes = 0;
    },
    completedProgram = async (node, { bytes, immediate }) => {
      if (!product.completed) return;
      completed.push(node);
      pendingBytes += bytes;
      // The live build lease protects this bounded tail from GC. A hard kill
      // may lose one small derived group; diagrams and large components are
      // checkpointed immediately, and normal cancellation flushes below.
      if (immediate || completed.length >= 32 || pendingBytes >= completionBytes) await flush();
    },
    prepareProgram = (input) => {
      // Literal locations count UTF-16 units; three bytes per unit bound the
      // original UTF-8 input without serializing its HTML5 subtree again.
      const location = input.source.sourceCodeLocation;
      let evidence = input.loadUnit
        ? null
        : {
            diagram:
              input.context?.diagram || input.source.attrs?.some((field) => field.name === "data-diagram"),
          };
      return prepareNativeLogicalProgram({
        ...input,
        ownedProgram: owned?.program,
        ...(input.loadUnit
          ? {
              loadUnit: async () => {
                const unit = await input.loadUnit();
                evidence = unit.delivery.evidence;
                return unit;
              },
            }
          : {}),
        completed: (node) =>
          completedProgram(node, {
            bytes: input.block?.utf8Bytes ?? (location ? 3 * (location.endOffset - location.startOffset) : 0),
            // An unowned memo hit did not reopen the unit's evidence. Keep
            // its existing immediate checkpoint instead of guessing its kind.
            immediate: !evidence || evidence.diagram,
          }),
      });
    };
  await product.completed?.({
    kind: "native-logical-programs",
    input: product.input,
    implementation: product.implementation,
    programs: [],
  });
  const result = await product.session.node(
    "native-source-program",
    1,
    { input: product.input, source: product.source },
    [product.implementation],
    async () => {
      try {
        return await captureLogicalNativeSource(
          (consume) => prepare(raw, consume),
          raw,
          (access) =>
            storeNativeSourceProgram({
              access,
              store: options.store,
              session: product.session,
              implementation: product.implementation,
              input: product.input,
              source: product.source,
              analysisKey: options.analysisKey,
              signal: options.signal,
              onWork: options.onWork,
              prepareProgram,
            }),
        );
      } finally {
        // Ownership belongs to completed work even when the source operation
        // fails or its rendering signal has been cancelled.
        await flush();
      }
    },
    {
      signal: options.signal,
      verify: (value) => /^[a-f0-9]{64}$/u.test(value?.body),
      restore: async (value) => {
        try {
          if (owned?.input === product.input && owned.reference.body === value.body) return true;
          await visitNativeSourceProgram(options.store, value, { signal: options.signal });
          return true;
        } catch (error) {
          if (
            [
              "NATIVE_SOURCE_PROGRAM_UNAVAILABLE",
              "NATIVE_LOGICAL_PROGRAM_UNAVAILABLE",
              "LOGICAL_RANGE_UNAVAILABLE",
            ].includes(error.code)
          )
            return false;
          throw error;
        }
      },
    },
  );
  await product.completed?.({ key: result.key, result: result.digest, kind: "native-source-program" });
  return { ...result.value, locator: { key: result.key, result: result.digest } };
}
