/**
 * `npm run journal:verify [YYYY-MM-DD ...]` - check the decision journal's
 * hash chain, day by day. Exit code 1 if any day is broken.
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.js';
import { Journal } from './journal.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const config = loadConfig();
const journal = new Journal(join(config.dataDir ?? join(root, '.data'), 'journal'));
const days = process.argv.slice(2).filter((a) => /^\d{4}-\d{2}-\d{2}$/.test(a));
const list = days.length ? days : journal.days();
if (!list.length) {
  console.log(`no journal yet in ${journal.dir}`);
  process.exit(0);
}
let bad = 0;
for (const day of list) {
  const v = journal.verify(day);
  if (v.ok) console.log(`OK      ${day}  ${String(v.entries).padStart(5)} entries  head ${v.head?.slice(0, 16) ?? '-'}`);
  else {
    bad++;
    console.log(`BROKEN  ${day}  at line ${v.brokenAtLine}: ${v.reason} (${v.entries} entries verified before it)`);
  }
}
process.exit(bad ? 1 : 0);
