/** Standalone readers can replace this presentation in their own build root. */
export interface ReaderPresentation {
  startSession?: () => Promise<void>;
  /** Start optional presentation while the reader prepares. Call the returned
   * function when the document can be revealed. */
  presentStartup?: (signal: AbortSignal) => (() => Promise<void>) | undefined;
  sectionControls: boolean;
  searchOptions: boolean;
  outlineSearch?: boolean;
  searchFoldedByDefault: boolean;
  outlineDepth?: number;
  outlineControlsBody: boolean;
  showBreadcrumbTitle: boolean;
  holdToBookmark?: boolean;
  outlineDrawerMaxWidth?: number;
  searchDrawerMaxWidth?: number;
  /** Fraction of the workspace available to a docked outline in compact mode. */
  compactOutlineRatio?: number;
  /** Search and outline focus may temporarily move away from the article. */
  touchMapSurface?: "active" | "focused";
}

export const presentation: ReaderPresentation = {
  sectionControls: true,
  searchOptions: true,
  searchFoldedByDefault: false,
  outlineControlsBody: true,
  showBreadcrumbTitle: true,
};
