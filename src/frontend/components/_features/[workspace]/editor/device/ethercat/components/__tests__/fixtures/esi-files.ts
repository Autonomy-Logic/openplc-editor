/** Builds an XML File whose `.text()` and `.arrayBuffer()` resolve regardless of jsdom version. */
export function xmlFile(name: string, content = '<xml />'): File {
  const file = new File([content], name, { type: 'text/xml' })
  Object.defineProperty(file, 'text', { value: () => Promise.resolve(content) })
  Object.defineProperty(file, 'arrayBuffer', {
    value: () => Promise.resolve(new TextEncoder().encode(content).buffer),
  })
  return file
}
