# Access brand assets

Current UI usage and visual rules: [DESIGN.md](../../../../DESIGN.md) and
[UI.md](../../UI.md).

Source: the [Figma logo pages](https://www.figma.com/design/FEhbQ0cMnzcStGfBK1K2pb/).
The logo is the name alone. The symbol, Opening, is a line that widens into the
whole screen: panels 8, 16 and 32 wide, gaps 6, corners 8, on a 68 unit square.

| File | Use |
| --- | --- |
| `access-logo.svg` | the name in headers |
| `access-mark-small.svg` | the symbol at 32px; every edge is on a whole pixel |
| `access-mark.svg` | the symbol at 64px and above, as in the startup intro |
| `access-wordmark.svg` | the name below the symbol in the startup intro |

View boxes include the clear space. The UI uses black in light mode and white in
dark mode. Do not stretch, outline, recolor or add effects.

`apps/desktop/app-icon.svg` is the square black tile with the white symbol.
`pnpm --filter @ams/desktop exec tauri icon app-icon.svg` makes the Store, Square,
Android and iOS images from it. These files are drawn separately and must be put
back after that command: `icon.ico` (16, 24, 32 and 48px drawn on whole pixels),
`icon.icns` (rounded plate with the margin macOS expects), `icon.png`, `32x32.png`,
`64x64.png`, `128x128.png` and `128x128@2x.png` (rounded tile).

Windows embeds `src-tauri/icons/icon.ico` in the app executable. `build.rs`
tracks that file so icon-only updates invalidate Cargo's cached resource.
NSIS installer/uninstaller icons explicitly use the same ICO; MSI uses the
bundle icon and MSIX copies the generated Store/Square PNGs. Rebuild installers
after changing artwork: existing EXE/MSI/MSIX files retain their old icons.
