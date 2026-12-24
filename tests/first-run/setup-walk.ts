/**
 * How the first-run journey passes the setup steps before the phone: each step by its own title
 * (the one heading a setup screen shows, `setup-frame.tsx`) and the move that step offers a person
 * who leaves it as it is, never by a button another step also shows. `setup-walk.test.ts` holds
 * these to the steps' own source and order.
 */
export const setupMoves: Readonly<Record<string, string>> = {
  // `home-setup-step.tsx`, then the macOS step a Mac that hasn't allowed Computer Use adds to it.
  "What can agents use on this computer?": "Continue",
  "Allow Computer Use": "Skip for now",
  // `setup-ai-step.tsx`: the setup footer's Skip, named "Skip for now" there.
  "Which AI should your agents use?": "Skip for now",
};

/** Where the walk ends: the New task page's "Add your phone" card. */
export const phoneStepTitle = "Add your phone";
