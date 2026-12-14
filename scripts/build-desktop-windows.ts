/** Build all Windows x64 package inputs from this checkout and package Opensteer. */
import { buildDesktopInstaller } from "./build-desktop-installer.js";

await buildDesktopInstaller("win32");
