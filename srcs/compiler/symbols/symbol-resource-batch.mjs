import { mapBoundedIO } from "../execution/resources/bounded-io.mjs";
/** Stop admission on failure, drain started checks, report in manifest order. */
export async function verifyResourceBatch(resources, concurrency, verify, { signal } = {}) {
  const errors = [];
  try {
    return await mapBoundedIO(
      resources,
      concurrency,
      async (name, index) => {
        try {
          return await verify(name, index);
        } catch (error) {
          errors.push({ index, error });
          throw error;
        }
      },
      { signal },
    );
  } catch (error) {
    errors.sort((a, b) => a.index - b.index);
    throw errors[0]?.error ?? error;
  }
}
