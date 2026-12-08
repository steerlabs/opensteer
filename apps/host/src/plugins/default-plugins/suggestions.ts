import { defaultPlugin } from "../default-plugins.js";

/** Home's task starters and setup state, which agents keep through its tools. */
export const suggestionsDefaultPlugin = defaultPlugin(
  "suggestions",
  "Suggestions",
  "Task suggestions and setup state for your Home, which agents keep through its tools.",
);
