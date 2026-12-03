import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeZip, fileNames } from '../dist/zip.js';

test('zip opens with the system unzip tool and keeps every byte', async () => {
  const files = [
    { name: 'beach.jpg', data: new Uint8Array([0xff, 0xd8, 1, 2, 3, 0xff, 0xd9]) },
    { name: 'night out.jpg', data: new Uint8Array(70000).map((_, i) => i % 251) },
  ];
  const dir = mkdtempSync(join(tmpdir(), 'zip-'));
  try {
    writeFileSync(join(dir, 'out.zip'), Buffer.from(await makeZip(files).arrayBuffer()));
    assert.match(execFileSync('unzip', ['-t', join(dir, 'out.zip')]).toString(), /No errors/);
    execFileSync('unzip', ['-q', join(dir, 'out.zip'), '-d', join(dir, 'x')]);
    for (const f of files)
      assert.deepEqual(new Uint8Array(readFileSync(join(dir, 'x', f.name))), f.data);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('file names are safe and never collide', () => {
  assert.deepEqual(fileNames(['IMG_1.HEIC', 'img_1.jpg', 'a/b:c.png', '', 'IMG_1.jpeg']), [
    'IMG_1.jpg',
    'img_1 (2).jpg',
    'a-b-c.jpg',
    'moment.jpg',
    'IMG_1 (3).jpg',
  ]);
});
