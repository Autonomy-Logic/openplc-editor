# just-bash (vendored)

The browser bundle of [just-bash](https://github.com/vercel-labs/just-bash) 3.6.4, Apache-2.0 (see `LICENSE`), copied
unchanged from the published npm package:

- `browser.js` is `dist/bundle/browser.js`.
- `browser.d.ts` and the declaration files beside it are the part of `dist/**/*.d.ts` that `dist/browser.d.ts` reaches.

| Item                 | Value                                                                                             |
| -------------------- | ------------------------------------------------------------------------------------------------- |
| Package              | `just-bash@3.6.4`                                                                                 |
| Tarball              | `https://registry.npmjs.org/just-bash/-/just-bash-3.6.4.tgz`                                      |
| Tarball integrity    | `sha512-tNow4cXa+Qi8CG4XgwRN2icCW6jt4cHE+GUGxIlS1+j82y7zZFSo6PA17JLCvhPIODadOOX4q/f/BNOKd5qpYw==` |
| `browser.js` SHA-256 | `75f2b254ceca448cc262861b0d6101fde5c692dd8d7776c3e15a8cb0048726dd`                                |

The bundle imports `diff` (BSD-3-Clause), `sprintf-js` (BSD-3-Clause) and `turndown` (MIT), which are dependencies of
this repository listed in its lockfile, and `node:zlib`, which only its gzip commands use. It inlines other packages,
among them `re2js` 2.10.0 (MIT) and `ieee754` (BSD-3-Clause), whose notices are in the comment at the end of
`browser.js`.

The SBOM lists the bundle from `security/vendored-components.json`. The vulnerability scans read only the lockfiles, so
check the package version on [osv.dev](https://osv.dev/list?ecosystem=npm&q=just-bash) by hand when updating it.

To verify, in a scratch folder:

```sh
npm view just-bash@3.6.4 dist.integrity
curl -sSfLO https://registry.npmjs.org/just-bash/-/just-bash-3.6.4.tgz
openssl dgst -sha512 -binary just-bash-3.6.4.tgz | base64
tar -xzf just-bash-3.6.4.tgz
shasum -a 256 package/dist/bundle/browser.js <repo>/src/frontend/vendor/just-bash/browser.js
cmp package/LICENSE <repo>/src/frontend/vendor/just-bash/LICENSE
```

The integrity printed by `npm view`, the `openssl` output after its `sha512-` prefix and the integrity above are the
same; both SHA-256 values equal the one above; `cmp` prints nothing.

To update: install the new version of the package in a scratch folder, copy the same files over these, and update the
version, the integrity and the SHA-256 above and in `security/vendored-components.json`.
