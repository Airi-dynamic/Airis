import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex } from "@noble/hashes/utils";
import { monacoFontFaces } from "../../../shared/source/monaco-styles.mjs";

const identities = new WeakMap<FontFace, { id: number; values: string[]; digest: Uint8Array }>();
const encoder = new TextEncoder();
let serial = 0;
const descriptors = [
  "family",
  "style",
  "weight",
  "stretch",
  "unicodeRange",
  "featureSettings",
  "variationSettings",
  "display",
  "ascentOverride",
  "descentOverride",
  "lineGapOverride",
  "sizeAdjust",
  "variant",
  "languageOverride",
] as const;

/** Runtime-local object/descriptors/order identity shared by native consumers.
 * It proves neither font bytes on another host nor text readiness. A changed
 * CSS src creates a new FontFace (CSS Font Loading 3, section 2.3). */
export function nativeFontEnvironment(includeEditorFaces = false): string | undefined {
  if (!document.fonts) return;
  const editorFaces = includeEditorFaces ? undefined : monacoFontFaces(document);
  const digest = sha256.create(),
    buffer = new Uint8Array(8192);
  const field = (target: ReturnType<typeof sha256.create>, value: string) => {
    target.update(encoder.encode(value.length + ":"));
    for (let from = 0; from < value.length; from += buffer.length / 2) {
      const count = Math.min(buffer.length / 2, value.length - from);
      for (let at = 0; at < count; at++) {
        const unit = value.charCodeAt(from + at);
        buffer[at * 2] = unit >>> 8;
        buffer[at * 2 + 1] = unit & 255;
      }
      target.update(buffer.subarray(0, count * 2));
    }
  };
  // Keep existing diagram identities when consolidating their implementation.
  field(digest, "diagram-font-environment/1");
  for (const face of document.fonts) {
    if (editorFaces?.has(face)) continue;
    let known = identities.get(face);
    const value = face as unknown as Record<string, unknown>,
      values = descriptors.map((name) => {
        const descriptor = value[name];
        return typeof descriptor === "string" ? descriptor : "";
      });
    if (!known || values.some((value, index) => value !== known!.values[index])) {
      const id = known?.id ?? ++serial,
        signature = sha256.create();
      field(signature, String(id));
      for (const value of values) field(signature, value);
      known = { id, values, digest: signature.digest() };
      identities.set(face, known);
    }
    digest.update(known.digest);
  }
  return bytesToHex(digest.digest());
}

/** Issued only after the owner finished its real native layout. Without an
 * actual FontFaceSet.load dependency set, every reported face must already
 * have settled. An owner supplies the browser's returned faces, or a settled
 * superset after native layout started no pending load. Unrelated faces then
 * cannot retire its layout.
 * The native set/order/descriptors still match in either case. An owner that
 * actually uses an editor-owned face also retains the complete environment. */
export function captureNativeFontSettlement(
  requiredFaces?: ReadonlySet<FontFace>,
  environment = nativeFontEnvironment(),
) {
  const statuses = new WeakMap<FontFace, FontFaceLoadStatus>();
  for (const face of document.fonts ?? []) statuses.set(face, face.status);
  const editorFaces = monacoFontFaces(document),
    completeEnvironment =
      requiredFaces && [...requiredFaces].some((face) => editorFaces.has(face))
        ? nativeFontEnvironment(true)
        : undefined;
  // A caller may share one actual environment read within its synchronous
  // layout batch. Omitting it still samples the current FontFaceSet.
  const matches = (currentEnvironment = nativeFontEnvironment()) =>
    environment !== undefined &&
    currentEnvironment === environment &&
    (completeEnvironment === undefined || nativeFontEnvironment(true) === completeEnvironment);
  return {
    matches,
    /** Browser-resolved dependencies, or their already settled superset. */
    dependencies: requiredFaces,
    /** Skipping a native measurement also requires the same loading state.
     * A newly loaded face can change layout before its completion event runs. */
    unchanged(currentEnvironment = nativeFontEnvironment()) {
      if (!matches(currentEnvironment)) return false;
      for (const face of requiredFaces ?? document.fonts)
        if (statuses.get(face) !== face.status) return false;
      return true;
    },
    accountsFor(event: FontFaceSetLoadEvent): boolean {
      return (
        environment !== undefined &&
        event.fontfaces.every(
          (face) =>
            (requiredFaces !== undefined && !requiredFaces.has(face)) ||
            ((face.status === "loaded" || face.status === "error") && statuses.get(face) === face.status),
        ) &&
        matches()
      );
    },
  };
}
