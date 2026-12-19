// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HarnessSourceDescriptor } from "@opensteer/protocol";
import { AddAccountDialog } from "./add-account-dialog.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
});

const server: HarnessSourceDescriptor = {
  detail: "A proxy or local runtime that speaks OpenAI's Chat Completions API.",
  fields: [
    { id: "baseUrl", kind: "url", label: "Base URL", placeholder: "http://localhost:11434/v1" },
    {
      defaultValue: "generic",
      id: "runtime",
      kind: "select",
      label: "Server software",
      options: [
        { label: "Other", value: "generic" },
        { label: "Ollama", value: "ollama" },
        { label: "LM Studio", value: "lmstudio" },
      ],
    },
    { id: "note", kind: "text", label: "Label", required: false },
  ],
  kind: "compatible-endpoint",
  label: "OpenAI-compatible endpoint",
  modelSettings: true,
  quota: "none",
  sourceId: "openai-compatible",
  stateKinds: ["isolated"],
};
const lab: HarnessSourceDescriptor = {
  fields: [],
  kind: "first-party",
  label: "OpenAI",
  quota: "none",
  sourceId: "openai",
  stateKinds: ["isolated"],
};
const region: HarnessSourceDescriptor = {
  fields: [{ defaultValue: "us-east-1", id: "region", kind: "text", label: "Region" }],
  kind: "cloud-identity",
  label: "Bedrock",
  quota: "none",
  sourceId: "bedrock",
  stateKinds: ["isolated"],
};

async function mount(sources: readonly HarnessSourceDescriptor[]) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  const onSubmit = vi.fn();
  await act(async () =>
    root.render(
      <AddAccountDialog
        engineName="OpenCode"
        onClose={vi.fn()}
        onSubmit={onSubmit}
        sources={sources}
        whereLabel="Studio Mac"
      />,
    ),
  );
  const submit = () => [...document.querySelectorAll<HTMLButtonElement>("button[type=submit]")][0]!;
  return { onSubmit, submit };
}

