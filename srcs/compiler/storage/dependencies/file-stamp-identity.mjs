/** A pure file witness; acquisition-clock policy lives in file-stamp.mjs. */
export const fileStamp = (s) => `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
