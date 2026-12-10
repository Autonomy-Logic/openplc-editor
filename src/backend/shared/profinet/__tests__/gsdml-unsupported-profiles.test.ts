import { summarizeGsdmlCatalog } from '../index'
import { catalogOf, noticesOf, readGsdmlFixture } from './fixtures/gsdml-fixtures'

/** Replaces the one occurrence of `from` in `xml`; throws when the fixture no longer has exactly one. */
function replaceOnce(xml: string, from: string, to: string): string {
  if (xml.split(from).length !== 2) throw new Error(`Expected exactly one "${from}" in the fixture`)
  return xml.replace(from, to)
}

/** The modular fixture with a PROFIsafe module, an F-parameter module and a module of PROFIdrive submodules. */
function withUnsupportedProfiles(): string {
  let xml = readGsdmlFixture('modular-head.gsdml.xml')
  xml = replaceOnce(
    xml,
    '<VirtualSubmoduleItem ID="DI 8" ',
    '<VirtualSubmoduleItem ID="DI 8" PROFIsafeSupported="true" ',
  )
  xml = replaceOnce(
    xml,
    '<VirtualSubmoduleItem ID="DQ 8" SubmoduleIdentNumber="0x00000001">',
    '<VirtualSubmoduleItem ID="DQ 8" SubmoduleIdentNumber="0x00000001"><RecordDataList><F_ParameterRecordDataItem Index="1" /></RecordDataList>',
  )
  xml = replaceOnce(xml, '<SubmoduleItem ID="Sub A" ', '<SubmoduleItem ID="Sub A" API="14848" ')
  return replaceOnce(xml, '<SubmoduleItem ID="Sub B" ', '<SubmoduleItem ID="Sub B" API="14848" ')
}

describe('parseGsdml: unsupported profiles', () => {
  it('marks PROFIsafe and PROFIdrive modules and submodules and leaves the others usable', () => {
    const catalog = catalogOf(withUnsupportedProfiles())
    const profiles = Object.fromEntries(catalog.modules.map((module) => [module.id, module.unsupportedProfile]))

    expect(profiles).toMatchObject({
      'DI 8': 'PROFIsafe',
      'DQ 8': 'PROFIsafe',
      'Multi Sub': 'PROFIdrive',
      'AI 2': null,
      'DI 8 V2': null,
    })
    expect(catalog.submodules.find((submodule) => submodule.id === 'Sub A')).toMatchObject({
      api: 0x3a00,
      unsupportedProfile: 'PROFIdrive',
    })
    expect(catalogOf(readGsdmlFixture('modular-head.gsdml.xml')).modules.map((m) => m.unsupportedProfile)).toEqual(
      catalog.modules.map(() => null),
    )
  })

  it('notes each unsupported module and submodule by name, with its profile', () => {
    const catalog = catalogOf(withUnsupportedProfiles())
    const notices = noticesOf(catalog, 'unsupported-profile')

    expect(notices.map((notice) => [notice.elementId, notice.detail])).toEqual([
      ['DI 8', 'PROFIsafe'],
      ['DQ 8', 'PROFIsafe'],
      ['Multi Sub', 'PROFIdrive'],
      ['Sub A', 'PROFIdrive'],
      ['Sub B', 'PROFIdrive'],
    ])
    const di8 = catalog.modules.find((module) => module.id === 'DI 8')
    expect(notices[0].message).toBe(
      `Module "${di8?.name}" uses PROFIsafe, which is not supported; it is imported but cannot be used.`,
    )
  })

  it('lists the unsupported modules in the summary', () => {
    const summary = summarizeGsdmlCatalog(catalogOf(withUnsupportedProfiles()))

    expect(summary.unsupportedModuleCount).toBe(3)
    expect(summary.unsupportedModules.map((module) => [module.id, module.profile])).toEqual([
      ['DI 8', 'PROFIsafe'],
      ['DQ 8', 'PROFIsafe'],
      ['Multi Sub', 'PROFIdrive'],
    ])
  })
})
