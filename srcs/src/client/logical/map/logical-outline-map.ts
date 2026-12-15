import type { LogicalRange } from "../logical-range";

export type OutlineMapCoordinate = { ordinal: number };
export type OutlineMapRow = {
  id: string;
  ordinal: number;
  top: number;
  height: number;
  warm(signal: AbortSignal): Promise<void>;
  render(): HTMLElement | null;
  bootstrapReady(): boolean;
  prepare(signal: AbortSignal): Promise<HTMLElement>;
};
/** The existing directory owns the physical band, preparation and commit.
 * Maps receive immutable coordinates and finite row requests, never its DOM. */
export type LogicalOutlineMap = {
  snapshot(): {
    generation: string;
    geometry: string;
    revision: number;
    total: number;
    viewportTop: number;
    viewportHeight: number;
    origin: number;
    baseline: boolean;
  };
  geometry(): LogicalRange<OutlineMapCoordinate>;
  adopt(directory: LogicalRange<OutlineMapCoordinate>, signal: AbortSignal): Promise<void>;
  range(from: number, to: number, signal: AbortSignal): AsyncGenerator<OutlineMapRow>;
  locate(id: string, signal: AbortSignal): Promise<OutlineMapRow | null>;
  locateReady(id: string): OutlineMapRow | null | undefined;
  measure(rows: { ordinal: number; height: number }[], signal: AbortSignal): Promise<void>;
  navigate(position: number, signal: AbortSignal): Promise<void>;
};
