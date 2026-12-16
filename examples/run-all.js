import { spawnSync } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const directory = new URL('./', import.meta.url);
const files = (await readdir(directory, { withFileTypes: true }))
  .filter(entry => entry.isDirectory() && !entry.name.startsWith('_'))
  .map(entry => entry.name + '/main.js')
  .sort();

const failed = [];
for (const file of files) {
  console.log('\n--- ' + file + ' ---');
  const result = spawnSync(process.execPath, [fileURLToPath(new URL(file, directory))], {
    stdio: 'inherit',
    timeout: 120_000,
  });
  if (result.error || result.status !== 0) {
    console.error('FAIL: ' + file, result.error ?? result.signal ?? result.status);
    failed.push(file);
  }
}

console.log('\nExamples: ' + (files.length - failed.length) + '/' + files.length + ' passed');
if (failed.length) {
  console.error('Failed: ' + failed.join(', '));
  process.exitCode = 1;
}
