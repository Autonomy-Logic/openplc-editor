import * as Tabs from '@radix-ui/react-tabs'
import { useOpenPLCStore } from '@root/frontend/store'
import { cn } from '@root/frontend/utils/cn'
import type { GsdmlCatalog } from '@root/middleware/shared/ports/gsdml-types'
import { useGsdml } from '@root/middleware/shared/providers/platform-context'
import { buildGsdmlCatalogLookups } from '@root/middleware/shared/utils/profinet/gsdml-catalog-lookups'
import { loadProfinetDeviceCatalog } from '@root/middleware/shared/utils/profinet/profinet-devices'
import { useEffect, useMemo, useState } from 'react'

import { TabItem } from './components/tab-item'

type ProfinetDeviceEditorProps = {
  busName: string
  deviceId: string
}

const HEADER_CELL = 'px-2 py-2 text-left text-xs font-medium text-neutral-700 dark:text-neutral-300'
const TAB_CONTENT = 'flex min-h-0 flex-1 flex-col overflow-hidden data-[state=inactive]:hidden'

const InfoField = ({ label, value, mono = false }: { label: string; value: string; mono?: boolean }) => (
  <div className='flex flex-col gap-0.5'>
    <span className='font-medium text-neutral-500 dark:text-neutral-400'>{label}</span>
    <span className={cn('text-neutral-700 dark:text-neutral-300', mono && 'font-mono')}>{value || '-'}</span>
  </div>
)

/** One device of an OpenNET bus: its identity and the modules its access point accepts, from the GSDML repository. */
const ProfinetDeviceEditor = ({ busName, deviceId }: ProfinetDeviceEditorProps) => {
  const gsdml = useGsdml()
  const device = useOpenPLCStore((s) =>
    s.project.data.remoteDevices
      ?.find((d) => d.name === busName)
      ?.profinetConfig?.devices.find((d) => d.id === deviceId),
  )
  const [activeTab, setActiveTab] = useState('info')
  const [catalog, setCatalog] = useState<GsdmlCatalog | null>(null)
  const [catalogError, setCatalogError] = useState<string | null>(null)

  useEffect(() => {
    if (device === undefined) return
    if (!gsdml) {
      setCatalogError('GSDML files are not available here.')
      return
    }
    let cancelled = false
    void loadProfinetDeviceCatalog(gsdml, device).then((result) => {
      if (cancelled) return
      setCatalog(result.success ? result.catalog : null)
      setCatalogError(result.success ? null : result.error)
    })
    return () => {
      cancelled = true
    }
  }, [gsdml, device])

  const accessPointId = device?.gsdmlRef.accessPointId
  const modules = useMemo(() => {
    if (catalog === null || accessPointId === undefined) return []
    const lookups = buildGsdmlCatalogLookups(catalog)
    const accessPoint = lookups.dapById.get(accessPointId)
    return (accessPoint?.useableModules ?? []).flatMap((placement) => {
      const module = lookups.moduleById.get(placement.moduleId)
      return module === undefined ? [] : [module]
    })
  }, [catalog, accessPointId])

  if (!device) {
    return (
      <div aria-label='OpenNET device editor container' className='flex h-full w-full items-center justify-center p-4'>
        <div className='text-center'>
          <h2 className='text-lg font-semibold text-neutral-1000 dark:text-neutral-100'>Device not found</h2>
          <p className='mt-2 text-sm text-neutral-600 dark:text-neutral-400'>
            The OpenNET device could not be found. It may have been removed from the bus configuration.
          </p>
        </div>
      </div>
    )
  }

  return (
    <div aria-label='OpenNET device editor container' className='flex h-full w-full flex-col overflow-hidden p-4'>
      <div className='mb-4 shrink-0'>
        <h2 className='text-lg font-semibold text-neutral-1000 dark:text-neutral-100'>{device.name}</h2>
        {device.accessPointName !== device.name && (
          <p className='mt-0.5 text-xs text-neutral-500 dark:text-neutral-400'>{device.accessPointName}</p>
        )}
      </div>

      <Tabs.Root
        value={activeTab}
        onValueChange={setActiveTab}
        className='flex min-h-0 flex-1 flex-col overflow-hidden'
      >
        <Tabs.List className='flex shrink-0 border-b border-neutral-200 dark:border-neutral-700'>
          <TabItem value='info' label='Device Info' isActive={activeTab === 'info'} />
          <TabItem
            value='modules'
            label='Modules'
            isActive={activeTab === 'modules'}
            testId='profinet-device-tab-modules'
          />
        </Tabs.List>

        <Tabs.Content value='info' className={TAB_CONTENT}>
          <div className='flex-1 overflow-auto p-4'>
            <div data-testid='profinet-device-info' className='grid grid-cols-2 gap-x-6 gap-y-3 text-xs'>
              <InfoField label='Vendor' value={device.vendorName} />
              <InfoField label='Vendor ID' value={device.vendorId} mono />
              <InfoField label='Device ID' value={device.deviceId} mono />
              <InfoField label='Device Access Point' value={device.accessPointName} />
              <InfoField label='Module Ident Number' value={device.accessPointIdentNumber} mono />
              <InfoField label='GSDML File' value={device.gsdmlFilename} />
            </div>
          </div>
        </Tabs.Content>

        <Tabs.Content value='modules' className={TAB_CONTENT}>
          <div className='flex-1 overflow-auto p-4'>
            {catalogError !== null ? (
              <p className='text-sm text-red-700 dark:text-red-300'>
                The GSDML file of this device could not be read: {catalogError}
              </p>
            ) : catalog === null ? (
              <p className='text-sm text-neutral-500 dark:text-neutral-400'>Loading...</p>
            ) : (
              <div className='overflow-auto rounded-lg border border-neutral-200 dark:border-neutral-800'>
                <table className='w-full'>
                  <thead className='sticky top-0 bg-neutral-100 dark:bg-neutral-900'>
                    <tr>
                      <th className={HEADER_CELL}>Module</th>
                      <th className={HEADER_CELL}>Order Number</th>
                      <th className={HEADER_CELL}>Ident Number</th>
                      <th className={HEADER_CELL}>Availability</th>
                    </tr>
                  </thead>
                  <tbody>
                    {modules.length === 0 ? (
                      <tr>
                        <td
                          colSpan={4}
                          className='px-4 py-8 text-center text-sm text-neutral-500 dark:text-neutral-400'
                        >
                          This device accepts no modules.
                        </td>
                      </tr>
                    ) : (
                      modules.map((module, index) => (
                        <tr
                          key={`${module.id}-${index}`}
                          data-testid='profinet-module-row'
                          aria-disabled={module.unsupportedProfile !== null}
                          className={cn(
                            'border-b border-neutral-200 dark:border-neutral-800',
                            module.unsupportedProfile !== null && 'cursor-not-allowed opacity-50',
                          )}
                        >
                          <td className='px-2 py-2 text-sm font-medium text-neutral-950 dark:text-neutral-100'>
                            {module.name || module.id}
                          </td>
                          <td className='px-2 py-2 font-mono text-xs text-neutral-600 dark:text-neutral-400'>
                            {module.orderNumber || '-'}
                          </td>
                          <td className='px-2 py-2 font-mono text-xs text-neutral-600 dark:text-neutral-400'>
                            {module.identNumber}
                          </td>
                          <td className='px-2 py-2 text-xs text-neutral-700 dark:text-neutral-300'>
                            {module.unsupportedProfile === null
                              ? 'Available'
                              : `${module.unsupportedProfile}: not supported`}
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </Tabs.Content>
      </Tabs.Root>
    </div>
  )
}

export { ProfinetDeviceEditor }
