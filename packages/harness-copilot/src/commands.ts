/** Copilot's own commands that stand for a prompt. Its others act on its terminal interface. */
export const copilotPromptCommands = [
  { description: "Review your changes with Copilot's code review agent", name: "review" },
  { description: "Check your changes for security vulnerabilities", name: "security-review" },
  { description: "Investigate a topic across GitHub and the web", name: "research" },
  { description: "Get a second opinion on the current work", name: "rubber-duck" },
  { description: "Write Copilot instructions for this repository", name: "init" },
] as const;
