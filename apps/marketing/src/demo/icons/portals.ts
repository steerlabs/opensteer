// Original marks for the private, screen-only software in the demo. Use the same
// drawing in the address bar, the app window, the phone and the device picker.
const tile = (color: string, drawing: string) =>
  `<svg viewBox="0 0 32 32" fill="none"><rect width="32" height="32" rx="7.5" fill="${color}"/><path d="M1 8A7 7 0 0 1 8 1h16a7 7 0 0 1 7 7v4L1 24Z" fill="#fff" opacity=".1"/>${drawing}</svg>`;

export const PORTALS = {
  ledger: tile(
    "#126859",
    '<path fill="#a0eaca" d="M6 17h5v9H6zm8-6h5v15h-5z"/><path fill="white" d="M22 6h5v20h-5z"/>',
  ),
  boardroom: tile(
    "#4040a4",
    '<rect x="6" y="9" width="18" height="15" rx="2.3" fill="#b4b3ff"/><rect x="9" y="6" width="18" height="15" rx="2.3" fill="white"/><path fill="#5048b8" d="m16 9.5 6 4-6 4z"/>',
  ),
  quotes: tile(
    "#157888",
    '<path d="M6 7h20v18H6Z" fill="white"/><path stroke="#157888" stroke-width="1.6" d="M5 12h22M5 18h22M13 12v14m7-14v14"/>',
  ),
  bulletin: tile(
    "#4d4283",
    '<path fill="white" d="M6 7h20v15H14l-6 5v-5H6Z"/><path d="M10 12h12m-12 5h8" stroke="#50428c" stroke-width="2.3"/>',
  ),
  archive: tile(
    "#245278",
    '<path fill="#93d9ff" d="M5 8h9l3 3h10v13H5z"/><path fill="white" d="m4 26 8-11 5 6 5-9 7 14z"/>',
  ),
  dispatch: tile(
    "#155f70",
    '<path d="M4 17h6l4-9 5 16 4-7h5" stroke="white" stroke-width="3" stroke-linejoin="round"/>',
  ),
  benefits: tile(
    "#166b64",
    '<path d="M16 6v20M6 16h20" stroke="white" stroke-width="6" stroke-linecap="round"/>',
  ),
} as const;
