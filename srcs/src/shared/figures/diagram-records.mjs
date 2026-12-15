import { logicalNodeAddress } from "../logical/logical-document.mjs";
import { diagramTimingAttributes, diagramTimingRecord } from "./diagram-timing-record.mjs";

export const diagramLogicalAddress = (figure, kind, id) => logicalNodeAddress("diagram", [figure, kind, id]);

/** A formatting recipe may close one native member, never the whole figure
 * or a layer containing an arbitrary number of independently addressed rows. */
export const diagramFormattingMember = (attribute) =>
  ["data-dg-node", "data-dg-group", "data-dg-edge-label", "data-dg-edge-record"].some(
    (name) => attribute(name) != null,
  );

/** Component metadata belongs to the same native element records as its
 * presentation. Logical readers can decode these attributes without reading
 * an entire JSON domain snapshot or duplicating labels and annotations. */
export const diagramRootAttributes = (model) => ({
  "data-dg-records": "1",
  "data-dg-profile": model.profile,
  "data-dg-direction": model.direction,
  "data-dg-node-count": String(model.nodes.length),
  "data-dg-edge-count": String(model.edges.length),
  "data-dg-domain": model.domain ?? null,
  "data-dg-region-label": model.regionLabel ?? null,
});
export const diagramNodeAttributes = (node) => ({
  ...diagramTimingAttributes(node.timing),
  "data-dg-node": node.id,
  "data-dg-group-id": node.groupId ?? null,
  "data-dg-shape": node.attributes.shape ?? null,
  "data-dg-event-role": node.event?.role ?? null,
  "data-dg-event-stage": node.event?.stage ?? null,
  "data-dg-fishbone-role": node.fishbone?.role ?? null,
  "data-dg-fishbone-parent": node.fishbone?.parent ?? null,
  "data-dg-fishbone-root": node.fishbone?.root ?? null,
  "data-dg-fishbone-color": node.fishbone?.color ?? null,
  "data-dg-gmatrix-kind": node.gmatrix?.kind ?? null,
  "data-dg-gmatrix-flow": node.gmatrix?.flow ?? null,
  "data-dg-gmatrix-row": node.gmatrix?.row ?? null,
  "data-dg-gmatrix-column": node.gmatrix?.column ?? null,
  "data-dg-gauge-kind": node.gauge?.kind ?? null,
  "data-dg-gauge-key": node.gauge?.key ?? null,
  "data-dg-gauge-position": node.gauge?.position ?? null,
  "data-dg-gauge-start": node.gauge?.start ?? null,
  "data-dg-gauge-end": node.gauge?.end ?? null,
  "data-dg-quadrant-kind": node.quadrant?.kind ?? null,
  "data-dg-quadrant-point": node.quadrant?.point ?? null,
  "data-dg-quadrant-marker": node.quadrant?.marker ?? null,
  "data-dg-quadrant-count": node.quadrant?.count ?? null,
  "data-dg-quadrant-x": node.quadrant?.x ?? null,
  "data-dg-quadrant-y": node.quadrant?.y ?? null,
  "data-dg-quadrant-ordinal": node.quadrant?.ordinal ?? null,
  "data-dg-structure-kind": node.structure?.kind ?? null,
  "data-dg-structure-ordinal": node.structure?.ordinal ?? null,
});
export const diagramGaugeRecord = (attribute) => {
  const kind = attribute("data-dg-gauge-kind");
  if (!kind) return;
  const numeric = (name) => {
    const value = attribute("data-dg-gauge-" + name);
    return value != null ? { [name]: Number(value) } : {};
  };
  return {
    kind,
    key: attribute("data-dg-gauge-key"),
    ...numeric("position"),
    ...numeric("start"),
    ...numeric("end"),
  };
};
export const diagramGroupAttributes = (group) => ({
  ...diagramTimingAttributes(group.timing),
  "data-dg-group": group.id,
  "data-dg-gmatrix-kind": group.gmatrix?.kind ?? null,
  "data-dg-gmatrix-flow": group.gmatrix?.flow ?? null,
  "data-dg-gmatrix-rows": group.gmatrix?.rows ?? null,
  "data-dg-gmatrix-columns": group.gmatrix?.columns ?? null,
  "data-dg-gmatrix-row": group.gmatrix?.row ?? null,
  "data-dg-quadrant-slot": group.quadrant?.slot ?? null,
  "data-dg-structure-container": group.structure ? "1" : null,
  "data-dg-structure-parent": group.structure?.parent ?? null,
  "data-dg-structure-ordinal": group.structure?.ordinal ?? null,
});

