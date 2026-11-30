/** Verify the offline inventory and derive its cache version from shipped bytes. */
import { createHash } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: {
  check: { type: 'boolean' },
  write: { type: 'boolean' },
  root: { type: 'string' },
} });
const root = resolve(values.root ?? fileURLToPath(new URL('../', import.meta.url)));
const workerPath = join(root, 'sw.js');

try {
  if (values.check && values.write) throw new Error('Use either --check or --write.');
  const worker = await readFile(workerPath, 'utf8');
  const version = /^const VERSION = '([^']+)';$/m.exec(worker);
  const assetList = /^const assets = \[\n([\s\S]*?)^\]\.map\(/m.exec(worker);
  if (!version || !assetList) throw new Error('Could not read VERSION and assets in sw.js.');

  const listed = assetList[1].trim().split('\n').map(line => {
    const entry = /^\s*'([^']+)',\s*$/.exec(line);
    if (!entry) throw new Error(`Invalid precache entry: ${line}`);
    return entry[1];
  }).sort();

  const expected = ['index.html', 'manifest.json'];
  for (const directory of ['css', 'js', 'icons']) {
    const entries = await readdir(join(root, directory), { recursive: true, withFileTypes: true });
    for (const entry of entries) {
      if (entry.isFile()) {
        const parts = relative(root, join(entry.parentPath, entry.name)).split(sep);
        if (parts.some(part => part.startsWith('.'))) continue;
        expected.push(parts.join('/'));
      }
    }
  }
  expected.sort();
  if (new Set(listed).size !== listed.length) throw new Error('Duplicate precache paths in sw.js.');
  if (listed.join('\n') !== expected.join('\n')) {
    const missing = expected.filter(path => !listed.includes(path));
    const extra = listed.filter(path => !expected.includes(path));
    throw new Error(`Precache inventory mismatch. Missing from sw.js: ${missing.join(', ') || 'none'}. Missing from site: ${extra.join(', ') || 'none'}.`);
  }

  const hash = createHash('sha256');
  for (const path of [...expected, 'sw.js'].sort()) {
    const contents = path === 'sw.js'
      ? Buffer.from(worker.replace(version[0], ''))
      : await readFile(join(root, path));
    hash.update(`${path}\0${contents.length}\0`).update(contents);
  }
  const next = hash.digest('hex').slice(0, 12);
  if (values.check && version[1] !== next) {
    throw new Error(`sw.js VERSION must be ${next} (found ${version[1]}). Run npm run sw:version -- --write.`);
  }
  if (values.write && version[1] !== next) {
    await writeFile(workerPath, worker.replace(version[0], `const VERSION = '${next}';`));
  }
  console.log(`Offline cache version: ${next} (${expected.length} files)`);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
