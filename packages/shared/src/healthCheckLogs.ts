import { LogController, type FastifyRequest } from "fastify";

type Options = ConstructorParameters<typeof LogController>[0];

/**
 * Request logging for a service whose health is asked for every few seconds: a check that was
 * answered well leaves no line, one that was not leaves one with its route and status.
 */
export class HealthCheckLogController extends LogController {
  readonly #routes: ReadonlySet<string>;

  constructor(routes: readonly string[], options?: Options) {
    super(options);
    this.#routes = new Set(routes);
  }

  #isHealthCheck(request: FastifyRequest): boolean {
    return request.method === "GET" && this.#routes.has(request.routeOptions.url ?? "");
  }

  override incomingRequest(...args: Parameters<LogController["incomingRequest"]>): void {
    if (!this.#isHealthCheck(args[0])) super.incomingRequest(...args);
  }

  override requestCompleted(...args: Parameters<LogController["requestCompleted"]>): void {
    const [error, request, reply] = args;
    if (!this.#isHealthCheck(request)) super.requestCompleted(...args);
    else if (error || reply.statusCode >= 400)
      reply.log.warn({ req: request, res: reply, err: error }, "health check failed");
  }
}
