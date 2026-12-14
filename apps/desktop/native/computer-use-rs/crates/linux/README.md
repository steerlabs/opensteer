# Linux Computer Use

Build the helper from the Rust workspace with a current stable Rust toolchain.
On Ubuntu 24.04 the native build dependencies are available with

```sh
sudo apt-get install build-essential pkg-config libclang-dev libpipewire-0.3-dev libxkbcommon-dev nasm
cargo build --release --locked -p opensteer-computer-use
```

The default `native-media` feature builds bundled OpenH264 and the PipeWire
client. All Linux builds use the system XKB keymap library for EIS. X11 uses
x11rb and EIS uses reis. Neither needs a development package for Xlib or libei.

## Runtime

Launch the helper in the user's active graphical login with the session bus,
systemd-logind and `at-spi2-core` available. A missing or unverified login
session blocks capture and input. Check `--print-capabilities` for probed
support and the driver permissions response for blockers and consent.

* X11 uses XRes 1.2 and local process identity for windows, Composite for
  window pixels and RandR for monitors. Shared input requires XTEST and
  XInput 2.1. Raw motion, button presses and key presses from devices other
  than the virtual core XTEST pair yield the input seat. Damage and
  file-descriptor SHM are optional. A window never falls back to root pixels.
* Wayland needs PipeWire, a session manager such as WirePlumber,
  `xdg-desktop-portal` and the compositor's portal implementation. Viewing
  uses ScreenCast. Requesting input opens a combined RemoteDesktop and
  ScreenCast session on a monitor. The driver waits for a matching absolute
  pointer region, buttons, scroll and a keyboard with a keymap. An unavailable
  RemoteDesktop interface leaves ScreenCast usable. Losing EIS control yields
  the input seat even if the portal continues sharing video. Listing app
  windows on Wayland requires AT-SPI.
* A portal selection is an owner view. Standard ScreenCast metadata does not
  prove which application owns a selected window. App-bound AT-SPI windows
  can be observed as trees. The driver refuses to attach unrelated portal
  pixels to an app-bound request. A focused window must fit within the shared
  monitor for Wayland actions.
* Permission grants and restore tokens live only for the helper lifetime.
  Lock, session change and portal closure invalidate active sharing.

## Verification

Run these commands from the Rust workspace. The X11 test creates and covers
its own windows, changes focus and sends input, so use a fresh Xvfb instance.
Install `xvfb` and `xauth` for this test.

```sh
cargo check --workspace --locked
OPENSTEER_TEST_XVFB=1 xvfb-run -a cargo test --workspace --locked
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo fmt --check
```

On a host without Linux headers or a GNU C++ cross compiler,
`cargo check -p driver-linux --no-default-features --target x86_64-unknown-linux-gnu`
checks X11, AT-SPI, portals, EIS and JPEG. Use a native Linux build or a
complete target toolchain and sysroot to check PipeWire and OpenH264 as well.
