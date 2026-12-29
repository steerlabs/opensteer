import { randomUUID } from "node:crypto";
import { z } from "zod";
import { BrowserFaviconSchema } from "@opensteer/protocol/browser";
import { createBoundedResponseReader } from "@opensteer/shared/boundedJson";
import type { CdpSession } from "./backend.js";
import { installFaviconObserver } from "./favicon-dom.js";

const sourceLimit = 1_024 * 1_024;
const worldName = "opensteer-favicon";
const planSchema = z.object({ key: z.string().max(64), count: z.number().int().min(0).max(9) });
const resultSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("icon"), icon: BrowserFaviconSchema }),
  z.object({ kind: z.literal("opaque") }),
  z.object({ kind: z.literal("miss") }),
]);
const isolatedWorldSchema = z.object({ executionContextId: z.number().int() });
const responseBodySchema = z.object({
  body: z.string().max(Math.ceil(sourceLimit / 3) * 4),
  base64Encoded: z.boolean(),
});
const bindingEventSchema = z.object({
  name: z.string(),
  executionContextId: z.number(),
  payload: z.string(),
});
const requestWillBeSentSchema = z.object({
  requestId: z.string(),
  frameId: z.string().optional(),
  initiator: z.object({
    stack: z.object({ callFrames: z.array(z.object({ url: z.string() })) }).optional(),
  }),
});
const responseReceivedSchema = z.object({
  requestId: z.string(),
  response: z.object({ status: z.number(), mimeType: z.string() }),
});
const dataReceivedSchema = z.object({
  requestId: z.string(),
  dataLength: z.number().nonnegative(),
});
const loadingTerminalSchema = z.object({ requestId: z.string() });
interface IconDocument {
  id: string;
  url: string;
  contextId: number | null;
  marker: string;
}
interface IconRequest {
  document: IconDocument;
  id: string | null;
  bytes: number;
  status: number;
  mime: string;
  terminal: ReturnType<typeof Promise.withResolvers<boolean>>;
}

/** One owner for a page's icon work, including work suspended by a renderer dialog. */
export class PageFavicon {
  readonly #cdp: CdpSession;
  readonly #frameId: string;
  readonly #publish: (icon: string | null) => void;
  readonly #binding = `opensteerFavicon_${randomUUID().replaceAll("-", "")}`;
  #document: IconDocument | null = null;
  #initialized: Promise<void> | null = null;
  #running: Promise<void> | null = null;
  #rpc: Promise<unknown> | null = null;
  #request: IconRequest | null = null;
  #dirty = false;
  #force = false;
  #closed = false;
  #dialog = false;
  #revision = 0;
  #lastKey: string | null = null;
  #attemptKey: string | null = null;
  #attempts = 0;
  #retryAfter = 0;
  #nextRead = 0;
  #wake: ReturnType<typeof setTimeout> | null = null;
  #deadline: ReturnType<typeof setTimeout> | null = null;
  #expired = false;

