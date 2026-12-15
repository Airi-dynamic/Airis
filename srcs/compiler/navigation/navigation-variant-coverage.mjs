import { canonical } from "../storage/content-identity.mjs";
/** Context-specific scopes are not interchangeable. Keep their exact wording
 * and never promote dynamic capabilities to complete merely by joining files. */
export function navigationVariantCoverage(variants, fileCounts = {}, { degraded = false } = {}) {
  const names = Object.keys(variants).sort();
  if (names.length < 2 || names.some((name) => !/^[a-z][a-z0-9-]*$/u.test(name)))
    throw Error("explicit native coverage variants required");
  const languages = degraded
      ? [...new Set(names.flatMap((name) => Object.keys(variants[name])))].sort()
      : Object.keys(variants[names[0]]).sort(),
    result = {};
  for (const name of names)
    if (!degraded && canonical(Object.keys(variants[name]).sort()) !== canonical(languages))
      throw Error("variant coverage languages differ");
  for (const language of languages) {
    const rows = names.map(
      (name) =>
        variants[name][language] ?? {
          status: "source-only",
          files: fileCounts[language] ?? 1,
          actions: { definition: "not-applicable", references: "not-applicable" },
        },
    );
    const first = degraded ? (rows.find((row) => row.status !== "source-only") ?? rows[0]) : rows[0];
    if (!degraded && rows.some((row) => canonical(row.actions) !== canonical(first.actions)))
      throw Error(`${language}: variant capability states differ`);
    if (
      rows.some(
        (row) =>
          !Number.isSafeInteger(row.files) ||
          row.files < 1 ||
          !["complete", "partial", "variant-partial", "source-only"].includes(row.status),
      )
    )
      throw Error(`${language}: invalid native coverage`);
    const files = fileCounts[language] ?? Math.max(...rows.map((row) => row.files));
    if (!Number.isSafeInteger(files) || files < Math.max(...rows.map((row) => row.files)))
      throw Error(`${language}: invalid compiled file union`);
    const sourceOnly = rows.every((row) => row.status === "source-only");
    const complete =
      (first.actions.definition === "complete" && first.actions.references === "complete") ||
      first.actions.explain === "complete";
    const scopedRows = degraded ? rows.filter((row) => row.status !== "source-only") : rows;
    const detailActions = [...new Set(scopedRows.flatMap((row) => Object.keys(row.details ?? {})))].sort(),
      details = {};
    for (const action of detailActions) {
      if (scopedRows.some((row) => typeof row.details?.[action] !== "string" || !row.details[action].trim()))
        throw Error(`${language}.${action}: variant scope evidence missing`);
      const values = rows.map(
        (row) => row.details?.[action] ?? "provider unavailable; no semantic answers delivered",
      );
      details[action] =
        new Set(values).size === 1 ? values[0] : names.map((name, i) => `${name}: ${values[i]}`).join("; ");
    }
    result[language] = {
      ...first,
      files,
      status: sourceOnly
        ? "source-only"
        : complete && rows.every((row) => ["complete", "variant-partial"].includes(row.status))
          ? "complete"
          : "partial",
      ...(detailActions.length ? { details } : {}),
    };
  }
  return result;
}

/** Independent modules need not implement each other's languages. Aggregate
 * only contexts that declare a language; keep every participating scope and
 * capability limit. This is not the degraded-provider recovery path. */
export function navigationIndependentCoverage(variants, fileCounts = {}) {
  const names = Object.keys(variants).sort();
  if (names.length < 2 || !names.includes("base") || names.some((name) => !/^[a-z][a-z0-9-]*$/u.test(name)))
    throw Error("independent native coverage contexts required");
  const languages = [...new Set(names.flatMap((name) => Object.keys(variants[name])))].sort();
  const result = {};
  for (const language of languages) {
    const participants = names.filter((name) => variants[name][language]);
    if (participants.length === 1) {
      const row = variants[participants[0]][language];
      const files = fileCounts[language] ?? row.files;
      if (!Number.isSafeInteger(files) || files < row.files)
        throw Error(`${language}: invalid independent compiled file union`);
      result[language] = { ...row, files };
    } else
      result[language] = navigationVariantCoverage(
        Object.fromEntries(participants.map((name) => [name, { [language]: variants[name][language] }])),
        fileCounts,
      )[language];
  }
  return result;
}
