import { describe, expect, it } from "vitest";
import { windowsPowerShellPath, windowsSystem32Path, windowsSystemRoot } from "./windowsSystem.js";

describe("Windows system paths", () => {
  it("reads SystemRoot, then windir, without regard to case", () => {
    expect(windowsSystemRoot({ SystemRoot: "D:\\Windows", windir: "E:\\Windows" })).toBe(
      "D:\\Windows",
    );
    expect(windowsSystemRoot({ SYSTEMROOT: "D:\\Windows" })).toBe("D:\\Windows");
    expect(windowsSystemRoot({ WINDIR: "E:\\Windows" })).toBe("E:\\Windows");
  });

  it("never takes a relative or missing Windows directory", () => {
    expect(windowsSystemRoot({})).toBe("C:\\Windows");
    expect(windowsSystemRoot({ SystemRoot: "Windows", windir: " " })).toBe("C:\\Windows");
    expect(windowsSystemRoot({ SystemRoot: "Windows", windir: "E:\\Windows" })).toBe("E:\\Windows");
  });

  it("names System32 tools and Windows PowerShell by absolute path", () => {
    expect(windowsSystem32Path({ SystemRoot: "C:\\Windows" }, "reg.exe")).toBe(
      "C:\\Windows\\System32\\reg.exe",
    );
    expect(windowsPowerShellPath({ SystemRoot: "D:\\Windows" })).toBe(
      "D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    );
  });
});
