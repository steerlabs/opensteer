import { safeFetchCases } from "./safe-fetch.test-support.ts";

// The same cases where they are real: here a socket that was set up before its name was looked up,
// as Undici does it, says of the other side that its address is "".
safeFetchCases();
