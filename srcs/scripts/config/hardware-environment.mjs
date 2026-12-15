/** Dependency-free startup bridge for Python/Make and direct Node entrypoints. */
import { threadpoolSize } from "./hardware.mjs";
console.log(JSON.stringify({ UV_THREADPOOL_SIZE: String(threadpoolSize()) }));
