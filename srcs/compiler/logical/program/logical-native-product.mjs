import { canonical, digest, keyOf } from "../../storage/content-identity.mjs";
import { storeNativeLogicalProgram, nativeLogicalProgramContext } from "./logical-native-program.mjs";
import { readNativeLogicalProgram } from "./logical-native-program-reader.mjs";
import { visitNativeLogicalProgram } from "./logical-native-program-resources.mjs";
import { nativeProgramStorageValid } from "../../storage/native/native-program-storage.mjs";

/** A native lowering is named by its closed content and inherited native
 * policy. Neither the enclosing document nor page namespace participates. */
export async function prepareNativeLogicalProgram({
  session,
  implementation,
  input,
  context = {},
  completed,
  loadUnit,
  ownedProgram,
  ...options
}) {
  const inherited = nativeLogicalProgramContext(context),
    parameters = { input: keyOf(input), context: inherited },
    key = keyOf("compiler-node/v1", "native-logical-program", 1, parameters, [implementation]),
    previous = !session?.force && ownedProgram?.(key);
  const owns = async (value) => {
    if (!previous || previous.locator.key !== key || previous.locator.result !== digest(canonical(value)))
      return false;
    try {
      const program = await readNativeLogicalProgram(options.store, value, options.signal);
      return canonical(program.context) === canonical(inherited);
    } catch (error) {
      if (error.code !== "NATIVE_LOGICAL_PROGRAM_UNAVAILABLE") throw error;
      return false;
    }
  };
  const compute = async () => {
    return storeNativeLogicalProgram({
      ...options,
      ...(loadUnit ? { unit: await loadUnit() } : {}),
      context: inherited,
    });
  };
  if (previous) {
    const { locator: _locator, ...value } = previous;
    // This exact completed program is still owned by the accepted source.
    // Its current input, inherited policy and result bytes were checked
    // above. Only new work needs another memo lookup or partial-completion
    // registration; the completed parent retains all programs together.
    if (await owns(value)) return previous;
  }
  if (!session) return compute();
  const result = await session.node("native-logical-program", 1, parameters, [implementation], compute, {
    signal: options.signal,
    verify: (value) =>
      /^[a-f0-9]{64}$/u.test(value?.body) &&
      Number.isSafeInteger(value.nodes) &&
      (value.storage === undefined || nativeProgramStorageValid(value.storage, value.body)),
    restore: async (value) => {
      try {
        if (await owns(value)) return true;
        await visitNativeLogicalProgram(options.store, value, { signal: options.signal });
        return true;
      } catch (error) {
        if (["NATIVE_LOGICAL_PROGRAM_UNAVAILABLE", "LOGICAL_RANGE_UNAVAILABLE"].includes(error.code))
          return false;
        throw error;
      }
    },
  });
  await completed?.({ key: result.key, result: result.digest, input: keyOf(input), context: inherited });
  return { ...result.value, locator: { key: result.key, result: result.digest } };
}
