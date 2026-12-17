// The package's `./browser` export is invisible to `moduleResolution: node`; its types live in `dist/browser.d.ts`.
declare module 'just-bash/browser' {
  export * from 'just-bash/dist/browser'
}
