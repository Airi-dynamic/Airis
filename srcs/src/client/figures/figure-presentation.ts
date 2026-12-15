export type FigureCamera = {
  scale: number;
  mode: string;
  left: number;
  top: number;
  focus?: string;
  relations?: number;
};
export const figureCameraIsBaseline = (camera: FigureCamera): boolean =>
  camera.mode === "readable" &&
  camera.scale === 1 &&
  camera.left === 0 &&
  camera.top === 0 &&
  !camera.relations &&
  !camera.focus;
export type FigurePresentation = {
  root: HTMLElement;
  kind: "view" | "layout";
  layoutRevision: number;
  viewRevision: number;
  camera: FigureCamera;
  authored: boolean;
  /** Pixel baseline, independent of whether this commit was initiated by the user. */
  baseline: boolean;
  previousBaseline?: boolean;
  relationsChanged: boolean;
  flowChanged: boolean;
};
// Diagram and the reader are independent bundles. A module-local WeakMap
// gives them different layout histories for the very same source element.
// Node-local state shares that identity without entering cloned/serialized HTML.
const PRESENTATION = Symbol.for("airi.figure-presentation");
type PresentedFigure = HTMLElement & { [PRESENTATION]?: FigurePresentation };
export const figurePresentation = (root: HTMLElement) => (root as PresentedFigure)[PRESENTATION];
export function commitFigurePresentation(
  root: HTMLElement,
  camera: FigureCamera,
  authored: boolean,
  layout: boolean,
) {
  const previous = figurePresentation(root);
  const detail: FigurePresentation = {
    root,
    kind: layout ? "layout" : "view",
    layoutRevision: (previous?.layoutRevision ?? 0) + Number(layout),
    viewRevision: (previous?.viewRevision ?? 0) + 1,
    camera,
    authored,
    baseline: figureCameraIsBaseline(camera),
    previousBaseline: previous?.baseline,
    relationsChanged: (previous?.camera.relations ?? 0) !== (camera.relations ?? 0),
    flowChanged: !!previous && previous.camera.scale !== camera.scale,
  };
  (root as PresentedFigure)[PRESENTATION] = detail;
  dispatchEvent(new CustomEvent("airi:presentation-commit", { detail }));
}
