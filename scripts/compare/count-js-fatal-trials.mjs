// Counts the reports of the trials of js-fatal-trials.sh, from the table of
// each trial (check-crash-reporters.mjs). A report of the JavaScript error
// is a crash that is not the SIGABRT of the abort() that ends the app.
// A case that did not do its crash is not a trial.
//
// Usage: count-js-fatal-trials.mjs <output dir>
import fs from 'node:fs';
import path from 'node:path';

const out = process.argv[2];
const counts = new Map();
for (const trial of fs.readdirSync(out)) {
  const dir = path.join(out, trial);
  const report = path.join(dir, 'report.md');
  if (!fs.existsSync(report)) continue;
  const ran = new Set(
    fs
      .readFileSync(path.join(dir, 'cases.ndjson'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .filter((c) => c.armed && c.ended)
      .map((c) => c.order.split(',').join(' → ')),
  );
  let section = '';
  for (const line of fs.readFileSync(report, 'utf8').split('\n')) {
    if (line.startsWith('#')) section = line.replace(/^#+\s*/, '');
    if (section !== 'js') continue;
    const cells = line.split('|').slice(1, -1).map((c) => c.trim());
    if (cells.length !== 4 || !ran.has(cells[0])) continue;
    const row = counts.get(cells[0]) ?? { trials: 0, oodle: 0, reference: 0, abortOnly: 0, second: 0 };
    const crashes = (cell) => cell.split(';').map((c) => c.trim()).filter((c) => c.startsWith('crash:'));
    const [, oodle, reference, second] = cells;
    row.trials += 1;
    if (!crashes(oodle).length) row.oodle += 1;
    if (!crashes(reference).some((c) => !c.includes('SIGABRT'))) row.reference += 1;
    if (crashes(reference).length && crashes(reference).every((c) => c.includes('SIGABRT'))) row.abortOnly += 1;
    if (!crashes(second).length) row.second += 1;
    counts.set(cells[0], row);
  }
}
console.log('## JavaScript fatal trials: reports lost\n');
console.log('| start order | trials | Oodle | reference | reference, abort() only | second |\n|---|---|---|---|---|---|');
for (const [order, r] of counts) {
  const oodle = order.includes('oodle') ? r.oodle : '';
  console.log(`| ${order} | ${r.trials} | ${oodle} | ${r.reference} | ${r.abortOnly} | ${r.second} |`);
}
