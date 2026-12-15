/** Project only values already resolved and validated by the producing host.
 * Captured assets carry these through batch, development and portable recipes. */
export function pageTransformOptions(config) {
  return {
    searchSeedMinBytes: Math.min(
      config.build.performance.searchPackTargetBytes,
      config.reader.search.warmMaxSeedBytes,
    ),
    searchSeedTreeMinBytes: config.reader.search.warmMaxSeedBytes,
    contentShardBudgetBytes: config.build.performance.contentShardBudgetBytes,
    contentShardMinBytes: config.build.performance.contentShardMinBytes,
  };
}
