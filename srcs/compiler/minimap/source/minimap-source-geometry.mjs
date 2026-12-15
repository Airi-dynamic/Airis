/** The source skeleton is a placement instrument during the build. Its
 * offscreen native auto fallbacks are estimates, even after each pure fragment
 * has been measured. Replace those internal sizes before composing positions;
 * keep native outer margins and the original shared formatting boundaries. */
export async function nativeSourceGeometry(page, rows, policy) {
  return page.evaluate(
    ({ rows, policy }) => {
      let mutationSelector;
      if (policy?.safe && policy.mutations)
        try {
          document.querySelector(policy.mutations);
          mutationSelector = policy.mutations;
        } catch {
          policy = { ...policy, safe: false, reason: "unsupported-mutation-selector" };
        }
      rows.forEach((row, index) => window.minimapBuild.install(index, row.box, row.headings, row.shards));
      const flow = new Map(
        [...document.querySelectorAll("[data-minimap-flow-id]")].map((node) => [
          node.dataset.minimapFlowId,
          node,
        ]),
      );
      const reads = rows.flatMap((row) => {
        const root = document.getElementById(row.id) ?? flow.get(row.id);
        if (!root) return [];
        const css = getComputedStyle(root),
          style = {};
        for (const name of [
          "position",
          "transform",
          "translate",
          "rotate",
          "scale",
          "perspective",
          "filter",
          "backdropFilter",
          "zoom",
          "writingMode",
          "overflowX",
          "overflowY",
          "contentVisibility",
          "animationName",
          "transitionDuration",
          "transitionProperty",
          "scrollSnapType",
        ])
          style[name] = css[name];
        const inset = ["paddingTop", "paddingBottom", "borderTopWidth", "borderBottomWidth"].reduce(
          (sum, name) => sum + (parseFloat(css[name]) || 0),
          0,
        );
        const clipped =
          ["hidden", "clip"].includes(css.overflowX) && ["hidden", "clip"].includes(css.overflowY);
        const formatting = ["grid", "inline-grid", "flex", "inline-flex", "flow-root"].includes(css.display);
        const slot =
          root.matches(".section-head,.source-context,.custom-block") &&
          ["block", "grid", "inline-grid", "flex", "inline-flex", "flow-root"].includes(css.display) &&
          (clipped || css.contentVisibility === "auto") &&
          !root.style.contentVisibility &&
          ["visible", "auto"].includes(css.contentVisibility)
            ? {
                inset: css.boxSizing === "border-box" ? 0 : inset,
                nativeAuto: css.contentVisibility === "auto",
                className: root.className,
                inline: ["display", "overflow", "overflow-x", "overflow-y", "box-sizing"]
                  .map((name) => root.style.getPropertyValue(name))
                  .join("|"),
              }
            : null;
        return [
          {
            root,
            style,
            mutationBefore: !!mutationSelector && root.matches(mutationSelector),
            id: row.id,
            height: Math.max(0, row.height - inset),
            independent: css.contentVisibility === "auto" || clipped || formatting,
            slot,
          },
        ];
      });
      for (const { root, height, independent } of reads)
        if (independent) {
          root.style.contentVisibility = "hidden";
          root.style.containIntrinsicBlockSize = height + "px";
        }
      let observation;
      const geometry = window.minimapBuild.geometry({
        policy,
        styles: reads.map((row) => [row.root, row.style]),
        frozen: reads.filter((row) => row.independent).map((row) => row.root),
        mutationBefore: reads.filter((row) => row.mutationBefore).map((row) => row.root),
        onObservation: (value) => (observation = value),
      });
      return {
        geometry,
        observation,
        slots: reads.filter((row) => row.slot).map((row) => [row.id, row.slot]),
      };
    },
    {
      rows: rows.map(({ id, height, box, headings, shards }) => ({ id, height, box, headings, shards })),
      policy,
    },
  );
}
