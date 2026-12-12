import type {
  BaseContext,
  HTTPGraphQLRequest,
  HTTPGraphQLResponse,
} from './externalTypes/index.js';
import type {
  ApolloServer,
  ApolloServerInternals,
  SchemaDerivedData,
} from './ApolloServer.js';
import { newHTTPGraphQLHead, runHttpQuery } from './runHttpQuery.js';
import { BadRequestError } from './internalErrorClasses.js';
import { normalizeAndFormatErrors } from './errorNormalize.js';

// Returns a promise that rejects with the timeout's reason once
// `timeoutMs` elapses. `AbortSignal.timeout` creates an independent timer per
// call, which is exactly what gives every operation in a batch its own
// timeout budget instead of sharing one batch-wide deadline.
function operationTimeoutSignal(timeoutMs: number): AbortSignal {
  return AbortSignal.timeout(timeoutMs);
}

// Combines the request's own signal (client disconnect) with a per-operation
// timeout signal so either one can abort just this operation.
function combineSignals(signals: AbortSignal[]): AbortSignal {
  return AbortSignal.any(signals);
}

function timeoutErrorBody<TContext extends BaseContext>(
  internals: ApolloServerInternals<TContext>,
  index: number,
  operationTimeoutMs: number,
): string | Promise<string> {
  const { formattedErrors } = normalizeAndFormatErrors([
    new BadRequestError(
      `Operation ${index} timed out after ${operationTimeoutMs}ms.`,
    ),
  ]);
  return internals.stringifyResult({ errors: formattedErrors });
}

async function runBatchedHttpQuery<TContext extends BaseContext>({
  server,
  batchRequest,
  body,
  contextValue,
  schemaDerivedData,
  internals,
}: {
  server: ApolloServer<TContext>;
  batchRequest: HTTPGraphQLRequest;
  body: unknown[];
  contextValue: TContext;
  schemaDerivedData: SchemaDerivedData;
  internals: ApolloServerInternals<TContext>;
}): Promise<HTTPGraphQLResponse> {
  if (body.length === 0) {
    throw new BadRequestError('No operations found in request.');
  }

  // This single HTTPGraphQLHead is shared across all the operations in the
  // batch. This means that any changes to response headers or status code from
  // one operation can be immediately seen by other operations. Plugins that set
  // response headers or status code can then choose to combine the data they
  // are setting with data that may already be there from another operation as
  // they choose.
  const sharedResponseHTTPGraphQLHead = newHTTPGraphQLHead();
  const responseBodies = await Promise.all(
    body.map(async (bodyPiece: unknown, index: number) => {
      const operationTimeoutMs = internals.batch.operationTimeoutMs;
      let timeoutSignal: AbortSignal | undefined;
      const statusBeforeOperation = sharedResponseHTTPGraphQLHead.status;
      const singleRequest: HTTPGraphQLRequest = {
        ...batchRequest,
        body: bodyPiece,
      };

      if (operationTimeoutMs !== undefined) {
        timeoutSignal = operationTimeoutSignal(operationTimeoutMs);
        const parentSignal = batchRequest.signal;
        singleRequest.signal = parentSignal
          ? combineSignals([parentSignal, timeoutSignal])
          : timeoutSignal;
      }

      try {
        const response = await runHttpQuery({
          server,
          httpRequest: singleRequest,
          contextValue,
          schemaDerivedData,
          internals,
          sharedResponseHTTPGraphQLHead,
        });

        if (response.body.kind === 'chunked') {
          throw Error(
            'Incremental delivery is not implemented for batch requests',
          );
        }

        // The request pipeline reports an aborted operation as a normal
        // GraphQL error response, but it sets the shared HTTP status to 500.
        // When the abort came from this operation's own timeout, keep that
        // failure contained to its slot instead of failing the whole batch.
        if (
          timeoutSignal?.aborted &&
          !(batchRequest.signal?.aborted ?? false)
        ) {
          sharedResponseHTTPGraphQLHead.status = statusBeforeOperation;
          return timeoutErrorBody(internals, index, operationTimeoutMs!);
        }
        return response.body.string;
      } catch (error) {
        // A per-operation timeout is isolated to this slot. The request
        // pipeline normally turns an aborted signal into a GraphQL error
        // response rather than throwing, but either way a timeout must not
        // change the shared HTTP status/headers seen by the rest of the batch
        // or reject the whole `Promise.all`. Restore the shared status to what
        // it was before this operation ran and surface a clear error in this
        // operation's slot only. The independent `AbortSignal.timeout` timer
        // also guarantees a slow sibling cannot extend this operation's
        // budget, nor vice versa.
        const timedOut =
          timeoutSignal?.aborted && !(batchRequest.signal?.aborted ?? false);
        if (!timedOut) {
          throw error;
        }

        sharedResponseHTTPGraphQLHead.status = statusBeforeOperation;
        return timeoutErrorBody(internals, index, operationTimeoutMs!);
      }
    }),
  );
  return {
    ...sharedResponseHTTPGraphQLHead,
    body: { kind: 'complete', string: `[${responseBodies.join(',')}]` },
  };
}

export async function runPotentiallyBatchedHttpQuery<
  TContext extends BaseContext,
>(
  server: ApolloServer<TContext>,
  httpGraphQLRequest: HTTPGraphQLRequest,
  contextValue: TContext,
  schemaDerivedData: SchemaDerivedData,
  internals: ApolloServerInternals<TContext>,
): Promise<HTTPGraphQLResponse> {
  if (!(
    httpGraphQLRequest.method === 'POST' &&
    Array.isArray(httpGraphQLRequest.body)
  )) {
    return await runHttpQuery({
      server,
      httpRequest: httpGraphQLRequest,
      contextValue,
      schemaDerivedData,
      internals,
      sharedResponseHTTPGraphQLHead: null,
    });
  }
  if (internals.allowBatchedHttpRequests) {
    return await runBatchedHttpQuery({
      server,
      batchRequest: httpGraphQLRequest,
      body: httpGraphQLRequest.body as unknown[],
      contextValue,
      schemaDerivedData,
      internals,
    });
  }
  throw new BadRequestError('Operation batching disabled.');
}
