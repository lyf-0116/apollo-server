import { createHash } from '@apollo/utils.createhash';
import type { KeyValueCache } from '@apollo/utils.keyvaluecache';
import { ApolloServer } from '../index.js';
import { describe, it, expect } from 'vitest';

const TEST_QUERY = 'query { testString }';
const TEST_HASH = createHash('sha256').update(TEST_QUERY).digest('hex');

const typeDefs = `#graphql
  type Query {
    testString: String
  }
`;

const resolvers = {
  Query: {
    testString: () => 'it works',
  },
};

function persistedExtension(sha256Hash: string) {
  return {
    persistedQuery: {
      version: 1,
      sha256Hash,
    },
  };
}

// A cache that records every write so tests can assert that registrations are
// durably committed (and how many underlying writes a batch caused).
class RecordingCache implements KeyValueCache<string> {
  readonly store = new Map<string, string>();
  setCalls = 0;

  async get(key: string) {
    return this.store.get(key);
  }

  async set(key: string, value: string) {
    this.setCalls++;
    this.store.set(key, value);
  }

  async delete(key: string) {
    this.store.delete(key);
  }
}

describe('persisted query whitelist (allowUnregisteredQueries: false)', () => {
  it('rejects a hashed query that has not been registered', async () => {
    const cache = new RecordingCache();
    const server = new ApolloServer({
      typeDefs,
      resolvers,
      persistedQueries: { cache, allowUnregisteredQueries: false },
    });
    await server.start();

    const response = await server.executeOperation({
      extensions: persistedExtension(TEST_HASH),
    });
    expect(response.body.kind).toBe('single');
    if (response.body.kind !== 'single') throw Error('unexpected body');
    expect(response.body.singleResult.data).toBeUndefined();
    expect(response.body.singleResult.errors?.[0].extensions?.code).toBe(
      'PERSISTED_QUERY_NOT_FOUND',
    );

    await server.stop();
  });

  it('rejects a full-text query that has not been registered', async () => {
    const cache = new RecordingCache();
    const server = new ApolloServer({
      typeDefs,
      resolvers,
      persistedQueries: { cache, allowUnregisteredQueries: false },
    });
    await server.start();

    const response = await server.executeOperation({ query: TEST_QUERY });
    expect(response.body.kind).toBe('single');
    if (response.body.kind !== 'single') throw Error('unexpected body');
    expect(response.body.singleResult.data).toBeUndefined();
    expect(response.body.singleResult.errors?.[0].extensions?.code).toBe(
      'PERSISTED_QUERY_NOT_FOUND',
    );
    // The rejected query must not have registered itself on the way through.
    expect(cache.setCalls).toBe(0);

    await server.stop();
  });

  it('rejects an in-band registration attempt instead of executing it', async () => {
    const cache = new RecordingCache();
    const server = new ApolloServer({
      typeDefs,
      resolvers,
      persistedQueries: { cache, allowUnregisteredQueries: false },
    });
    await server.start();

    const response = await server.executeOperation({
      query: TEST_QUERY,
      extensions: persistedExtension(TEST_HASH),
    });
    expect(response.body.kind).toBe('single');
    if (response.body.kind !== 'single') throw Error('unexpected body');
    expect(response.body.singleResult.data).toBeUndefined();
    expect(response.body.singleResult.errors?.[0].extensions?.code).toBe(
      'PERSISTED_QUERY_NOT_FOUND',
    );
    expect(cache.setCalls).toBe(0);

    await server.stop();
  });

  it('executes a query that was registered out of band in the cache', async () => {
    const cache = new RecordingCache();
    // Simulate a registry populated by a deploy/startup pipeline. Note the
    // APQ prefix is added by Apollo Server itself.
    cache.store.set(`apq:${TEST_HASH}`, TEST_QUERY);
    const server = new ApolloServer({
      typeDefs,
      resolvers,
      persistedQueries: { cache, allowUnregisteredQueries: false },
    });
    await server.start();

    const hashedResponse = await server.executeOperation({
      extensions: persistedExtension(TEST_HASH),
    });
    expect(hashedResponse.body.kind).toBe('single');
    if (hashedResponse.body.kind !== 'single') throw Error('unexpected body');
    expect(hashedResponse.body.singleResult.errors).toBeUndefined();
    expect(hashedResponse.body.singleResult.data).toEqual({
      testString: 'it works',
    });

    await server.stop();
  });

  it('executes a registered hash even when the full query text is also sent', async () => {
    const cache = new RecordingCache();
    cache.store.set(`apq:${TEST_HASH}`, TEST_QUERY);
    const server = new ApolloServer({
      typeDefs,
      resolvers,
      persistedQueries: { cache, allowUnregisteredQueries: false },
    });
    await server.start();

    const response = await server.executeOperation({
      query: TEST_QUERY,
      extensions: persistedExtension(TEST_HASH),
    });
    expect(response.body.kind).toBe('single');
    if (response.body.kind !== 'single') throw Error('unexpected body');
    expect(response.body.singleResult.data).toEqual({
      testString: 'it works',
    });
    // Already registered: no new write.
    expect(cache.setCalls).toBe(0);

    await server.stop();
  });

  it('keeps the default APQ behavior when the flag is not set', async () => {
    const cache = new RecordingCache();
    const server = new ApolloServer({
      typeDefs,
      resolvers,
      persistedQueries: { cache },
    });
    await server.start();

    // An in-band registration executes and registers in one round trip.
    const response = await server.executeOperation({
      query: TEST_QUERY,
      extensions: persistedExtension(TEST_HASH),
    });
    expect(response.body.kind).toBe('single');
    if (response.body.kind !== 'single') throw Error('unexpected body');
    expect(response.body.singleResult.data).toEqual({
      testString: 'it works',
    });
    expect(cache.setCalls).toBe(1);

    // And the subsequent hashed-only request is a cache hit.
    const hit = await server.executeOperation({
      extensions: persistedExtension(TEST_HASH),
    });
    expect(hit.body.kind).toBe('single');
    if (hit.body.kind !== 'single') throw Error('unexpected body');
    expect(hit.body.singleResult.data).toEqual({
      testString: 'it works',
    });

    await server.stop();
  });
});

