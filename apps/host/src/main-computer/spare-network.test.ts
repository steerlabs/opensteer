import { expect, it } from "vitest";
import { interfaceToSpare, macCopyPause } from "./spare-network.js";

/** As `ifconfig -v` describes a Mac's Wi-Fi, with what it adds to its flags. */
const wifi = (
  eflags: string,
  xflags = "WOL,INBAND_WAKE_PKT",
) => `en0: flags=8863<UP,RUNNING> mtu 1500
	eflags=442008d0<ACCEPT_RTADV,${eflags}NOACKPRI,FASTLN_ON>
	xflags=4000001<${xflags}>
	options=6460<TSO4,TSO6,CHANNEL_IO>
	type: Wi-Fi
	desc: EXPENSIVE,CONSTRAINED
`;

it("spares a phone's hotspot and Low Data Mode, by the flags of the interface alone", () => {
  expect(interfaceToSpare(wifi(""))).toBe(false);
  expect(interfaceToSpare(wifi("EXPENSIVE,"))).toBe(true);
  expect(interfaceToSpare(wifi("", "WOL,CONSTRAINED"))).toBe(true);
  expect(interfaceToSpare(wifi("", "ULTRA_CONSTRAINED"))).toBe(true);
  expect(interfaceToSpare(wifi("INEXPENSIVE,"))).toBe(false);
  expect(interfaceToSpare("")).toBe(false);
});

it("checks power and the current route before a background copy", async () => {
  const read = (power: string, flags: string) => async (program: string) => {
    if (program.endsWith("pmset")) return `Now drawing from '${power} Power'\n`;
    if (program.endsWith("route")) return "  interface: en0\n";
    return wifi(flags);
  };
  expect(await macCopyPause(read("Battery", ""))).toBe("battery");
  expect(await macCopyPause(read("AC", "EXPENSIVE,"))).toBe("network");
  expect(await macCopyPause(read("AC", ""))).toBeNull();
  expect(await macCopyPause(async () => "")).toBe("network");
});
