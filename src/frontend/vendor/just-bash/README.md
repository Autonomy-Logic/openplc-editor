# just-bash (vendored)

The browser bundle of [just-bash](https://github.com/vercel-labs/just-bash) 3.6.4, Apache-2.0 (see `LICENSE`), copied
unchanged from the published npm package:

- `browser.js` is `dist/bundle/browser.js`.
- `browser.d.ts` and the declaration files beside it are the part of `dist/**/*.d.ts` that `dist/browser.d.ts` reaches.

The bundle imports `diff`, `sprintf-js` and `turndown`, which are dependencies of this repository, and `node:zlib`,
which only its gzip commands use.

To update: install the new version of the package in a scratch folder, copy the same files over these, and update the
version above.
