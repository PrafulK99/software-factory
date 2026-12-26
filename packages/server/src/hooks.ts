import { readBytes } from "./body.ts";
import type { Serve, ServeOptions } from "./serve.ts";

type HookOutcome = "accepted" | "unauthorized" | "rejected" | "unavailable";

/** Slack URL verification needs the challenge in the body. Other sources keep an empty answer. */
type HookReply = {
  status: number;
  headers?: Record<string, string>;
  body?: string;
};

type HookReceiveResult = HookOutcome | { outcome: HookOutcome; reply?: HookReply };

type WebhookDelivery = {
  transport: "webhook";
  sourceId: string;
  receivedAt: number;
  headers: Record<string, string>;
  body: Uint8Array;
};

type HookOptions = {
  sources: ReadonlySet<string>;
  now?: () => number;
  maxPendingBodies?: number;
  bodyDeadline?: () => AbortSignal;
  receive(delivery: WebhookDelivery): Promise<HookReceiveResult>;
};

function hookResult(result: HookReceiveResult): { outcome: HookOutcome; reply?: HookReply } {
  return typeof result === "string" ? { outcome: result } : result;
}

const statuses: Record<HookOutcome, number> = {
  accepted: 200,
  unauthorized: 401,
  rejected: 400,
  unavailable: 503,
};

export function createHooksHandler({
  sources,
  receive,
  now = Date.now,
  maxPendingBodies = 16,
  bodyDeadline = () => AbortSignal.timeout(5_000),
}: HookOptions) {
  let pendingBodies = 0;
  return async (request: Request): Promise<Response> => {
    const sourceId = /^\/hooks\/v1\/([a-z][a-z0-9_]{0,62})$/.exec(
      new URL(request.url).pathname,
    )?.[1];
    if (!sourceId || !sources.has(sourceId)) return new Response(null, { status: 404 });
    if (request.method !== "POST")
      return new Response(null, { status: 405, headers: { Allow: "POST" } });
    if (pendingBodies >= maxPendingBodies) {
      void request.body?.cancel().catch(() => {});
      return new Response(null, { status: 503, headers: { Connection: "close" } });
    }
    const receivedAt = now();
    const deadline = request.body ? bodyDeadline() : undefined;
    let body: Uint8Array | undefined;
    pendingBodies++;
    try {
      // Cancel the upstream stream as well as the pending read when the deadline expires.
      const input = deadline
        ? new Response(request.body?.pipeThrough(new TransformStream(), { signal: deadline }), {
            headers: request.headers,
          })
        : request;
      body = await readBytes(input, 1024 * 1024);
    } catch {
      if (deadline?.aborted)
        return new Response(null, { status: 408, headers: { Connection: "close" } });
      return new Response(null, { status: 400 });
    } finally {
      pendingBodies--;
    }
    if (!body) return new Response(null, { status: 413 });
    try {
      const { outcome, reply } = hookResult(
        await receive({
          transport: "webhook",
          sourceId,
          receivedAt,
          headers: Object.fromEntries(request.headers),
          body,
        }),
      );
      // Only a successful intake may carry a provider reply (Slack's URL challenge).
      if (outcome === "accepted" && reply)
        return new Response(reply.body ?? null, {
          status: reply.status,
          ...(reply.headers ? { headers: reply.headers } : {}),
        });
      return new Response(null, { status: statuses[outcome] });
    } catch {
      // Store and coordinator failures can be retried. Never echo request or error details.
      return new Response(null, { status: 503 });
    }
  };
}

/** A separate socket exposes only the webhook route. */
export async function serveHooks(
  options: HookOptions & Pick<ServeOptions, "port"> & { serve: Serve; hostname?: string },
) {
  const handle = createHooksHandler(options);
  const active = new Set<Promise<Response>>();
  let closing = false;
  const listener = await options.serve({
    hostname: options.hostname ?? "127.0.0.1",
    port: options.port,
    fetch(request) {
      if (closing) return new Response(null, { status: 503 });
      const response = handle(request).finally(() => active.delete(response));
      active.add(response);
      return response;
    },
  });
  return {
    ...listener,
    async close() {
      closing = true;
      try {
        await listener.close();
      } finally {
        // A listener can cut connections while their intake writes are still in flight.
        await Promise.allSettled(active);
      }
    },
  };
}
