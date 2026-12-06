export {
  RepositoryError,
  type TripRepository,
  type ListResult,
  type PutResult,
  type TripWithRevision,
  type SyncMeta,
} from "./repository";
export { LocalRepository, computeNextRevision } from "./localRepository";
export {
  DexieMatrixCache,
  matrixCacheKey,
  type CachedMatrix,
  type MatrixCache,
} from "./matrixCache";
