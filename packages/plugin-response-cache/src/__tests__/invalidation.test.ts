import { ApolloServer } from '@apollo/server';
import { startStandaloneServer } from '@apollo/server/standalone';
import ApolloServerPluginResponseCache, {
  responseCacheInvalidationSymbol,
  type ResponseCacheInvalidation,
} from '../index.js';
import request from 'supertest';
import { describe, it, expect, afterEach } from 'vitest';

// Simple durable-enough cache for the test: the same Map backs the server
// across logical "restarts" within a test.
class MapCache {
  constructor(private readonly store: Map<string, string> = new Map()) {}

  async get(key: string) {
    return this.store.get(key);
  }

  async set(key: string, value: string) {
    this.store.set(key, value);
  }

  async delete(key: string) {
    this.store.delete(key);
  }
}

const typeDefs = `#graphql
  enum CacheControlScope {
    PUBLIC
    PRIVATE
  }
  directive @cacheControl(
    maxAge: Int
    scope: CacheControlScope!
  ) on FIELD_DEFINITION | OBJECT | INTERFACE
  type Query {
    cachedThing: String @cacheControl(maxAge: 1000, scope: PUBLIC)
    otherThing: String @cacheControl(maxAge: 1000, scope: PUBLIC)
  }
  type Mutation {
    updateThing(value: String!): String
    updateOther(value: String!): String
  }
`;

