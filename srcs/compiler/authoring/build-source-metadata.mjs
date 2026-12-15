/** Build consumers need current bindings and frozen excerpt evidence. The
 * complete historical project remains in durable locks for maintenance and is
 * authenticated by the ordinary source reader before this projection runs. */
export function sourceMetadataForBuild(metadata) {
  if (metadata == null) return metadata;
  const references = Object.fromEntries(
    Object.entries(metadata.references ?? {}).map(([id, entry]) => {
      if (!entry.binding || !Object.hasOwn(entry.binding, "priorProject")) return [id, entry];
      const { priorProject: _historicalProject, ...binding } = entry.binding;
      return [id, { ...entry, binding }];
    }),
  );
  // Keep every current/prior digest, verification status and unknown field.
  // Retired archive entries also retain their original snapshot digest and
  // complete payload. Clone the thin view, never the large historical graph.
  return structuredClone({ ...metadata, references });
}
