import type {
  createMockHostPort as mockFactory,
  createMockMobileRuntime as mockRuntimeFactory,
} from "./mock-host-port.js";

export const createMockHostPort: typeof mockFactory = () => {
  throw new Error("Mock Host is not included in this build.");
};

export const createMockMobileRuntime: typeof mockRuntimeFactory = () => {
  throw new Error("Mock Host is not included in this build.");
};
