# Landing page display fonts

Subsets of Fraunces from the workspace's Fontsource package. Keep the SIL Open Font
License with them. To regenerate, run this from the marketing app directory.

```sh
for style in normal italic; do
  file="fraunces-latin-opsz-$style.woff2"
  uv run --no-project --with fonttools==4.69.1 --with brotli==1.2.1 pyftsubset \
    "node_modules/@fontsource-variable/fraunces/files/$file" \
    --flavor=woff2 --layout-features='*' \
    --unicodes='U+0020-007E,U+00A0,U+00A9,U+00AE,U+00B0,U+00B7,U+00D7,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD' \
    --output-file="src/fonts/$file"
done
cp node_modules/@fontsource-variable/fraunces/LICENSE src/fonts/LICENSE-fraunces.txt
```
