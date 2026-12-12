import type { KeyValueCache } from '@apollo/utils.keyvaluecache';
import type { Logger } from '@apollo/utils.logger';

export interface PersistedQueryRegistryOptions {
  cache: KeyValueCache<string>;
  ttl?: number | null;
  logger: Logger;
}

// PersistedQueryRegistry owns writes to the persisted-query registry.
//
// Two guarantees matter for a registry that is meant to back a whitelist and
// survive server restarts:
//
// 1. Writes are awaited, so by the time a registering response is sent the
//    operation has actually been durably stored (rather than being scheduled
//    in the background and lost if the process exits first).
//
// 2. Concurrent registrations of the same query hash (e.g. every operation in
//    a batch of a dozen requests that happen to register the same operation)
//    are coalesced into a single underlying cache write. The cost of a batch
//    therefore stays close to one registry round-trip instead of one per
//    operation.
export class PersistedQueryRegistry {
  private readonly cache: KeyValueCache<string>;
  private readonly ttl?: number | null;
  private readonly logger: Logger;
  private readonly inFlightWrites = new Map<string, Promise<void>>();

  constructor(options: PersistedQueryRegistryOptions) {
    this.cache = options.cache;
    this.ttl = options.ttl;
    this.logger = options.logger;
  }

  get(key: string): Promise<string | undefined> {
    return this.cache.get(key);
  }

  register(key: string, query: string): Promise<void> {
    const existing = this.inFlightWrites.get(key);
    if (existing) {
      return existing;
    }

    const write = this.writeToCache(key, query).finally(() => {
      // Only delete the slot if another registration hasn't replaced it in
      // the meantime (it cannot for the same key while this write is in
      // flight, but this keeps the invariant explicit).
      if (this.inFlightWrites.get(key) === write) {
        this.inFlightWrites.delete(key);
      }
    });
    this.inFlightWrites.set(key, write);
    return write;
  }

  private async writeToCache(key: string, query: string): Promise<void> {
    try {
      await this.cache.set(
        key,
        query,
        // Explicitly checking for `undefined` which means "not set" vs 0 or
        // null which means "no TTL".
        this.ttl !== undefined ? { ttl: this.ttl } : undefined,
      );
    } catch (err) {
      this.logger.warn(
        `Could not persist registered query ${key}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      // Re-throw so callers awaiting registration know the registry was not
      // updated; the request itself still proceeds with normal execution.
      throw err;
    }
  }
}
