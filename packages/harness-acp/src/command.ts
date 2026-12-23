import { engineCommands } from "@opensteer/harness";
import { isRecord } from "@opensteer/shared/isRecord";
import type { AcpToolCall } from "./types.js";

function commandResult(call: AcpToolCall) {
  const output = call.rawOutput;
  if (!isRecord(output)) return output;
  return isRecord(output.Result) ? output.Result : isRecord(output.result) ? output.result : output;
}

export function commandText(call: AcpToolCall) {
  const raw = commandResult(call);
  if (typeof raw === "string") return raw;
  if (isRecord(raw)) {
    for (const key of ["aggregatedOutput", "combinedOutput", "combined_output", "output", "text"]) {
      if (typeof raw[key] === "string") return raw[key];
    }
    if (typeof raw.stdout === "string" || typeof raw.stderr === "string")
      return [raw.stdout, raw.stderr].filter((v) => typeof v === "string").join("");
  }
  return (
    call.content
      ?.filter(isRecord)
      .flatMap((part) => {
        const content = isRecord(part.content) ? part.content : part;
        return typeof content.text === "string" ? [content.text] : [];
      })
      .join("") ?? ""
  );
}

export function commandExit(call: AcpToolCall) {
  for (const raw of [commandResult(call), call.meta?.command_result]) {
    if (!isRecord(raw)) continue;
    for (const code of [raw.exitCode, raw.exit_code, raw.code])
      if (typeof code === "number" && Number.isSafeInteger(code)) return code;
  }
  return undefined;
}

export function commandLabel(call: AcpToolCall) {
  const input = call.rawInput;
  if (isRecord(input)) {
    for (const key of ["command", "CommandLine", "commandLine", "command_line"])
      if (typeof input[key] === "string" && input[key]) return input[key];
  }
  return call.title || call.name || "Command";
}

export function isCommand(call: AcpToolCall) {
  return (
    call.kind === "execute" ||
    call.name === "bash" ||
    (isRecord(call.rawInput) && typeof call.rawInput.command === "string")
  );
}

interface Terminal {
  decoder: TextDecoder;
  text: string;
  exitCode?: number;
  command?: string;
  callId?: string;
  backgroundId?: string;
}

/** Terminals can start writing before the tool call names them. */
export class AcpCommandTerminals {
  readonly #items = new Map<string, Terminal>();
  readonly #ended = new Set<string>();

  listed(callId: string) {
    for (const terminal of this.#items.values()) {
      if (terminal.callId === callId && terminal.backgroundId) return true;
    }
    return false;
  }

  #get(id: string) {
    let item = this.#items.get(id);
    if (!item) {
      item = { decoder: new TextDecoder(), text: "" };
      this.#items.set(id, item);
    }
    return item;
  }

  bind(call: AcpToolCall) {
    for (const part of call.content ?? []) {
      if (!isRecord(part) || part.type !== "terminal" || typeof part.terminalId !== "string")
        continue;
      this.#get(part.terminalId).callId = call.id;
    }
    for (const [id, item] of this.#items) {
      if (item.callId !== call.id) continue;
      if (["completed", "failed", "cancelled"].includes(call.status ?? "") && !item.backgroundId)
        this.#items.delete(id);
      return {
        ...call,
        kind: "execute",
        ...(call.rawOutput === undefined
          ? { rawOutput: { output: item.text, exitCode: item.exitCode } }
          : {}),
      };
    }
    return call;
  }

  update(
    update: Record<string, unknown>,
    publish: (call: AcpToolCall, ended: boolean) => void,
    background: (call: AcpToolCall) => void,
  ) {
    if (update.sessionUpdate === "state_update" && Array.isArray(update.background)) {
      for (const entry of update.background) {
        if (!isRecord(entry) || entry.type !== "terminal" || typeof entry.terminalId !== "string")
          continue;
        if (this.#ended.has(entry.terminalId)) continue;
        const item = this.#get(entry.terminalId);
        if (item.backgroundId) continue;
        item.backgroundId = item.callId ?? "terminal:" + entry.terminalId;
        background({
          kind: "execute",
          id: item.backgroundId,
          title: item.command ?? "Terminal",
          rawOutput: item.text,
        });
      }
      return;
    }
    const id = update.terminalId;
    if (
      typeof id !== "string" ||
      (update.sessionUpdate !== "terminal_output_chunk" &&
        update.sessionUpdate !== "terminal_update")
    )
      return;
    if (this.#ended.has(id)) return;
    const item = this.#get(id);
    if (typeof update.command === "string") item.command = update.command;
    const snapshot = isRecord(update.output) ? update.output.data : undefined;
    const data = update.sessionUpdate === "terminal_output_chunk" ? update.data : snapshot;
    if (typeof data === "string" || Buffer.isBuffer(data)) {
      if (snapshot !== undefined) {
        item.text = "";
        item.decoder = new TextDecoder();
      }
      item.text = (
        item.text +
        item.decoder.decode(typeof data === "string" ? Buffer.from(data, "base64") : data, {
          stream: true,
        })
      ).slice(-320 * 1024);
    }
    const ended = isRecord(update.exitStatus);
    if (isRecord(update.exitStatus)) {
      this.#ended.add(id);
      item.text += item.decoder.decode();
      if (typeof update.exitStatus.exitCode === "number")
        item.exitCode = update.exitStatus.exitCode;
    }
    const rawOutput = { output: item.text, exitCode: item.exitCode };
    if (item.callId) publish({ id: item.callId, kind: "execute", rawOutput }, ended);
    if (item.backgroundId)
      background({
        id: item.backgroundId,
        kind: "execute",
        title: item.command ?? "Terminal",
        rawOutput,
        ...(ended ? { status: item.exitCode === undefined ? "failed" : "completed" } : {}),
      });
    if (ended && item.backgroundId) this.#items.delete(id);
  }
}

export class AcpCommandCatalog {
  readonly #advertised = new Map<string, ReturnType<typeof engineCommands>>();
  get(sessionId: string) {
    return this.#advertised.get(sessionId) ?? [];
  }
  readonly update = (sessionId: string, update: unknown) => {
    if (
      !isRecord(update) ||
      update.sessionUpdate !== "available_commands_update" ||
      !Array.isArray(update.availableCommands)
    )
      return;
    this.#advertised.set(
      sessionId,
      engineCommands(
        update.availableCommands.filter(isRecord).map((item) => ({
          name: item.name,
          description: item.description,
          argumentHint: isRecord(item.input) ? item.input.hint : undefined,
        })),
      ),
    );
  };
}
