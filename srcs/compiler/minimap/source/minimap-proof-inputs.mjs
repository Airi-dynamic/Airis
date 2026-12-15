import selectorParser from "postcss-selector-parser";

const controls = ["fontScale", "codeFontScale", "dslFontScale"];
const themeClasses = new Set(["code-dark", "code-light"]);
const privateReferences = new Set([
  "id",
  "href",
  "for",
  "aria-controls",
  "aria-labelledby",
  "aria-describedby",
  "aria-owns",
  "aria-activedescendant",
  "headers",
  "begin",
  "end",
]);
/** This is the read set of createReadingFragmentTree/nativeFontDependencies,
 * not a layout profile. Media branches are already unioned by the plans. */
export function createMinimapProofInputs(styles, boundaries) {
  let styleRead = false,
    themeRead = false,
    known = true;
  for (const plan of [styles, boundaries]) {
    if (plan?.version !== 1 || !Array.isArray(plan.rules)) {
      known = false;
      continue;
    }
    for (const [selector] of plan.rules)
      try {
        selectorParser((tree) => {
          tree.walkAttributes((node) => {
            const name = node.attribute.toLowerCase();
            // namespaceMirror rewrites reference values with an invocation-local ID.
            // Such selectors cannot certify a profile-independent native tree.
            if (name === "style" || privateReferences.has(name)) {
              styleRead = true;
              themeRead = true;
            }
            if (name === "data-theme" || name === "class") themeRead = true;
          });
          tree.walkClasses((node) => {
            if (themeClasses.has(node.value)) themeRead = true;
          });
          tree.walkIds((node) => {
            if (node.value.startsWith("minimap-")) {
              styleRead = true;
              themeRead = true;
            }
          });
        }).processSync(selector);
      } catch {
        known = false;
      }
  }
  const resources = new WeakMap();
  const resourceIndependent = (resource) => {
    if (!resource || typeof resource !== "object") return false;
    const immutable = Object.isFrozen(resource);
    if (immutable && resources.has(resource)) return resources.get(resource);
    // Local author styles and palette var()/escape branches keep the exact
    // profile. The shared plans alone cannot certify these private inputs.
    const independent =
      typeof resource.html === "string" &&
      !/<\s*(?:style|link)\b/iu.test(resource.html) &&
      Array.isArray(resource.palette) &&
      resource.palette.every(
        (row) =>
          Array.isArray(row?.[1]) &&
          row[1].length === 2 &&
          row[1].every((color) => typeof color === "string" && !/\\|var\s*\(/iu.test(color)),
      );
    if (immutable) resources.set(resource, independent);
    return independent;
  };
  return ({ resource, profile, environment }) => {
    // The dispatcher sends precisely these five controls. Font files, measured
    // font signatures, viewport dimensions and publication strings are never
    // read by proof. The copied author DOM remains authenticated by environment.
    const projected = Object.fromEntries(
      ["width", "theme", ...controls].map((name) => [name, profile[name]]),
    );
    const scalesIndependent = known && !styleRead;
    if (scalesIndependent) for (const name of controls) projected[name] = 1;
    if (!known || styleRead || !resourceIndependent(resource)) return { profile: projected, environment };
    delete projected.width;
    if (themeRead) return { profile: projected, environment };
    delete projected.theme;
    return {
      profile: projected,
      environment: [
        environment[0],
        environment[1].map((attributes) =>
          attributes.flatMap(([name, value]) => {
            if (name === "data-theme") return [];
            if (name !== "class") return [[name, value]];
            const classes = value
              .split(/\s+/u)
              .filter((name) => name && !themeClasses.has(name))
              .join(" ");
            return classes ? [[name, classes]] : [];
          }),
        ),
      ],
    };
  };
}
