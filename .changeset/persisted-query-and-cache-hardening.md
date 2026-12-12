---
'@apollo/server': minor
'@apollo/server-plugin-response-cache': minor
'@apollo/server-integration-testsuite': patch
---

Hardening for persisted queries, response caching, and batched requests:

- Add `persistedQueries.allowUnregisteredQueries: false` to run the persisted-query registry as a strict whitelist. Unregistered operations (including requests that carry a full `query` string) are rejected with `PERSISTED_QUERY_NOT_FOUND` instead of being registered and executed on the fly.
- Persisted-query registry writes are now awaited before the response completes and coalesced per hash, so a durable cache backend keeps the full registry across restarts and a batch adds at most one registry round-trip.
- Add `batch.operationTimeoutMs` to give each operation in a batch its own independent timeout. A timed-out operation returns an error in its own response slot without changing the shared HTTP status or affecting sibling operations.
- The response cache plugin now tags cached responses with the entities they read and supports immediate invalidation after data changes, via an `invalidationForMutation` hook, automatic mutation invalidation, and an on-context `responseCacheInvalidationSymbol` handle (`invalidate` / `invalidateAll`).
