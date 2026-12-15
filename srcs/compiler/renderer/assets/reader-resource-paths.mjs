// Shared by the compiler and the dependency-free local preview server.
export const sharedResourcePattern = /^_assets\/[a-f0-9]{64}\.(?:css|js)$/;
export const liveReaderStylePattern = /^_assets\/reader-style-(?:entry-)?[a-f0-9]{64}\.js$/u;
export const readerStyleEntryPattern = /^_assets\/reader-style-entry-[a-f0-9]{64}\.js$/u;
export const readerStyleBodyPattern = /^(_assets\/reader-style-entry-[a-f0-9]{64})\/([a-f0-9]{64})\.js$/u;
