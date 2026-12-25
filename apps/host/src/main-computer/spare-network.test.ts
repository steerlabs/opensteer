import { expect, it } from "vitest";
import { interfaceToSpare } from "./spare-network.js";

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