describe('persisted query registry durability', () => {
  it('commits the registration to the cache before the response completes', async () => {
    const cache = new RecordingCache();
    const server = new ApolloServer({
      typeDefs,
      resolvers,
      persistedQueries: { cache },
    });
    await server.start();

    const response = await server.executeOperation({
      query: TEST_QUERY,
      extensions: persistedExtension(TEST_HASH),
    });
    expect(response.body.kind).toBe('single');
    if (response.body.kind !== 'single') throw Error('unexpected body');
    expect(response.body.singleResult.data).toEqual({
      testString: 'it works',
    });

    // By the time the response is returned, the registry entry is durably
    // present: a freshly constructed server reusing the same cache serves the
    // hashed query without re-registration.
    expect(cache.store.get(`apq:${TEST_HASH}`)).toBe(TEST_QUERY);

    const restarted = new ApolloServer({
      typeDefs,
      resolvers,
      persistedQueries: { cache },
    });
    await restarted.start();
    const afterRestart = await restarted.executeOperation({
      extensions: persistedExtension(TEST_HASH),
    });
    expect(afterRestart.body.kind).toBe('single');
    if (afterRestart.body.kind !== 'single') throw Error('unexpected body');
    expect(afterRestart.body.singleResult.data).toEqual({
      testString: 'it works',
    });
    expect(afterRestart.body.singleResult.errors).toBeUndefined();
    await restarted.stop();

    await server.stop();
  });

  it('coalesces concurrent registrations of the same hash into one cache write', async () => {
    const cache = new RecordingCache();
    const server = new ApolloServer({
      typeDefs,
      resolvers,
      allowBatchedHttpRequests: true,
      persistedQueries: { cache },
    });
    await server.start();

    const piece = {
      query: TEST_QUERY,
      extensions: persistedExtension(TEST_HASH),
    };
    const results = await Promise.all(
      Array.from({ length: 12 }, () =>
        server.executeOperation({
          query: piece.query,
          extensions: piece.extensions,
        }),
      ),
    );
    for (const response of results) {
      expect(response.body.kind).toBe('single');
      if (response.body.kind !== 'single') throw Error('unexpected body');
      expect(response.body.singleResult.data).toEqual({
        testString: 'it works',
      });
    }
    // A dozen concurrent registrations of the same operation collapse to a
    // single underlying cache write, keeping batch overhead close to one
    // registry round-trip.
    expect(cache.setCalls).toBe(1);

    await server.stop();
  });
});
