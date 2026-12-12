export type { LassiFs, FileStat } from './types.js';
export { nodeFs } from './node.js';
export { assertStorageIdle, STORAGE_LOCK, withStorageLock } from './storage-lock.js';
export { displayPath, pathApi, portablePath, resolvePath, toPosix } from './paths.js';
