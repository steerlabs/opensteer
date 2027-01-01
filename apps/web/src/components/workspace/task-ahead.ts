import type { HostClient } from "@opensteer/client/host";
import { meteredConnection } from "./run-page.js";

/** A pointer that rests this long on a task is likely to press it; one crossing the list is not. */
const restMs = 60;
/** Limit speculative reads even when the pointer moves down the list slowly. */
const intervalMs = 500;

type Client = Pick<HostClient, "prefetchThread">;

class TaskAhead {
  #timer: ReturnType<typeof setTimeout> | undefined;
  #next = 0;

  readonly #client: Client;

  constructor(client: Client) {
    this.#client = client;
  }

  near(threadId: string, pointerType: string): void {
    this.away();
    if (pointerType === "touch") return;
    const delay = Math.max(restMs, this.#next - Date.now());
    this.#timer = setTimeout(() => this.press(threadId, pointerType), delay);
  }

  away(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  press(threadId: string, pointerType: string): void {
    this.away();
    if (pointerType === "touch" || meteredConnection()) return;
    this.#next = Date.now() + intervalMs;
    this.#client.prefetchThread?.(threadId);
  }
}

const readers = new WeakMap<Client, TaskAhead>();

export function taskAhead(client: Client): TaskAhead {
  let ahead = readers.get(client);
  if (!ahead) readers.set(client, (ahead = new TaskAhead(client)));
  return ahead;
}
