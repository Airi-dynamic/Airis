/** The semantic product envelope and its exact serialized bytes. Cache
 * admission, completed-output ownership and memo recovery live in the caller;
 * changing these fields or their encoding remains a producer dependency. */
export function encodeClosedContributionProduct({
  occurrence,
  input,
  implementation,
  analysisKey,
  boundary,
  prepared,
  content,
}) {
  const product = {
    version: 1,
    kind: "closed-contribution-product",
    occurrence,
    input,
    implementation,
    analysisKey,
    boundary,
    prepared,
    content,
  };
  return { product, bytes: JSON.stringify(product) };
}

export function encodeSourceStructureContribution({
  occurrence,
  input,
  implementation,
  analysisKey,
  prepared,
}) {
  return JSON.stringify({
    version: 1,
    kind: "source-structure-contribution",
    occurrence,
    input,
    implementation,
    analysisKey,
    prepared,
  });
}
