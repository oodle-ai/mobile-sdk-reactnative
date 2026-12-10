// Writes the modules that make the bundle of the fixture app as large as
// that of a large app, so that the app loads and runs code at its start.
// The files are the same on every run.
//
// Usage: node generate-fixture-modules.mjs <app src dir>
import fs from 'node:fs';
import path from 'node:path';

const MODULES = 600;
const ROWS = 40;

const out = path.join(process.argv[2], 'generated');
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });

for (let m = 0; m < MODULES; m++) {
  const rows = Array.from(
    { length: ROWS },
    (_, i) => `  { sku: 'P${m}-${i}', label: 'Item ${i} of product line ${m}', price: ${((m + 1) * (i + 7) * 31) % 997}, stock: ${(m * i) % 53} },`,
  );
  fs.writeFileSync(
    path.join(out, `m${m}.ts`),
    `import type { Entry } from './types';

const rows = [
${rows.join('\n')}
];

export function find(sku: string) {
  return rows.find((r) => r.sku === sku);
}

export function inStock() {
  return rows.filter((r) => r.stock > 0).sort((a, b) => a.price - b.price);
}

export const entry: Entry = {
  name: 'Product line ${m}',
  total: () => rows.reduce((sum, r) => sum + r.price * r.stock, 0),
};
`,
  );
}
fs.writeFileSync(path.join(out, 'types.ts'), 'export type Entry = { name: string; total: () => number };\n');
const ids = Array.from({ length: MODULES }, (_, m) => m);
fs.writeFileSync(
  path.join(out, 'index.ts'),
  `${ids.map((m) => `import { entry as e${m} } from './m${m}';`).join('\n')}

export const catalogue = [${ids.map((m) => `e${m}`).join(', ')}];
`,
);
console.log(`${MODULES} modules in ${out}`);