describe('response cache invalidation', () => {
  let server: ApolloServer | undefined;
  let url: string | undefined;

  afterEach(async () => {
    await server?.stop();
    server = undefined;
  });

  async function setup() {
    const state = { thing: 'initial-thing', other: 'initial-other' };
    let resolverCalls = { cachedThing: 0, otherThing: 0 };
    const cache = new MapCache();

    server = new ApolloServer({
      typeDefs,
      cache: cache as any,
      resolvers: {
        Query: {
          cachedThing() {
            resolverCalls.cachedThing++;
            return state.thing;
          },
          otherThing() {
            resolverCalls.otherThing++;
            return state.other;
          },
        },
        Mutation: {
          updateThing(_root, { value }: { value: string }) {
            state.thing = value;
            return value;
          },
          updateOther(_root, { value }: { value: string }) {
            state.other = value;
            return value;
          },
        },
      },
      plugins: [
        ApolloServerPluginResponseCache({
          // The mutation field names don't match the query field names, so
          // declare the affected query entities explicitly.
          async invalidationForMutation(requestContext) {
            const mutationFields =
              requestContext.operation?.selectionSet.selections
                .filter((s) => s.kind === 'Field')
                .map((s) => ('name' in s ? s.name.value : '')) ?? [];
            if (mutationFields.includes('updateThing')) {
              return [{ typeName: 'Query', fieldName: 'cachedThing' }];
            }
            if (mutationFields.includes('updateOther')) {
              return [{ typeName: 'Query', fieldName: 'otherThing' }];
            }
            return [];
          },
        }),
      ],
    });
    ({ url } = await startStandaloneServer(server, {
      listen: { port: 0 },
    }));

    return {
      url: url!,
      getResolverCalls: () => resolverCalls,
      cache,
    };
  }

  async function post(targetUrl: string, query: string) {
    const result = await request(targetUrl).post('/').send({ query });
    return result.body;
  }

  it('serves cached values until a mutation, then immediately reflects new data', async () => {
    const { url: targetUrl, getResolverCalls } = await setup();

    // First request populates the cache.
    let body = await post(targetUrl, '{ cachedThing }');
    expect(body.data.cachedThing).toBe('initial-thing');
    expect(getResolverCalls().cachedThing).toBe(1);

    // Second request is a cache hit: the resolver does not run again.
    body = await post(targetUrl, '{ cachedThing }');
    expect(body.data.cachedThing).toBe('initial-thing');
    expect(getResolverCalls().cachedThing).toBe(1);

    // Data changes through a mutation.
    body = await post(
      targetUrl,
      'mutation { updateThing(value: "new-thing") }',
    );
    expect(body.data.updateThing).toBe('new-thing');

    // The related cache entry is invalidated immediately: the next query
    // recomputes and returns the fresh value instead of waiting for the TTL.
    body = await post(targetUrl, '{ cachedThing }');
    expect(body.data.cachedThing).toBe('new-thing');
    expect(getResolverCalls().cachedThing).toBe(2);
  });

  it('keeps unrelated cached responses valid when another entity changes', async () => {
    const { url: targetUrl, getResolverCalls } = await setup();

    await post(targetUrl, '{ cachedThing }');
    await post(targetUrl, '{ otherThing }');
    expect(getResolverCalls()).toEqual({ cachedThing: 1, otherThing: 1 });

    // Changing "thing" must not evict the independently cached "other" query.
    await post(targetUrl, 'mutation { updateOther(value: "changed") }');

    const thingBody = await post(targetUrl, '{ cachedThing }');
    expect(thingBody.data.cachedThing).toBe('initial-thing');
    expect(getResolverCalls().cachedThing).toBe(1);

    const otherBody = await post(targetUrl, '{ otherThing }');
    expect(otherBody.data.otherThing).toBe('changed');
    expect(getResolverCalls().otherThing).toBe(2);
  });

  it('exposes an explicit invalidation handle on the context', async () => {
    const state = { thing: 'initial' };
    let invalidationHandle: ResponseCacheInvalidation | undefined;
    server = new ApolloServer({
      typeDefs,
      resolvers: {
        Query: {
          cachedThing: () => state.thing,
          otherThing: () => 'other',
        },
        Mutation: {
          async updateThing(_root, { value }: { value: string }, context) {
            state.thing = value;
            invalidationHandle = (context as Record<symbol, unknown>)[
              responseCacheInvalidationSymbol
            ] as ResponseCacheInvalidation;
            await invalidationHandle.invalidate({ typeName: 'Query' });
            return value;
          },
          updateOther: () => 'other',
        },
      },
      plugins: [
        ApolloServerPluginResponseCache({ invalidateOnMutation: false }),
      ],
    });
    ({ url } = await startStandaloneServer(server, {
      listen: { port: 0 },
    }));

    await post(url!, '{ cachedThing }');
    await post(url!, 'mutation { updateThing(value: "manual") }');
    expect(invalidationHandle).toBeDefined();

    const body = await post(url!, '{ cachedThing }');
    expect(body.data.cachedThing).toBe('manual');
  });

  it('invalidates via the on-context handle without enabling automatic mutation handling', async () => {
    const state = { thing: 'v1' };
    let reads = 0;
    const matchingTypeDefs = `#graphql
      enum CacheControlScope { PUBLIC PRIVATE }
      directive @cacheControl(maxAge: Int, scope: CacheControlScope!)
        on FIELD_DEFINITION | OBJECT | INTERFACE
      type Query {
        thing: String @cacheControl(maxAge: 1000, scope: PUBLIC)
      }
      type Mutation {
        thing(value: String!): String
      }
    `;
    server = new ApolloServer({
      typeDefs: matchingTypeDefs,
      resolvers: {
        Query: {
          thing: () => {
            reads++;
            return state.thing;
          },
        },
        Mutation: {
          async thing(
            _root: unknown,
            { value }: { value: string },
            context: Record<symbol, unknown>,
          ) {
            state.thing = value;
            const handle = context[
              responseCacheInvalidationSymbol
            ] as ResponseCacheInvalidation;
            await handle.invalidate({ typeName: 'Query', fieldName: 'thing' });
            return value;
          },
        },
      },
      plugins: [
        ApolloServerPluginResponseCache({ invalidateOnMutation: false }),
      ],
    });
    ({ url } = await startStandaloneServer(server, {
      listen: { port: 0 },
    }));

    await post(url!, '{ thing }');
    await post(url!, '{ thing }');
    expect(reads).toBe(1);

    await post(url!, 'mutation { thing(value: "v2") }');

    const body = await post(url!, '{ thing }');
    expect(body.data.thing).toBe('v2');
    expect(reads).toBe(2);
  });
});
