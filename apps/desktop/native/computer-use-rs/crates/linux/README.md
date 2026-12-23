# Linux Computer Use

Agents can control apps only on X11. Wayland is view-only, because its portals don't report when a
person takes over the mouse or keyboard, or which app owns a shared window.

On Ubuntu 24.04, from the Rust workspace:

```sh
sudo apt-get install build-essential pkg-config libclang-dev libpipewire-0.3-dev libxkbcommon-dev nasm xvfb xauth
cargo build --release --locked -p opensteer-computer-use
OPENSTEER_TEST_XVFB=1 xvfb-run -a cargo test --workspace --locked
```

The X11 test sends real input, so run it in a fresh Xvfb and never on your own display.