  constructor(cdp: CdpSession, frameId: string, publish: (icon: string | null) => void) {
    this.#cdp = cdp;
    this.#frameId = frameId;
    this.#publish = publish;
    cdp.on("Runtime.bindingCalled", this.#onBinding);
    cdp.on("Network.requestWillBeSent", this.#onRequest);
    cdp.on("Network.responseReceived", this.#onResponse);
    cdp.on("Network.dataReceived", this.#onData);
    cdp.on("Network.loadingFinished", this.#onFinished);
    cdp.on("Network.loadingFailed", this.#onFailed);
  }

  refresh(id: string, url: string): void {
    if (this.#closed) return;
    if (this.#document?.id !== id) {
      this.#revision++;
      this.#request?.terminal.resolve(false);
      this.#document = { id, url, contextId: null, marker: `opensteer-favicon-${randomUUID()}.js` };
      this.#lastKey = this.#attemptKey = null;
      this.#retryAfter = 0;
      this.#nextRead = 0;
      this.#clearWake();
    } else {
      this.#document.url = url;
      if (this.#retryAfter && Date.now() >= this.#retryAfter) {
        this.#attemptKey = null;
        this.#force = true;
        this.#retryAfter = 0;
      }
    }
    this.#dirty = true;
    this.#pump();
  }

  dialog(open: boolean): void {
    this.#dialog = open;
    if (!open) {
      if (this.#retryAfter) this.#attemptKey = null;
      this.#dirty = this.#force = true;
      this.#pump();
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#revision++;
    this.#clearWake();
    if (this.#deadline) clearTimeout(this.#deadline);
    this.#request?.terminal.resolve(false);
    this.#cdp.off("Runtime.bindingCalled", this.#onBinding);
    this.#cdp.off("Network.requestWillBeSent", this.#onRequest);
    this.#cdp.off("Network.responseReceived", this.#onResponse);
    this.#cdp.off("Network.dataReceived", this.#onData);
    this.#cdp.off("Network.loadingFinished", this.#onFinished);
    this.#cdp.off("Network.loadingFailed", this.#onFailed);
    const document = this.#document;
    // Dispatch terminal cleanup before detaching, including when a read awaits
    // a response. A modal renderer may not acknowledge it until it resumes.
    const stop =
      document?.contextId === null || !document
        ? Promise.resolve()
        : this.#cdp.send("Runtime.evaluate", {
            contextId: document.contextId,
            expression: "globalThis.iconOwner?.stop()",
            silent: true,
          });
    const remove = this.#cdp.send("Runtime.removeBinding", { name: this.#binding });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled([stop, remove]),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 250);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  #clearWake(): void {
    if (this.#wake) clearTimeout(this.#wake);
    this.#wake = null;
  }

  #pump(): void {
    if (this.#running || this.#closed || this.#dialog || !this.#dirty) return;
    const delay = this.#nextRead - Date.now();
    if (delay > 0) {
      this.#wake ??= setTimeout(() => {
        this.#wake = null;
        this.#pump();
      }, delay);
      return;
    }
    this.#running = this.#drain()
      .catch(() => undefined)
      .finally(() => {
        this.#running = null;
        this.#pump();
      });
  }

  async #drain(): Promise<void> {
    while (this.#dirty && !this.#closed && !this.#dialog) {
      if (Date.now() < this.#nextRead) return;
      this.#nextRead = Date.now() + 1_000;
      this.#dirty = false;
      let force = this.#force;
      this.#force = false;
      // A try set for later is this one now: none may come back to what this one finds.
      this.#clearWake();
      const document = this.#document;
      if (!document || !/^https?:/i.test(document.url)) continue;
      this.#expired = false;
      let network = false;
      this.#deadline = setTimeout(() => {
        this.#expired = true;
        if (this.#document === document && !this.#closed && this.#lastKey === null)
          this.#publish(null);
        // A paused renderer cannot acknowledge abort. Do not open another job
        // slot until the existing RPC or request actually settles.
        if (!this.#rpc && !this.#dialog) void this.#abort(document).catch(() => undefined);
      }, 8_000);
      try {
        await this.#prepare(document);
        if (this.#document !== document || this.#closed || this.#expired) continue;
        force ||= this.#force;
        this.#dirty = this.#force = false;
        const revision = this.#revision;
        const plan = planSchema.parse(
          await this.#evaluate(document, "globalThis.iconOwner.plan()"),
        );
        if (revision !== this.#revision || plan.count === 0) continue;
        const key = `${document.id}:${plan.key}`;
        if (key === this.#lastKey && !force) continue;
        // Lease only during acquisition; Electron keeps other subscribers'
        // settings and releases the domain only after its last owner leaves.
        await this.#cdp.send("Network.enable");
        network = true;
        this.#attempts = this.#attemptKey === key ? this.#attempts + 1 : 1;
        this.#attemptKey = key;
        let icon: string | null = null;
        let selected = -1;
        for (let index = 0; index < plan.count; index++) {
          if (
            this.#closed ||
            this.#expired ||
            this.#document !== document ||
            revision !== this.#revision
          )
            break;
          this.#request = {
            document,
            id: null,
            bytes: 0,
            status: 0,
            mime: "",
            terminal: Promise.withResolvers<boolean>(),
          };
          try {
            const result = resultSchema.parse(
              await this.#evaluate(document, `globalThis.iconOwner.read(${index})`),
            );
            if (result.kind === "icon") icon = result.icon;
            else if (result.kind === "opaque") icon = await this.#opaqueIcon(this.#request);
          } catch {
            icon = null;
          } finally {
            await this.#abort(document).catch(() => undefined);
            this.#request = null;
          }
          if (icon !== null) {
            selected = index;
            break;
          }
        }
        if (!this.#closed && this.#document === document && revision === this.#revision) {
          if (!this.#expired) {
            this.#lastKey = key;
            this.#retryAfter = icon === null || selected > 0 ? Date.now() + 5_000 : 0;
            this.#publish(icon);
          }
          // A fallback is useful display content, not proof that a preferred
          // authenticated/temporarily unavailable candidate cannot recover, and
          // a page that answered too late says nothing about its icon.
          if ((this.#expired || icon === null || selected > 0) && this.#attempts < 2) {
            this.#force = true;
            this.#clearWake();
            this.#wake = setTimeout(() => {
              this.#wake = null;
              this.#dirty = true;
              this.#pump();
            }, 750);
          }
        }
      } finally {
        if (network) await this.#cdp.send("Network.disable").catch(() => undefined);
        if (this.#deadline) clearTimeout(this.#deadline);
        this.#deadline = null;
      }
    }
  }

  async #prepare(document: IconDocument): Promise<void> {
    this.#initialized ??= (async () => {
      await this.#cdp.send("Runtime.enable");
      if (this.#closed) return;
      await this.#cdp.send("Runtime.addBinding", {
        name: this.#binding,
        executionContextName: worldName,
      });
    })().catch((error: unknown) => {
      this.#initialized = null;
      throw error;
    });
    await this.#initialized;
    if (document.contextId !== null || this.#document !== document || this.#closed) return;
    const world = isolatedWorldSchema.parse(
      await this.#cdp.send("Page.createIsolatedWorld", {
        frameId: this.#frameId,
        worldName,
        grantUniveralAccess: false,
        // Synchronous SVG image decoding checks the current world's inline CSS policy.
        contentSecurityPolicy:
          "default-src 'none'; connect-src http: https: data: blob:; img-src data: blob:; style-src 'unsafe-inline'",
      }),
    );
    if (this.#closed || this.#document !== document) return;
    document.contextId = world.executionContextId;
    try {
      await this.#evaluate(
        document,
        `(${pageScript})(${JSON.stringify(this.#binding)}, ${sourceLimit})\n//# sourceURL=${document.marker}`,
      );
    } catch (error) {
      document.contextId = null;
      throw error;
    }
  }

  async #evaluate(document: IconDocument, expression: string): Promise<unknown> {
    while (this.#rpc) await this.#rpc.catch(() => undefined);
    const rpc = this.#cdp.send<{ result?: { value?: unknown }; exceptionDetails?: unknown }>(
      "Runtime.evaluate",
      {
        contextId: document.contextId,
        expression,
        awaitPromise: true,
        returnByValue: true,
        silent: true,
      },
    );
    this.#rpc = rpc;
    try {
      const response = await rpc;
      if (response.exceptionDetails) throw new Error("The icon's document is no longer available.");
      return response.result?.value;
    } finally {
      if (this.#rpc === rpc) this.#rpc = null;
    }
  }

  async #abort(document: IconDocument): Promise<void> {
    if (document.contextId !== null)
      await this.#evaluate(document, "globalThis.iconOwner?.abort()");
  }

  async #opaqueIcon(request: IconRequest): Promise<string | null> {
    if (
      !request.id ||
      !(await request.terminal.promise) ||
      this.#expired ||
      request.bytes > sourceLimit ||
      request.status !== 200
    )
      return null;
    const body = responseBodySchema.parse(
      await this.#cdp.send("Network.getResponseBody", { requestId: request.id }),
    );
    const bytes = Buffer.from(body.body, body.base64Encoded ? "base64" : "utf8");
    if (bytes.length === 0 || bytes.length > sourceLimit) return null;
    const svg =
      request.mime === "image/svg+xml" ||
      /^\s*(?:<\?xml[^>]*>\s*|<!--[\s\S]*?-->\s*)*<svg[\s>]/i.test(bytes.toString("utf8"));
    const source = `data:${svg ? "image/svg+xml" : "image/png"};base64,${bytes.toString("base64")}`;
    const result = BrowserFaviconSchema.safeParse(
      await this.#evaluate(
        request.document,
        `globalThis.iconOwner.normalize(${JSON.stringify(source)})`,
      ),
    );
    return result.success ? result.data : null;
  }

  readonly #onBinding = (value: unknown): void => {
    if (
      this.#closed ||
      typeof value !== "object" ||
      value === null ||
      (value as { name?: unknown }).name !== this.#binding
    )
      return;
    const event = bindingEventSchema.safeParse(value);
    if (!event.success || event.data.executionContextId !== this.#document?.contextId) return;
    if (event.data.payload === "changed") {
      this.#revision++;
      this.#lastKey = this.#attemptKey = null;
      this.#clearWake();
      this.#force = true;
    }
    this.#dirty = true;
    this.#pump();
  };
  readonly #onRequest = (value: unknown): void => {
    const request = this.#request;
    if (
      !request ||
      request.document !== this.#document ||
      typeof value !== "object" ||
      value === null ||
      (value as { frameId?: unknown }).frameId !== this.#frameId
    )
      return;
    const event = requestWillBeSentSchema.safeParse(value);
    if (!event.success) return;
    if (event.data.requestId === request.id) return; // Redirects retain ownership.
    if (
      event.data.initiator.stack?.callFrames.some((frame) => frame.url === request.document.marker)
    ) {
      if (request.id !== null) {
        request.terminal.resolve(false);
        return;
      }
      request.id = event.data.requestId;
    }
  };
  readonly #onResponse = (value: unknown): void => {
    const request = this.#request;
    if (
      !request?.id ||
      typeof value !== "object" ||
      value === null ||
      (value as { requestId?: unknown }).requestId !== request.id
    )
      return;
    const event = responseReceivedSchema.safeParse(value);
    if (event.success) {
      request.status = event.data.response.status;
      request.mime = event.data.response.mimeType;
    }
  };
  readonly #onData = (value: unknown): void => {
    const request = this.#request;
    if (
      !request?.id ||
      typeof value !== "object" ||
      value === null ||
      (value as { requestId?: unknown }).requestId !== request.id
    )
      return;
    const event = dataReceivedSchema.safeParse(value);
    if (!event.success) return;
    request.bytes += event.data.dataLength;
    if (request.bytes > sourceLimit && !this.#rpc && !this.#dialog)
      void this.#abort(request.document).catch(() => undefined);
  };
  readonly #onFinished = (value: unknown): void => {
    this.#finish(value, true);
  };
  readonly #onFailed = (value: unknown): void => {
    this.#finish(value, false);
  };
  #finish(value: unknown, success: boolean): void {
    const request = this.#request;
    if (
      !request?.id ||
      typeof value !== "object" ||
      value === null ||
      (value as { requestId?: unknown }).requestId !== request.id
    )
      return;
    const event = loadingTerminalSchema.safeParse(value);
    if (event.success) request.terminal.resolve(success);
  }
}

// Serialized into a private world from the single compiled implementation in favicon-dom.ts.
const pageScript = `(binding, limit) => {
  const __name = (target, value) => Object.defineProperty(target, "name", { value, configurable: true });
  globalThis.iconOwner?.stop();
  globalThis.iconOwner = (${installFaviconObserver.toString()})(
    (event) => globalThis[binding](event),
    limit,
    ${createBoundedResponseReader.toString()},
    false,
  );
}`;
