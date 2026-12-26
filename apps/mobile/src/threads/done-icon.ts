/** The symbol a menu draws beside Mark Done, what ends a chat (`ends`), or Reopen. */
export const doneIcon = (choice: { readonly done: boolean; readonly ends: boolean }) =>
  choice.ends ? "power" : choice.done ? "checkmark" : "arrow.uturn.backward";
