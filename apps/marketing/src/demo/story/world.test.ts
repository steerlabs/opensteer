import { describe, expect, it } from "vitest";
import { issuePages } from "../scenes/launch-pages.js";
import { world } from "./world.js";
import { SPRITE } from "./sprite.js";

describe("landing page product scenes", () => {
  const markup = world();
  it("opens ChatGPT from Connected agents and keeps it out of Tasks", () => {
    expect(markup).toContain('title="Connected agents"');
    expect(markup).toContain('class="agent-list__row"');
    expect(markup).not.toContain('data-task="gpt"');
    const activity = markup.split('data-dk="gpt"')[1]?.split('class="ext-bar__resume"')[0];
    expect(activity).toContain("os-ui-shield");
    expect(activity).toContain("Watch");
    expect(activity).toContain("Stop");
    expect(activity).not.toContain('class="cmp');
  });
  it("shows the same Keynote file on both devices and signs in on a separate portal tab", () => {
    expect(markup).toContain("Keynote — Q3 Board Update");
    expect(markup).toContain("Claude · Keynote on Mac mini");
    expect(markup).toContain("board.northstar.internal");
    expect(markup.match(/class="msv__field"/g)).toHaveLength(1);
  });
  it("gives four concurrent jobs their own pointers and asks only for the cover choice", () => {
    const issue = issuePages();
    const cursors = [...issue.matchAll(/class="acur acur--(\w+)"/g)];
    expect(cursors).toHaveLength(4);
    expect(new Set(cursors.map(([, tone]) => tone)).size).toBe(4);
    expect(issue.match(/data-req="[^"]+"/g)).toEqual(['data-req="cover"']);
    expect(issue).toContain("Local model");
  });
  it("resolves every hero and publishing symbol and excludes inbox and calendar artwork", () => {
    const scenes = markup + issuePages();
    for (const [, id] of scenes.matchAll(/<use href="#([^"]+)"/g)) {
      expect(SPRITE).toContain(`id="${id}"`);
    }
    expect(scenes).not.toMatch(/gmail|calendar|inbox|data-app="mail"/i);
  });
});