async function type(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

/** Typing and leaving the field, which is when an address is judged and tidied. */
async function enter(input: HTMLInputElement, value: string) {
  await type(input, value);
  await act(async () => {
    input.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
  });
}

const address = () => document.querySelector<HTMLInputElement>("#add-account-baseUrl")!;
const runtime = () => document.querySelector<HTMLSelectElement>("select#add-account-runtime")!;

const option = (sourceId: string) =>
  document.querySelector<HTMLButtonElement>(`button[value="${sourceId}"]`)!;
const choose = (sourceId: string) => act(async () => option(sourceId).click());
const press = (label: string) =>
  act(async () =>
    [...document.querySelectorAll("button")]
      .find((candidate) => candidate.textContent === label)!
      .click(),
  );

describe("adding an endpoint account", () => {
  it("renders the endpoint's fields as the driver declared them, reached from the work location", async () => {
    const { onSubmit, submit } = await mount([server]);
    // No article: "Add a OpenCode account" reads wrong for any vowel-led name.
    expect(document.getElementById("add-account-title")?.textContent).toBe("Add OpenCode account");
    // No address is guessed: an endpoint is where the person says it is.
    expect(address().value).toBe("");
    expect(runtime().value).toBe("generic");
    expect(submit().textContent).toBe("Connect");
    expect(submit().disabled).toBe(true);
    // The address is reached from the work location, never from this device.
    expect(document.body.textContent).toContain("Studio Mac");
    expect(document.body.textContent).toContain("localhost");
    // A key is asked for only if the server refuses without one.
    expect(document.body.textContent).not.toMatch(/API key/i);
    expect(document.body.textContent).toContain("(optional)");

    await enter(address(), "http://studio.local:9000/v1");
    await act(async () => submit().click());
    // The blank optional field is left out rather than sent empty.
    expect(onSubmit).toHaveBeenCalledWith(
      {
        fields: { baseUrl: "http://studio.local:9000/v1", runtime: "generic" },
        source: server,
      },
      null,
    );
  });

  it("takes an address the way servers print it", async () => {
    const { onSubmit, submit } = await mount([server]);
    await act(async () => {
      runtime().value = "lmstudio";
      runtime().dispatchEvent(new Event("change", { bubbles: true }));
    });
    await enter(address(), "localhost:1234");
    expect(address().value).toBe("http://localhost:1234/v1");
    expect(address().getAttribute("aria-invalid")).not.toBe("true");
    await act(async () => submit().click());
    expect(onSubmit).toHaveBeenLastCalledWith(
      {
        fields: { baseUrl: "http://localhost:1234/v1", runtime: "lmstudio" },
        source: server,
      },
      null,
    );
    // An address that already names its path is the person's to decide.
    await enter(address(), "https://gateway.example.com/api/v1/");
    expect(address().value).toBe("https://gateway.example.com/api/v1");
  });

  it("says what is wrong with an address the server path can't be joined to, before connecting", async () => {
    const { submit } = await mount([server]);
    const hint = () => address().closest("label")?.querySelector(".field__hint")?.textContent ?? "";
    // Even an empty query or fragment, or credentials in the address, cannot
    // survive the API path being appended.
    for (const value of [
      "ftp://nas/v1",
      "http://me:secret@localhost:11434/v1",
      "http://localhost:11434/v1?",
      "http://localhost:11434/v1#",
      "http://localhost:11434/v1?token=x",
    ]) {
      await enter(address(), value);
      expect(submit().disabled).toBe(true);
      expect(address().getAttribute("aria-invalid")).toBe("true");
      expect(hint()).toMatch(/without/i);
    }
    await enter(address(), "http://localhost:11434/v1");
    expect(submit().disabled).toBe(false);
    expect(address().getAttribute("aria-invalid")).not.toBe("true");
    expect(hint()).not.toMatch(/without/i);
  });

  it("starts each source from its own defaults, and goes back to the one left", async () => {
    const { onSubmit, submit } = await mount([lab, server, region]);
    expect(submit()).toBeUndefined();
    await choose("openai-compatible");
    expect(document.activeElement).toBe(address());
    await type(address(), "http://a:1/v1");
    await press("Back");
    // A keyboard keeps its place in the list.
    expect(document.activeElement).toBe(option("openai-compatible"));
    await choose("bedrock");
    expect(document.querySelector<HTMLInputElement>("#add-account-region")?.value).toBe(
      "us-east-1",
    );
    await press("Back");
    await choose("openai-compatible");
    expect(address().value).toBe("");
    await press("Back");
    await choose("bedrock");
    await act(async () => submit().click());
    expect(onSubmit).toHaveBeenCalledWith(
      { fields: { region: "us-east-1" }, source: region },
      null,
    );
  });

  it("goes straight to the sign-in for a source with nothing to type", async () => {
    const { onSubmit } = await mount([lab, server]);
    await choose("openai");
    expect(onSubmit).toHaveBeenCalledWith({ fields: {}, source: lab }, null);
  });

  it("gives the new account the color picked for it", async () => {
    const { onSubmit, submit } = await mount([region]);
    const swatch = (name: string) =>
      document.querySelector<HTMLButtonElement>(`.accent-swatch[aria-label="${name}"]`)!;
    await act(async () => swatch("Teal").click());
    await act(async () => swatch("Rose").click());
    expect(swatch("Teal").getAttribute("aria-pressed")).toBe("false");
    expect(swatch("Rose").getAttribute("aria-pressed")).toBe("true");
    await act(async () => submit().click());
    expect(onSubmit).toHaveBeenCalledWith(
      { fields: { region: "us-east-1" }, source: region },
      "rose",
    );
  });
});

describe("choosing who the account talks to", () => {
  const cloud = (
    sourceId: string,
    label: string,
    fields: HarnessSourceDescriptor["fields"],
  ): HarnessSourceDescriptor => ({
    fields,
    kind: "cloud-identity",
    label,
    quota: "none",
    sourceId,
    stateKinds: ["isolated"],
  });
  const bedrock = cloud("bedrock", "Amazon Bedrock", [
    { id: "awsRegion", kind: "text", label: "AWS region" },
    { id: "awsProfile", kind: "text", label: "AWS profile", required: false },
    { id: "baseUrl", kind: "url", label: "Endpoint", required: false },
  ]);
  const vertex = cloud("vertex", "Google Vertex AI", [
    { id: "gcpProject", kind: "text", label: "Google Cloud project" },
    { id: "gcpRegion", kind: "text", label: "Region" },
  ]);
  const foundry = cloud("foundry", "Microsoft Foundry", [
    { id: "foundryResource", kind: "text", label: "Resource name" },
  ]);

  it("groups direct, enterprise cloud and custom endpoints", async () => {
    await mount([foundry, server, lab, bedrock, vertex]);
    expect(
      [...document.querySelectorAll(".add-account section")].map((group) => [
        group.querySelector("h3")?.textContent,
        [...group.querySelectorAll(".settings-choice__title")].map((node) => node.textContent),
      ]),
    ).toEqual([
      ["Direct", ["OpenAI"]],
      ["Enterprise Cloud", ["Microsoft Foundry", "Amazon Bedrock", "Google Vertex AI"]],
      ["Custom Endpoints", ["OpenAI-compatible endpoint"]],
    ]);
  });

  it("asks an enterprise cloud for what it needs, under the cloud's own names", async () => {
    const { onSubmit, submit } = await mount([lab, vertex]);
    await choose("vertex");
    expect(document.getElementById("add-account-title")?.textContent).toBe("Google Vertex AI");
    expect(submit().disabled).toBe(true);
    const field = (id: string) => document.querySelector<HTMLInputElement>(`#add-account-${id}`)!;
    expect(field("gcpProject").closest("label")?.textContent).toContain("Google Cloud project");
    await type(field("gcpProject"), "acme-ai");
    expect(submit().disabled).toBe(true);
    await type(field("gcpRegion"), "us-east5");
    await act(async () => submit().click());
    expect(onSubmit).toHaveBeenCalledWith(
      { fields: { gcpProject: "acme-ai", gcpRegion: "us-east5" }, source: vertex },
      null,
    );
  });

  it("leaves a cloud's own endpoint as typed, where no /v1 belongs", async () => {
    const { onSubmit, submit } = await mount([bedrock]);
    await type(document.querySelector<HTMLInputElement>("#add-account-awsRegion")!, "us-east-1");
    await enter(address(), "https://bedrock.example.com");
    expect(address().value).toBe("https://bedrock.example.com");
    await act(async () => submit().click());
    expect(onSubmit).toHaveBeenCalledWith(
      {
        fields: { awsRegion: "us-east-1", baseUrl: "https://bedrock.example.com" },
        source: bedrock,
      },
      null,
    );
  });

  it.each([
    ["foundry", "cloud-identity", "https://acme.services.ai.azure.com/anthropic/"],
    ["anthropic-compatible", "compatible-endpoint", "https://gateway.example.com/"],
  ] as const)("keeps a %s address free of /v1", async (sourceId, kind, typed) => {
    const source: HarnessSourceDescriptor = {
      fields: [{ id: "baseUrl", kind: "url", label: "Base URL" }],
      kind,
      label: sourceId,
      quota: "none",
      sourceId,
      stateKinds: ["isolated"],
    };
    const { onSubmit, submit } = await mount([source]);
    const kept = typed.replace(/\/$/u, "");
    // Sent straight from the keyboard, before leaving the field tidies it.
    await type(address(), typed);
    await act(async () => submit().click());
    expect(onSubmit).toHaveBeenLastCalledWith({ fields: { baseUrl: kept }, source }, null);
    await enter(address(), typed);
    expect(address().value).toBe(kept);
  });

  it("searches a long list by name, and says when nothing matches", async () => {
    const many = Array.from({ length: 9 }, (_, index) => ({
      ...lab,
      label: `Lab ${index}`,
      sourceId: `lab-${index}`,
    }));
    await mount([...many, bedrock]);
    const search = document.querySelector<HTMLInputElement>('[aria-label="Search providers"]')!;
    await type(search, "bedrock");
    expect(
      [...document.querySelectorAll(".settings-choice__title")].map((node) => node.textContent),
    ).toEqual(["Amazon Bedrock"]);
    await type(search, "nowhere");
    expect(document.querySelector(".add-account")?.textContent).toContain(
      "No provider matches “nowhere”.",
    );
  });
});

describe("an agent from the ACP Registry", () => {
  const registry: HarnessSourceDescriptor = {
    sourceId: "acp-registry",
    kind: "gateway",
    label: "ACP Registry",
    stateKinds: ["isolated"],
    quota: "none",
    fields: [
      { id: "agent", label: "Registry agent ID", kind: "text" },
      { id: "keyVariable", label: "API key variable name", kind: "text", required: false },
    ],
  };
  const agent = () => document.querySelector<HTMLInputElement>("#add-account-agent")!;
  const agents = () => [...document.querySelectorAll<HTMLButtonElement>(".add-account__agent")];

  it("is found by name and picked in a press", async () => {
    const { onSubmit, submit } = await mount([registry]);
    expect(submit().textContent).toBe("Install agent");
    await type(agent(), "copilot");
    expect(agents()[0]?.textContent).toBe("GitHub Copilotgithub-copilot-cli");
    // A search is not an answer: nothing called “copilot” is installed.
    expect(submit().disabled).toBe(true);
    await act(async () => agents()[0]!.click());
    expect(agents()[0]!.getAttribute("aria-pressed")).toBe("true");
    await act(async () => submit().click());
    expect(onSubmit).toHaveBeenCalledWith(
      { fields: { agent: "github-copilot-cli" }, source: registry },
      null,
    );
  });

  it("can be one the list does not know yet, by its ID", async () => {
    const { onSubmit, submit } = await mount([registry]);
    await type(agent(), "brand-new-agent");
    await act(async () => submit().click());
    expect(onSubmit).toHaveBeenCalledWith(
      { fields: { agent: "brand-new-agent" }, source: registry },
      null,
    );
  });

  it("only submits a valid registry ID and API key variable name", async () => {
    const { onSubmit, submit } = await mount([registry]);
    const variable = document.querySelector<HTMLInputElement>("#add-account-keyVariable")!;
    expect(submit().disabled).toBe(true);
    await enter(agent(), "../agent");
    expect(submit().disabled).toBe(true);
    expect(agent().getAttribute("aria-invalid")).toBe("true");
    await enter(agent(), " github-copilot-cli ");
    await enter(variable, "a-secret-value");
    expect(submit().disabled).toBe(true);
    expect(variable.getAttribute("aria-invalid")).toBe("true");
    await enter(variable, "");
    await act(async () => submit().click());
    expect(onSubmit).toHaveBeenCalledWith(
      { fields: { agent: "github-copilot-cli" }, source: registry },
      null,
    );
  });
});