export const diagramGmatrixRecord = (attribute) => {
  const kind = attribute("data-dg-gmatrix-kind"),
    numeric = (name) => {
      const value = attribute("data-dg-gmatrix-" + name);
      return value != null ? { [name]: Number(value) } : {};
    };
  return kind
    ? {
        kind,
        flow: Number(attribute("data-dg-gmatrix-flow")),
        ...numeric("row"),
        ...numeric("column"),
        ...numeric("rows"),
        ...numeric("columns"),
      }
    : undefined;
};
export const diagramEdgeAttributes = (edge) => ({
  "data-dg-edge-record": edge.id,
  "data-dg-source": edge.source,
  "data-dg-target": edge.target,
  "data-dg-arrow": edge.arrow,
  "data-dg-kind": edge.kind,
  "data-dg-hot": edge.hot || null,
  "data-dg-color": edge.attributes.color ?? null,
  "data-dg-no-arrow": edge.noArrow ? "1" : null,
});
export const diagramNodeRecord = (attribute) => {
  const shape = attribute("data-dg-shape"),
    groupId = attribute("data-dg-group-id"),
    role = attribute("data-dg-event-role"),
    stage = attribute("data-dg-event-stage"),
    fishRole = attribute("data-dg-fishbone-role"),
    fishParent = attribute("data-dg-fishbone-parent"),
    fishRoot = attribute("data-dg-fishbone-root"),
    fishColor = attribute("data-dg-fishbone-color"),
    gmatrix = diagramGmatrixRecord(attribute),
    gauge = diagramGaugeRecord(attribute),
    timing = diagramTimingRecord(attribute),
    quadrantKind = attribute("data-dg-quadrant-kind"),
    structureKind = attribute("data-dg-structure-kind");
  return {
    id: attribute("data-dg-node"),
    ...(groupId ? { groupId } : {}),
    ...(shape ? { attributes: { shape } } : {}),
    ...(role && stage !== null && stage !== undefined ? { event: { role, stage: Number(stage) } } : {}),
    ...(fishRole
      ? {
          fishbone: {
            role: fishRole,
            ...(fishParent ? { parent: fishParent } : {}),
            ...(fishRoot != null ? { root: Number(fishRoot) } : {}),
            ...(fishColor ? { color: fishColor } : {}),
          },
        }
      : {}),
    ...(gmatrix ? { gmatrix } : {}),
    ...(gauge ? { gauge } : {}),
    ...(timing ? { timing } : {}),
    ...(structureKind
      ? { structure: { kind: structureKind, ordinal: Number(attribute("data-dg-structure-ordinal")) } }
      : {}),
    ...(quadrantKind
      ? {
          quadrant: {
            kind: quadrantKind,
            point: attribute("data-dg-quadrant-point"),
            marker: attribute("data-dg-quadrant-marker") ?? undefined,
            count:
              attribute("data-dg-quadrant-count") == null
                ? undefined
                : Number(attribute("data-dg-quadrant-count")),
            x: Number(attribute("data-dg-quadrant-x")),
            y: Number(attribute("data-dg-quadrant-y")),
            ordinal: Number(attribute("data-dg-quadrant-ordinal")),
          },
        }
      : {}),
  };
};
export const diagramEdgeRecord = (attribute) => {
  const color = attribute("data-dg-color");
  return {
    id: attribute("data-dg-edge-record"),
    source: attribute("data-dg-source"),
    target: attribute("data-dg-target"),
    arrow: attribute("data-dg-arrow"),
    kind: attribute("data-dg-kind"),
    hot: attribute("data-dg-hot") != null,
    ...(attribute("data-dg-no-arrow") != null ? { noArrow: true } : {}),
    ...(color ? { attributes: { color } } : {}),
  };
};
