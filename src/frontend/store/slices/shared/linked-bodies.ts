/** The text bodies of the POUs `names`, by name; POUs without a text body are left out. */
export function textBodies(
  pous: readonly { name: string; body: { value: unknown } }[],
  names: Iterable<string>,
): Record<string, string> {
  const bodies: Record<string, string> = {}
  for (const name of names) {
    const value = pous.find((pou) => pou.name === name)?.body.value
    if (typeof value === 'string') bodies[name] = value
  }
  return bodies
}
