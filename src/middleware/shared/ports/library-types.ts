export type LibraryPouType = 'function' | 'function-block'
/** Body language as the library presents it to consumers.  `cpp` and
 *  `python` surface native function blocks: strucpp doesn't compile
 *  those, it carries the authored source and the consumer's program
 *  build grafts them into the project's own native-POU pipeline (see
 *  `backend/shared/library/inject-library-blocks.ts`).  ST/IL/LD/SFC/FBD
 *  libraries are strucpp-compiled and the chunks ride the manifest
 *  entries. */
export type LibraryLanguage = 'il' | 'st' | 'ld' | 'sfc' | 'fbd' | 'cpp' | 'python'

export interface SystemLibraryVariable {
  name: string
  /**
   * Pin role on the resulting block:
   *  - `input` / `output` for normal pins
   *  - `inOut` (camelCase) for IEC `VAR_IN_OUT` pins, which read/write
   *    through a single bidirectional connection
   *  - `local` for FB-internal state surfaced for inspection (rare in
   *    library-supplied entries; primarily used by user-authored POUs)
   */
  class: 'input' | 'output' | 'local' | 'inOut'
  type:
    | { definition: 'base-type'; value: string }
    | { definition: 'derived-type'; value: string }
    | { definition: 'generic-type'; value: string }
  location?: string
  initialValue?: unknown
  documentation?: string
}

export interface SystemLibraryPou {
  name: string
  type: LibraryPouType
  language: LibraryLanguage
  variables: SystemLibraryVariable[]
  /**
   * Body source text. Reserved for future preview / code-completion
   * tooling; the library tree itself never reads it. Defaults to `''`
   * for `.stlib`-sourced libraries since strucpp keeps the canonical
   * body alongside compiled output, not in the manifest.
   */
  body: string
  documentation: string
  /**
   * IEC-style extensible (variadic) function: ADD/MUL/AND/MUX accept any
   * number of additional pins past the declared parameter list. The
   * graphical editors render a "+" handle to grow inputs when this is
   * set; type-checking unifies all extra pins with the trailing
   * declared parameter's type.
   */
  extensible?: boolean
  /**
   * Slash-separated folder path inside the originating library (e.g.
   * `"POUs/Time&Date"` for an OSCAT FB, `"Arithmetic"` for an std
   * function). Empty/undefined puts the entry at the library root.
   * Comes straight from the .stlib manifest's per-entry `category`
   * field — see strucpp's library-manifest contract.
   */
  category?: string
}

/** A field of a library STRUCT, typed as project struct fields are. */
export interface SystemLibraryStructField {
  name: string
  type:
    | { definition: 'base-type'; value: string }
    | { definition: 'user-data-type'; value: string }
    | {
        definition: 'array'
        /** The declaration as project arrays spell it, such as `ARRAY[0..9] OF INT`. */
        value: string
        data: {
          baseType: { definition: 'base-type' | 'user-data-type'; value: string }
          /** One `start..end` per dimension. */
          dimensions: Array<{ dimension: string }>
        }
      }
}

/** A STRUCT type a library declares. */
export interface SystemLibraryStruct {
  name: string
  fields: SystemLibraryStructField[]
}

/** A member of a library enumerated type with its integer value. */
export interface SystemLibraryEnumMember {
  name: string
  value: number
}

/** An enumerated type a library declares. */
export interface SystemLibraryEnum {
  name: string
  /** Members with their integer values, in declaration order; empty when a member's value cannot be read. */
  members: SystemLibraryEnumMember[]
}

export interface SystemLibrary {
  name: string
  /**
   * Human-readable label rendered in the library tree as the root
   * folder title (e.g. "Standard Function Blocks" instead of the
   * kebab-case `iec-standard-fb` identifier). Falls back to `name`
   * when the source .stlib doesn't ship one.
   */
  displayName?: string
  author: string
  version: string
  stPath: string
  cPath: string
  pous: SystemLibraryPou[]
  /** The library's STRUCT types; absent when it declares none. */
  structs?: SystemLibraryStruct[]
  /** The library's enumerated types; absent when it declares none. */
  enums?: SystemLibraryEnum[]
}

export interface UserLibrary {
  name: string
  type: 'function' | 'function-block' | 'program'
}

export type LibraryState = {
  libraries: {
    system: SystemLibrary[]
    user: UserLibrary[]
  }
}

// ---------------------------------------------------------------------------
// Library Manager wire types
// ---------------------------------------------------------------------------

/**
 * One row in the system-wide library pool the manager surfaces.
 * Mirrors the shape `PackageManagerModule` uses for hardware plugins,
 * adapted to library identity.
 *
 * `bundled: true` marks libraries that ship with strucpp itself
 * (everything in `<resources>/strucpp/libs/`) — they're the
 * canonical, non-disableable IEC base set and grow whenever a future
 * strucpp release bundles more.  User-installed libraries (.stlib or
 * .lib/.library) all surface with `bundled: false`.
 */
export interface InstalledLibrary {
  /** The strucpp manifest `name` — same identifier projects record
   *  in `project.json`'s `libraries[]` and the value the system pool
   *  is keyed on. */
  name: string
  version: string
  bundled: boolean
  /** ISO timestamp; empty string for bundled libs (which have no
   *  meaningful "installed at" — they ship with the editor). */
  installedAt: string
  /** Source the user installed from.  `'stlib'` for direct archive
   *  imports, `'codesys'` when the editor ran the .lib/.library
   *  through strucpp's CODESYS importer.  `'bundled'` for the
   *  always-on set. */
  origin: 'stlib' | 'codesys' | 'bundled'
  /** Optional human-readable label from the manifest.  Falls back
   *  to `name` in the UI. */
  displayName?: string
  /** Optional manifest descriptions surfaced in the manager's
   *  details panel.  Subset of the `.stlib` manifest — only the
   *  fields the UI renders are pinned, so adding fields to the
   *  archive doesn't ripple through every consumer. */
  description?: string
  author?: string
  /** Why HMI builds leave the library out, such as code built for another HMI core API. */
  warning?: string
}

/**
 * Result of a system-pool install attempt — both the .stlib and
 * .lib/.library paths funnel through this shape so the renderer
 * doesn't branch on origin.
 */
export type LibraryInstallResult =
  | {
      success: true
      /** True when the user closed the file picker without choosing
       *  a file.  The renderer treats this as a no-op (no toast, no
       *  error). */
      canceled?: false
      /** The installed library's identifier — caller can immediately
       *  pivot the manager UI to its details. */
      name: string
      version: string
      origin: 'stlib' | 'codesys'
    }
  | { success: true; canceled: true }
  | { success: false; error: string }
