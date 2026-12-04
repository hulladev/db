import type { QueryHandle, ReadonlyResult } from "@hulla/db";

interface LiveResponseOptions<T> {
  /** Return a stable identifier for this principal and authorized view, or null to deny. */
  authorize(request: Request): PromiseLike<string | null> | string | null;
  query(scope: string): QueryHandle<T>;
  serialize?(snapshot: ReadonlyResult<T>): unknown;
  recheckIntervalMs?: number;
}

/** Serve a scoped query as EventSource snapshots. A clean EOF requests a fresh invocation. */
export async function liveResponse<T>(request: Request, options: LiveResponseOptions<T>): Promise<Response> {
  const headers = { "cache-control": "private, no-store, no-transform" };
  if (request.method !== "GET") return new Response(null, { status: 405, headers: { ...headers, allow: "GET" } });
  const interval = options.recheckIntervalMs ?? 30_000;
  if (!Number.isSafeInteger(interval) || interval < 1 || interval > 2_147_483_647) throw new RangeError("Invalid authorization check interval");
  request.signal.throwIfAborted();
  let scope: string | null;
  try { scope = await options.authorize(request); }
  catch { return new Response(null, { status: 503, headers }); }
  if (typeof scope !== "string" || !scope.length) return new Response(null, { status: 403, headers });
  const authorized = scope;
  const encoder = new TextEncoder();
  const subscription = new AbortController();
  let controller: ReadableStreamDefaultController<Uint8Array>;
  let timer: ReturnType<typeof setTimeout>;
  let latest: { data: ReadonlyResult<T> } | undefined;
  let checking = false;

  function stop(event?: "access-revoked" | "query-error" | "schema-mismatch", cancelled = false) {
    if (subscription.signal.aborted) return;
    subscription.abort();
    request.signal.removeEventListener("abort", abort);
    clearTimeout(timer);
    latest = undefined;
    if (!cancelled) {
      if (event) controller.enqueue(encoder.encode(`event: ${event}\ndata: null\n\n`));
      controller.close();
    }
  }
  function abort() { stop(); }
  // Serialize policy checks. A slow reader retains at most one pending snapshot
  // in addition to the stream queue; a later snapshot supersedes it.
  async function check() {
    if (checking || subscription.signal.aborted) return;
    checking = true;
    clearTimeout(timer);
    try {
      if (await options.authorize(request) !== authorized) { stop("access-revoked"); return; }
      if (subscription.signal.aborted || !latest || (controller.desiredSize ?? 0) <= 0) return;
      const snapshot = latest.data;
      latest = undefined;
      const value = options.serialize ? options.serialize(snapshot) : snapshot;
      const json = JSON.stringify(value, (_, item: unknown) => typeof item === "bigint" ? String(item) : item);
      if (json === undefined) throw new TypeError("Snapshot requires a JSON representation");
      controller.enqueue(encoder.encode(`data: ${json}\n\n`));
    } catch { stop("query-error"); }
    finally {
      checking = false;
      if (!subscription.signal.aborted) timer = setTimeout(check, interval);
    }
  }
  const body = new ReadableStream<Uint8Array>({
    start(stream) {
      controller = stream;
      if (request.signal.aborted) { stop(); return; }
      request.signal.addEventListener("abort", abort, { once: true });
      timer = setTimeout(check, interval);
      try {
        options.query(authorized).subscribe(state => {
          if (state.status === "success") {
            latest = { data: state.data };
            if ((controller.desiredSize ?? 0) > 0) void check();
          } else if (state.status === "error") {
            const error = state.error;
            if (typeof error === "object" && error !== null && "code" in error && error.code === "live_reconnect") stop();
            else if (typeof error === "object" && error !== null && "code" in error && error.code === "schema_mismatch") stop("schema-mismatch");
            else stop("query-error");
          }
        }, { signal: subscription.signal });
      } catch { stop("query-error"); }
    },
    pull() { if (latest) return check(); },
    cancel() { stop(undefined, true); },
  });
  return new Response(body, { headers: { ...headers, "content-type": "text/event-stream; charset=utf-8" } });
}
