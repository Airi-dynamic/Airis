import { compileDocumentPlacement } from "../../document/page/document-web-fields.mjs";
import { storeLogicalRangeEntries } from "../storage/logical-range-store.mjs";

/** Lexical Web references belong to the completed native contribution. Keep
 * their original offsets, including compiler-owned insertion sites, so each
 * page can place them without parsing the HTML or deriving another shard tree. */
export async function storeNativeWebField(store, html, { signal, recordTags = false, resources } = {}) {
  signal?.throwIfAborted();
  const body = await store.put(html);
  resources?.record(body);
  const rangeOptions = {
    inlineBytes: 4096,
    onReference: (ref) => resources?.record(ref.digest),
    onPublish: () => resources?.flush(),
  };
  const program = compileDocumentPlacement(html, { recordTags }),
    value = {
      version: 1,
      kind: "native-web-field",
      body,
      units: html.length,
      fields: await storeLogicalRangeEntries(store, program.fields, signal, rangeOptions),
      ...(recordTags
        ? { tags: await storeLogicalRangeEntries(store, program.tags, signal, rangeOptions) }
        : {}),
    };
  const reference = { body: await store.put(JSON.stringify(value)), units: value.units };
  resources?.record(reference.body);
  await resources?.flush();
  return reference;
}

export {
  readNativeWebField,
  nativeWebFieldRows,
  nativeWebFieldUnavailable,
} from "./logical-native-field-reader.mjs";
export { visitNativeWebField } from "./logical-native-field-resources.mjs";
