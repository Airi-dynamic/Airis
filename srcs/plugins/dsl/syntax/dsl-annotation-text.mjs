import { validateAnnotations } from "../../domain/domain-model-validation.mjs";
import { compileAnnotatedText, validateAnnotatedText } from "./dsl-inline-model.mjs";

/** The owner declares whether a source note is an inline comment or a detail
 * explanation. Location and note text remain independently addressable. */
export function prepareAnnotationText(value, { noteRole = "prose", sourceNoteRole = "comment" } = {}) {
  return {
    sources: (value.sources ?? []).map((source) => ({
      location: source.location,
      ...(source.note ? { note: compileAnnotatedText(source.note, { role: sourceNoteRole }) } : {}),
    })),
    ...(value.note ? { note: compileAnnotatedText(value.note, { role: noteRole }) } : {}),
  };
}
export function validateAnnotationText(value, { noteRole = "prose", sourceNoteRole = "comment" } = {}) {
  validateAnnotations(
    value,
    (message) => {
      throw Error("invalid annotation text: " + message);
    },
    validateAnnotatedText,
  );
  const check = (text, role) => {
    validateAnnotatedText(text);
    if (text.role !== role) throw Error("invalid annotation text role");
  };
  for (const source of value.sources) {
    if (!source || typeof source.location !== "string" || !source.location) throw Error("invalid DSL source");
    if (source.note !== undefined) check(source.note, sourceNoteRole);
  }
  if (value.note !== undefined) check(value.note, noteRole);
  return value;
}
