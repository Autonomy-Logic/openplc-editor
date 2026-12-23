#!/usr/bin/env node
// Adds the components no lockfile describes (vendored bundles, listed in
// security/vendored-components.json) to a CycloneDX BOM, in place. A component
// already in the BOM (same ref) is not added twice. Fails closed on bad input.
import { readFileSync, writeFileSync } from 'node:fs';
import { collectComponents, refOf } from './lib/cdx.mjs';

const [bomPath, vendoredPath] = process.argv.slice(2);
if (!bomPath || !vendoredPath) {
  console.error('usage: add-vendored-components.mjs <cdx.json> <vendored-components.json>');
  process.exit(1);
}
const fail = (msg) => { console.error(`::error::vendored components: ${msg}`); process.exit(1); };
const read = (p) => { try { return JSON.parse(readFileSync(p, 'utf8')); } catch (e) { return fail(`cannot read/parse "${p}" (${e.code || e.message})`); } };

const bom = read(bomPath);
const vendored = read(vendoredPath);
if (!Array.isArray(vendored.components) || vendored.components.length === 0) fail(`"${vendoredPath}" lists no components`);
for (const c of collectComponents({ components: vendored.components }, { includeRoot: false })) {
  if (!c.name || !c.version || !c.purl || !(c.licenses || []).length) fail(`"${c.name || '?'}" needs name, version, purl and licenses`);
}

const present = new Set(collectComponents(bom).map(refOf));
const added = vendored.components.filter((c) => !present.has(refOf(c)));
bom.components = [...(bom.components || []), ...added];
writeFileSync(bomPath, JSON.stringify(bom, null, 2));
console.log(`Added ${added.length} vendored component(s) to ${bomPath}`);
