import { LogicalRangeWriter } from "../../logical/storage/logical-range-writer.mjs";
import { minimapFragmentLocation } from "../../../src/shared/minimap/minimap-fragment-pack.mjs";
import { NativeMinimapRangePublisher } from "./minimap-native-range.mjs";

/** Pixels keep their existing immutable payload/pack addresses. Only the
 * ordered locator table moves into ordinary authenticated range pages. */
export async function pageMinimapTiles(profiles, store, outputs, signal, context = {}) {
  const publisher = new NativeMinimapRangePublisher(store, (file, hash) => outputs.set(file, hash), signal);
  for (const profile of profiles) {
    const levels = [
      ...(profile.overviews ?? []).map((level) => ({ surface: "body", level })),
      ...Object.entries(profile.sidebars ?? {}).flatMap(([surface, sidebar]) =>
        (sidebar.overviews ?? []).map((level) => ({ surface, level })),
      ),
    ];
    for (const { surface, level } of levels) {
      if (!level.tiles) continue;
      const writer = new LogicalRangeWriter(publisher.emit, { inlineBytes: 4096 });
      let end = 0;
      for (const [index, original] of level.tiles.entries()) {
        signal?.throwIfAborted();
        const tile = { ...original },
          // New producers retain the partition endpoint. Legacy profiles keep
          // their original top/height representation and its strict checks.
          next = tile.end ?? tile.top + tile.height;
        if (
          tile.top < end ||
          !Number.isFinite(next) ||
          next < tile.top ||
          (tile.end !== undefined && next - tile.top !== tile.height)
        )
          throw Error(
            "Minimap tiles lost their ordered logical coverage: " +
              JSON.stringify({
                ...context,
                theme: profile.profile?.theme,
                viewportWidth: profile.profile?.viewportWidth,
                dpr: profile.profile?.dpr,
                surface,
                divisor: level.divisor,
                index,
                previousEnd: end,
                top: tile.top,
                height: tile.height,
                end: next,
              }),
          );
        if (Array.isArray(tile.location)) {
          const [index, offset, bytes] = tile.location;
          tile.location = minimapFragmentLocation({ pack: profile.fragmentPacks[index], offset, bytes });
        }
        writer.append(tile, next - end);
        end = next;
        await publisher.flush();
      }
      level.tileDirectory = writer.finish();
      delete level.tiles;
    }
  }
  await publisher.flush(true);
}
