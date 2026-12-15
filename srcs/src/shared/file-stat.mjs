/** Identity of a captured stat result; no filesystem or clock is consulted. */
export const fileStamp = (s) => `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
