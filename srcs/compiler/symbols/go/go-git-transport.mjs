/** Preserve private Git transport supplied by the running environment. */
export function goGitTransportEnvironment(base = process.env) {
  return { GIT_CONFIG_PARAMETERS: base.GIT_CONFIG_PARAMETERS ?? "" };
}
