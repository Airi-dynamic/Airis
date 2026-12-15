const axes = ["fontScale", "codeFontScale", "dslFontScale"];
/** Controls proven absent from a block do not multiply its geometry/paint
 * products. The fixed font environment still invalidates changed font files. */
export function minimapBlockFontProfile(profile, mask) {
  const result = { ...profile, fontSignature: profile.fontEnvironment ?? profile.fontSignature };
  axes.forEach((name, index) => {
    if (!(mask & (1 << index))) result[name] = 1;
  });
  return result;
}
