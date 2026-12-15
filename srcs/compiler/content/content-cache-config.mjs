export function semanticConfig(config) {
  const value = structuredClone(config);
  if (value.build) delete value.build.resources;
  return value;
}

/** Pages bind the resolved identity of their own collection. The portal
 * reads the whole catalog and release stamp through its own producer key. */
export function contentCacheConfig(semanticConfiguration) {
  const config = structuredClone(semanticConfiguration);
  if (config.site?.portal) {
    delete config.site.portal.version;
    delete config.site.portal.release;
    delete config.site.portal.identity;
    delete config.site.portal.identities;
    delete config.site.portal.systems;
  }
  return { abi: "document-content-configuration/1", config };
}

/** Public browser configuration is delivered through typed shell bindings and
 * client/style artifacts. The page producer receives its other values through
 * explicit inputs; changing these groups must not recompose accepted articles. */
export function documentPageConfig(contentConfiguration) {
  return { abi: "document-page-configuration/1", config: withoutBrowserConfiguration(contentConfiguration) };
}

/** Search consumes document projections and explicit collection options. The
 * browser's settings, styles and program defaults do not change those rows. */
export function documentSearchConfig(contentConfiguration) {
  return {
    abi: "document-search-configuration/1",
    config: withoutBrowserConfiguration(contentConfiguration),
  };
}

function withoutBrowserConfiguration(contentConfiguration) {
  const config = structuredClone(contentConfiguration.config);
  for (const group of ["reader", "appearance", "terminal", "math"]) delete config[group];
  return config;
}

/** Reader, appearance, terminal and math groups configure the browser shell.
 * site.portal is the toolbar identity; its originTag/historyUrl embed the docs
 * repository HEAD, so every commit would otherwise retire every document model.
 * The document model closure never reads them. Page shell bindings and client
 * artifacts retain their actual public values independently of model/search. */
export function documentModelConfig(contentConfiguration) {
  const config = structuredClone(contentConfiguration.config);
  for (const group of ["reader", "appearance", "terminal", "math"]) delete config[group];
  if (config.site) {
    delete config.site.portal;
    // Choosing when native map pixels are produced changes page delivery,
    // not the authored document model or its reusable source contribution.
    delete config.site.mapDelivery;
  }
  return { abi: "document-model-configuration/2", config };
}
