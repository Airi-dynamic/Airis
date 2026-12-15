/** Physical fragment containers; logical gzip/script identities remain unchanged. */
export const MINIMAP_FRAGMENT_PACK_FORMAT = "airi-minimap-fragment-ranges/1";
// Actual canonical script bytes are bounded at 256 KiB, targeted at 128 KiB.
export const MINIMAP_FRAGMENT_PACK_MAX_RAW = 196596;
export const MINIMAP_FRAGMENT_PACK_TARGET_RAW = 98292;
const hash = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
export function minimapFragmentLocation(value) {
  if (
    !value ||
    !hash(value.pack) ||
    !Number.isSafeInteger(value.offset) ||
    value.offset < 0 ||
    value.offset % 3 ||
    !Number.isSafeInteger(value.bytes) ||
    value.bytes < 1 ||
    value.offset + value.bytes > MINIMAP_FRAGMENT_PACK_MAX_RAW
  )
    throw Error("Invalid minimap fragment location");
  return { pack: value.pack, offset: value.offset, bytes: value.bytes };
}
export function minimapFragmentRange(value) {
  const location = minimapFragmentLocation(value),
    start = 13 + (location.offset / 3) * 4,
    length = Math.ceil(location.bytes / 3) * 4;
  return { start, end: start + length - 1, length };
}

/** Every typed DOM/image surface shares one profile-local physical table. */
export function minimapFragmentProfileStreams(profile) {
  if (!Array.isArray(profile.rows) && !profile.rowDirectory) throw Error("Missing native fragment rows");
  const levels = [
    ...(profile.overviews ?? []),
    ...["outline", "explorer"].flatMap((kind) => profile.sidebars?.[kind]?.overviews ?? []),
  ];
  return [...(profile.rows ? [profile.rows] : []), ...levels.map((level) => level.tiles ?? [])];
}
/** Persisted locators are [packIndex,offset,bytes]. Hydrate once at the existing
 * profile boundary; all selectors/clones retain the same logical reference. */
export function expandMinimapFragmentProfiles(value) {
  const profiles = value.profiles;
  if (value.fragmentPayloadFormat !== MINIMAP_FRAGMENT_PACK_FORMAT) {
    if (profiles.some((profile) => profile.fragmentPacks !== undefined))
      throw Error("Unsupported native fragment pack table");
    return profiles; // Direct products and the earlier typed range locators.
  }
  for (const profile of profiles) {
    const packs = profile.fragmentPacks;
    if (!Array.isArray(packs) || packs.some((pack) => !hash(pack)))
      throw Error("Invalid native fragment pack table");
    for (const stream of minimapFragmentProfileStreams(profile))
      for (const ref of stream) {
        if (!ref.location) continue; // Oversized/direct legacy payload.
        if (!Array.isArray(ref.location)) {
          const location = minimapFragmentLocation(ref.location);
          if (!packs.includes(location.pack)) throw Error("Unowned native fragment location");
          continue; // A previously hydrated profile remains idempotent.
        }
        const [index, offset, bytes] = ref.location;
        if (
          ref.file ||
          ref.location.length !== 3 ||
          !Number.isSafeInteger(index) ||
          index < 0 ||
          index >= packs.length
        )
          throw Error("Invalid native fragment pack index");
        ref.location = minimapFragmentLocation({ pack: packs[index], offset, bytes });
      }
  }
  return profiles;
}
