/** The data types installed libraries declare, as the type pickers offer them: by library. */

/** The slice of an installed library read here; the store's `SystemLibrary` satisfies it. */
export interface LibraryWithDataTypes {
  name: string
  displayName?: string
  structs?: ReadonlyArray<{ name: string }>
  enums?: ReadonlyArray<{ name: string }>
}

export interface LibraryDataTypeGroup {
  /** The library's name, its identity. */
  library: string
  /** The name shown: the library's display name, else its name. */
  label: string
  /** Its STRUCT and enumerated types as declared, sorted by name. */
  types: string[]
}

/** One group per library that declares data types, in the libraries' order. */
export function libraryDataTypeGroups(libraries: readonly LibraryWithDataTypes[]): LibraryDataTypeGroup[] {
  return libraries.flatMap((library) => {
    const types = [...(library.structs ?? []), ...(library.enums ?? [])]
      .map((type) => type.name)
      .sort((a, b) => a.localeCompare(b))
    return types.length > 0 ? [{ library: library.name, label: library.displayName ?? library.name, types }] : []
  })
}
