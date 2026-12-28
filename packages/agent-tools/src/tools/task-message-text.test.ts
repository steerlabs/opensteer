import { createId } from "@opensteer/core";
import { expect, it } from "vitest";
import { opensteer_task_create, opensteer_task_send } from "./threads.js";

const code = "    if ready:\n        go()";
const message = (parsed: unknown) => (parsed as { message: string }).message;

it.each([
  ["opensteer_task_create", opensteer_task_create, {}],
  ["opensteer_task_send", opensteer_task_send, { delivery: "queue", taskId: createId("thread") }],
])("%s keeps the indentation of the first line", (_name, tool, rest) => {
  const read = (text: string) => message(tool.input.parse({ ...rest, message: text }));
  expect(read(`\n${code}\n\n`)).toBe(code);
  expect(() => read(" \n ")).toThrow();
});
