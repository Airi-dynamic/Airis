import { loadPublicDefaults } from "../../../scripts/config/public-defaults.mjs";
import { projectRootPath } from "../../../scripts/project-location.mjs";
export function prebuiltViewports() {
  const values = loadPublicDefaults(projectRootPath).reader.minimap.prebuilt.viewports;
  if (
    !Array.isArray(values) ||
    !values.length ||
    values.some(
      (v) =>
        !Number.isInteger(v.width) ||
        v.width < 721 ||
        !Number.isInteger(v.height) ||
        v.height < 100 ||
        !Number.isFinite(v.dpr) ||
        v.dpr < 1 ||
        v.dpr > 4,
    )
  )
    throw Error("Invalid minimap.prebuilt.viewports");
  return values;
}
