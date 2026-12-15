/** Alias and internal identity spaces cannot collide with authored spellings. */
export const logicalNodeAddress = (kind, key) => JSON.stringify([kind, key]);
export const logicalSourceMemberAddress = (source, key) => logicalNodeAddress("source-member", [source, key]);
