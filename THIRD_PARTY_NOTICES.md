# Third-party notices

The conditional Diagram runtime embeds the following unmodified third-party library. Pages without a Diagram block do not embed it.

## elkjs 0.12.0

- Project: [Eclipse Layout Kernel JavaScript implementation](https://github.com/kieler/elkjs)
- Copyright: the Eclipse Layout Kernel and elkjs contributors
- License: Eclipse Public License 2.0, or GNU GPL 3.0 or later as a secondary choice
- Included license text: [`licenses/EPL-2.0.txt`](licenses/EPL-2.0.txt)
- Source code: [github.com/kieler/elkjs/tree/v0.12.0](https://github.com/kieler/elkjs/tree/v0.12.0)

This project uses the EPL-2.0 option.

ELK is loaded inside a Worker and remains separately identifiable. This repository does not modify its source code.

## lz4-wasm 0.9.2

- Copyright: 2020 Pascal Seitz
- License: MIT
- Included license text: [MIT license](licenses/lz4-wasm-MIT.txt)

The optional resident-pixel minimap embeds the unmodified WASM binary. Its runtime payload includes the full MIT notice, including offline and single-file delivery. The local ABI adapter preserves the WASM ownership contract while avoiding a copy of decoded pixels.

## Reader word inspection model

The reader's word boundary and POS weights are trained on the [Chinese GSDSimp v2.18 annotations](https://github.com/UniversalDependencies/UD_Chinese-GSDSimp/tree/r2.18) by Peng Qi, Koichi Yasuoka and GSD contributors, and the [English EWT v2.18 annotations](https://github.com/UniversalDependencies/UD_English-EWT/tree/r2.18) by Natalia Silveira, Timothy Dozat and EWT contributors. The weights are distributed under [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/). `srcs/tools/train-contextual-pos.py` reproduces them from the two training splits and the technical training sentences in `srcs/tools/pos-technical-corpus.txt`.

## Image inspection models

The build host uses [Grounding DINO Base](https://huggingface.co/IDEA-Research/grounding-dino-base) and the [ONNX export](https://huggingface.co/onnx-community/sam2.1-hiera-large-ONNX) of [SAM 2.1 Hiera Large](https://huggingface.co/facebook/sam2.1-hiera-large), both from Apache-2.0 model releases. The published image annotations contain boxes, labels and masks. Model weights stay on the build host.

## VS Code Seti file icons

File icon associations, glyphs and theme colors are vendored from Microsoft VS Code (MIT), originating in Seti UI. The pinned revision and both licenses are in `licenses/vscode-seti/`.

The Explorer chevron is from Microsoft VS Code Codicons, licensed under CC BY 4.0; attribution and license are included in `licenses/vscode-seti/`.

## Fonts and icons

- Noto Sans SC includes its [SIL Open Font License](srcs/src/styles/fonts/LICENSE-NotoSansSC.txt).
- ChillRoundGothic includes its [SIL Open Font License](srcs/blog/fonts/blog-chill-round-OFL.txt).
- The default social link paths come from [Simple Icons 16.38.1](https://github.com/simple-icons/simple-icons/tree/16.38.1/icons) (CC0-1.0). The marks identify their respective services.

The [playground examples](srcs/playground/examples/README.md) have their own
[license](srcs/playground/examples/LICENSE) and include notices for vendored code.

## Geographic outlines

The small coastline layer in `srcs/src/client/wargames/coastlines.json` uses
[Natural Earth 5.1.2, 1:110m land](https://github.com/nvkelso/natural-earth-vector/blob/v5.1.2/geojson/ne_110m_land.geojson)
by Natural Earth contributors. It retains exterior rings with at least eight
points, rounded to two decimal places. Natural Earth places the source data
in the [public domain](https://www.naturalearthdata.com/about/terms-of-use/).
The sample does not include the optional historical atlas.

## Blog example photographs

The two example covers are included as downloaded. They also appear in the
screenshots and recording of the example blog. Image credits and source details
are listed separately from the Airis code license.

- [In Saturn's Shadow, PIA08329](https://commons.wikimedia.org/wiki/File:Saturn_eclipse.jpg)
  by NASA/JPL/Space Science Institute, in `examples/minimal-blog/posts/saturn/`.
- [Earthrise](https://commons.wikimedia.org/wiki/File:NASA-Apollo8-Dec24-Earthrise.jpg)
  by NASA/Bill Anders, in `examples/minimal-blog/posts/earthrise/`.

The documentation screenshot shows the Airis author's own writing about this
framework. The full collection is not included in this repository.
