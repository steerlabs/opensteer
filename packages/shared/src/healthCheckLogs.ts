import { LogController, type FastifyRequest } from "fastify";

type Options = ConstructorParameters<typeof LogController>[0];

/**
 * Request logging for a service whose health is asked for every few seconds: a check that was
 * answered well leaves no line, one that was not leaves one with its route and status. Any other
 * request that is refused names its route in its last line too.
 */
export class HealthCheckLogController extends LogController {
  readonly #routes: ReadonlySet<string>;

  constructor(routes: readonly string[], options?: Options) {
    super(options);
    this.#routes = new Set(routes);
  }

  #isHealthCheck(request: FastifyRequest): boolean {
    // Fastify answers HEAD on every GET route, and some monitors ask that way.
    return (
      (request.method === "GET" || request.method === "HEAD") &&
      this.#routes.has(request.routeOptions.url ?? "")
    );
  }

  override incomingRequest(...args: Parameters<LogController["incomingRequest"]>): void {
    if (!this.#isHealthCheck(args[0])) super.incomingRequest(...args);
  }

  override requestCompleted(...args: Parameters<LogController["requestCompleted"]>): void {
    const [error, request, reply] = args;
    // What must never be logged stays unlogged, also when it asked one of these routes and failed.
    if (this.isLogDisabled(request)) return;
    if (this.#isHealthCheck(request)) {
      if (error || reply.statusCode >= 400)
        reply.log.warn({ req: request, res: reply, err: error }, "health check failed");
    } else if (!error && reply.statusCode >= 400) {
      // The desktop app's longer log keeps no other line of a request, so this one names its route:
      // the pattern, never the address, which can carry somebody's ticket.
      const { method, routeOptions } = request;
      reply.log.info(
        { method, route: routeOptions.url, res: reply, responseTime: reply.elapsedTime },
        "request completed",
      );
    } else super.requestCompleted(...args);
  }
}
