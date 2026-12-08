# Third-party notices

DevResponse Voice is all rights reserved ([LICENSE](LICENSE)). The material below is not ours: each item keeps its own licence, and its notice travels with it.

## In this repository

| Material | Where | Source | Licence |
| --- | --- | --- | --- |
| ICU time zone data for IANA tz 2026e: `metaZones.res`, `timezoneTypes.res`, `windowsZones.res` and `zoneinfo64.res` | [`toolchain/ci/tz/`](toolchain/ci/tz/) | The Unicode ICU project's `icu-data` repository ([`toolchain/ci/README.md`](toolchain/ci/README.md), "Time zone data") | Unicode License V3, in [`toolchain/ci/tz/LICENSE`](toolchain/ci/tz/LICENSE) |

## Added to the image when it is built

| Material | Where in the image | Source | Licence |
| --- | --- | --- | --- |
| The time zone data above, with its licence | `/opt/icu-tz` | This repository | Unicode License V3 |
| English and French OCR models, `4.0.0_best_int` | `/opt/ocr` | `@tesseract.js-data/eng` and `@tesseract.js-data/fra` 1.0.0 on npm, downloaded by checksum ([`Dockerfile`](Dockerfile)) | MIT, as each package declares |
| Libraries installed from npm | `/app/node_modules` | npm, at the versions in `bun.lock` | Each library's own, in its folder |
| The base system and runtime | the whole image | `oven/bun` or `node` slim images ([`Dockerfile`](Dockerfile)) | Their own, as each image's publisher states |

## Adding third-party material

A pull request that adds files someone else wrote, other than a dependency declared in a `package.json`, adds a row here and keeps the material's licence file next to it.
