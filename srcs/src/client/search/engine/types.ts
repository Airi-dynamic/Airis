import type { LogicalRangeRef } from "../../logical/logical-range";
import type { LogicalAddressIndex } from "../../logical/logical-addresses";
import type { LogicalOwnerFoldProof, LogicalOwnerFlowSpan } from "../../logical/state/logical-reading-state";
import type { MatchPages } from "../results/match-pages";
export type PageMatchRoot = {
  version: 2;
  root: LogicalRangeRef;
  owners: LogicalAddressIndex["root"] | null;
  pages: MatchPages;
};
export interface SearchOptions {
  caseSensitive: boolean;
  wholeWord: boolean;
  approximate: boolean;
  includeFolded: boolean;
}
export interface Segment {
  id: string;
  txt: string;
  folded: boolean;
  folds?: LogicalOwnerFoldProof;
  flow?: LogicalOwnerFlowSpan;
  slug: string;
  d: number;
  crumb?: string[];
  /** Current authored section; crumb contains ancestors only. */
  title?: string;
  sectionPath?: Array<{
    id: string;
    parent: string | null;
    depth: number;
    part?: string;
    title: string;
  }>;
  o?: string;
  a?: number[];
  kind?: string;
  source?: string;
  role?: "primary" | "secondary" | "context-primary" | "heading";
}
export interface SearchFilters {
  documents?: string[];
  source?: string;
  kinds?: string[];
}
export interface SearchCatalogDocument {
  id: string;
  title: string;
  collection: string;
  path: string;
}
export interface SearchHit {
  id: string;
  ranges: Array<[number, number]>;
  /** Worker page results retain packed UTF-16 pairs until a range is used. */
  packedRanges?: Uint32Array;
  /** Internal offsets into a page result's shared range buffer. */
  rangeOffset?: number;
  rangeLength?: number;
  kind: string;
  score: number;
  doc?: {
    n: string | null;
    t: string;
    f: string;
    collection?: string;
    version?: string;
  };
  segment?: Segment;
  indexUrl?: string;
  occurrences?: number;
}
export type SearchHitMetadata = { id: string; segment?: Omit<Segment, "txt" | "a"> };
export interface SearchTarget {
  id: string;
  at: number;
  until: number;
  match: string;
}
export interface SearchResult {
  /** Authenticated local range for a large page query; global queries keep their own session. */
  pageMatches?: PageMatchRoot;
  /** Internal page-Worker wire buffer; hydrated before delivering to the UI. */
  pageRangeData?: Uint32Array;
  linkedTarget?: Segment;
  hits: SearchHit[];
  total: number;
  complete: boolean;
  progress?: string;
  error?: string;
  sessionId?: number;
  rankRevision?: number;
  offset?: number;
  pageReady?: boolean;
  corpusVersions?: Record<string, string>;
  documents?: SearchCatalogDocument[];
  collections?: Array<{ name: string; file: string }>;
}
/** A rejected page preview requests the next bounded candidate batch. Final
 * results and non-page callers do not need an acknowledgement value. */
export type SearchResultDelivery = (result: SearchResult) => boolean | void | Promise<boolean | void>;
export interface SearchRequest {
  /** The page UI can navigate a verified prefix while the full corpus loads. */
  earlyPageResults?: boolean;
  /** Explicit retry reloads mutable manifests, preserving immutable corpus packs. */
  retryResources?: boolean;
  linkedTarget?: SearchTarget;
  corpusVersion?: number;
  /** Internal Worker request; the main-thread fallback keeps ordinary pairs. */
  compactRanges?: boolean;
  updates?: Array<{ owner: string; segments: Segment[] }>;
  /** Internal transport deltas apply only after an acknowledged full snapshot. */
  updateMode?: "delta";
  resetOwners?: string[];
  op: "page" | "global" | "catalog";
  query: string;
  options: SearchOptions;
  segments?: Segment[];
  indexUrl?: string;
  files?: Array<{ url: string; file: File }>;
  source?: string;
  ownerStates?: Array<[string, { hidden: boolean; folded: boolean }]>;
  limit?: number;
  offset?: number;
  filters?: SearchFilters;
}
