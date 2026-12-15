/** Keep the explicit null candidate limit readable in frozen audit recipes.
 * Ordinary collection counts work without enforcing an audit limit. */
export const UNBOUNDED_CANDIDATE_COUNT = "explicit-unbounded-candidate-count/1";
export function validateCandidateCountBudget(configuration) {
  const policy = configuration.candidateCountPolicy,
    limit = configuration.limits?.candidates;
  if (policy === undefined) {
    if (limit === null) throw Error("null candidate budget requires explicit candidateCountPolicy");
    return false;
  }
  if (policy !== UNBOUNDED_CANDIDATE_COUNT || limit !== null)
    throw Error("explicit candidateCountPolicy requires a null candidate limit");
  return true;
}
