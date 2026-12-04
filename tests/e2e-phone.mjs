// Phone run in Chrome: node tests/e2e-phone.mjs <folder with f12.jpg and f47.jpg>
// Uses an iPhone-sized touch screen and saves screenshots to the folder.
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import puppeteer from 'puppeteer-core';

const dir = process.argv[2],
  base = 'http://localhost:8944/';
const server = spawn('node', ['tools/dev-server.mjs'], {
  env: { ...process.env, PORT: '8944' },
  stdio: ['ignore', 'pipe', 'inherit'],
});
await new Promise((r) => server.stdout.once('data', r));
const browser = await puppeteer.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  args: ['--enable-unsafe-swiftshader'],
  protocolTimeout: 300000,
});
const errors = [];
const page = await (await browser.createBrowserContext()).newPage();
await page.setViewport({
  width: 390,
  height: 844,
  isMobile: true,
  hasTouch: true,
  deviceScaleFactor: 2,
});
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
const click = async (s) => {
  await page.waitForSelector(s, { timeout: 15000 });
  await page.$eval(s, (el) => el.click());
};
const until = (fn, ...args) => page.waitForFunction(fn, { timeout: 90000, polling: 300 }, ...args);
const shot = (name) => page.screenshot({ path: `${dir}/phone-${name}.png` });
const shown = (s) =>
  page.$eval(s, (el) => getComputedStyle(el).display !== 'none').catch(() => false);
const noSideScroll = () =>
  page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1);
let step = '';
const log = (s) => console.log('-', (step = s));

try {
  log('Sign up on a phone; selfies open the camera here instead of showing a QR code');
  await page.goto(base);
  await click('#get-started');
  await page.waitForSelector('[name=name]');
  await page.type('[name=name]', 'Pia');
  await page.type('[name=email]', 'pia@example.test');
  await page.type('[name=password]', 'local-test-only');
  await click('#auth-form .primary');
  await click('#use-face');
  await click('#match-uploads');
  await click('#privacy-save');
  await page.waitForSelector('.enrollment-camera');
  assert.ok(!(await page.$('.enrollment-qr')), 'no QR code on a phone');
  assert.match(await page.$eval('.enrollment-camera', (a) => a.href), /enroll\.html#/);
  await shot('selfies');
  await click('#selfie-skip');
  await until(() => !document.querySelector('.overlay'));

  log('Bottom bar replaces the side rail; create an album from the + button');
  assert.ok(await shown('.bottom-bar'), 'bottom bar on phones');
  assert.ok(!(await shown('.rail')), 'no side rail on phones');
  await shot('no-albums');
  await click('.bottom-add');
  await page.waitForSelector('#create-form');
  await page.type('#create-form [name=name]', 'Beach day');
  await page.type('#create-form [name=location]', 'Montauk');
  await click('#create-form .primary');
  await until(() => document.querySelector('h1')?.innerText === 'Beach day');
  await until(() => !document.querySelector('.overlay'));
  assert.ok(!(await shown('.tabs')), 'top tabs move to the bottom bar');

  log('Upload from the + button: faces are checked with a progress bar; tiles fill a 3-wide grid');
  const sky = await page.evaluate(() => {
    const c = document.createElement('canvas');
    c.width = 1200;
    c.height = 800;
    const x = c.getContext('2d'),
      g = x.createLinearGradient(0, 0, 0, 800);
    g.addColorStop(0, '#f6a96b');
    g.addColorStop(1, '#3b4b78');
    x.fillStyle = g;
    x.fillRect(0, 0, 1200, 800);
    return c.toDataURL('image/jpeg', 0.9);
  });
  writeFileSync(`${dir}/sky.jpg`, Buffer.from(sky.split(',')[1], 'base64'));
  const files = ['f12.jpg', 'f47.jpg', 'sky.jpg'].map((f) => `${dir}/${f}`);
  await (await page.$('#upload')).uploadFile(...files);
  await page.waitForSelector('.checking-banner', { timeout: 90000 });
  await shot('checking');
  await until(() => !document.querySelector('.checking-banner'));
  await until(() => document.querySelectorAll('.photo[data-photo] img').length === 3);
  await until(() => [...document.querySelectorAll('.photo img')].every((i) => i.naturalWidth > 0));
  const columns = await page.$eval(
    '#photos',
    (g) => getComputedStyle(g).gridTemplateColumns.split(' ').length,
  );
  assert.equal(columns, 3);
  assert.ok(!(await shown('.photo-bottom')), 'no hover-only buttons on touch screens');
  assert.ok(await page.$('.share-banner'), 'the no-people photo is suggested');
  assert.ok(await noSideScroll(), 'no sideways scrolling');
  await shot('album');

  log('Tap a photo: full-screen viewer with every action, including delete');
  // Open a face photo; the skyline is kept for the event photos step.
  await click('.photo[data-photo]:last-child');
  await until(() => document.querySelector('.preview-image')?.naturalWidth > 0);
  const actions = await page.$$eval('[data-light]', (b) => b.map((x) => x.dataset.light));
  assert.deepEqual(
    actions.sort(),
    ['delete', 'download', 'share'].concat(actions.includes('album') ? ['album'] : []).sort(),
  );
  const box = await page.$eval('.dialog.lightbox', (d) => [d.offsetWidth, d.offsetHeight]);
  assert.deepEqual(box, [390, 844], 'viewer fills the screen');
  await shot('viewer');
  await click('[data-light=delete]');
  await click('#confirm-delete');
  await until(() => document.querySelectorAll('.photo[data-photo]').length === 2);
  await until(() => !document.querySelector('.overlay'));

  log('Bottom bar switches tabs and opens the album list');
  await click('.bottom-bar [data-tab=ofme]');
  await until(() =>
    document.querySelector('.bottom-bar [data-tab=ofme]').classList.contains('active'),
  );
  assert.match(await page.$eval('.empty', (e) => e.innerText), /photos of you|face matching/i);
  await click('.bottom-bar [data-tab=event]');
  await until(() => /No event photos/.test(document.querySelector('.empty')?.innerText || ''));

  log('Download all on a phone saves through the share sheet');
  await click('.bottom-bar [data-tab=mine]');
  await click('[data-action=share-ready]');
  await until(() => !document.querySelector('.share-banner'));
  await page.evaluate(() => {
    navigator.canShare = (data) => data.files?.every((f) => f instanceof File);
    navigator.share = async (data) =>
      (window.shared = data.files.map((f) => [f.name, f.type, f.size > 1000]));
  });
  await click('.bottom-bar [data-tab=event]');
  await click('[data-action=download-all]');
  await page.waitForSelector('#bulk-save', { timeout: 60000 });
  await shot('save-all');
  await click('#bulk-save');
  await until(() => window.shared);
  assert.deepEqual(await page.evaluate(() => window.shared), [['sky.jpg', 'image/jpeg', true]]);
  await click('.bottom-bar [data-action=albums]');
  await until(() => document.querySelector('.album-card'));
  assert.match(await page.$eval('.album-grid', (e) => e.innerText), /Beach day/);
  assert.ok(await noSideScroll(), 'albums home fits the screen');
  await shot('albums');
  await click('.album-card');
  await until(() => document.querySelector('h1')?.innerText === 'Beach day');

  log('Reopening the app lands on the albums home');
  await page.reload();
  await page.waitForSelector('.album-card');
  assert.ok(
    await page.$eval('.bottom-bar [data-action=albums]', (b) => b.classList.contains('active')),
  );
  await click('.album-card');
  await until(() => document.querySelector('h1')?.innerText === 'Beach day');

  log('Dialogs open as bottom sheets; home screen files are served');
  await click('[data-action=invite]');
  await page.waitForSelector('.dialog');
  const sheet = await page.$eval('.dialog', (d) => {
    const r = d.getBoundingClientRect();
    return [Math.round(r.width), Math.round(innerHeight - r.bottom)];
  });
  assert.deepEqual(sheet, [390, 0]);
  await shot('sheet');
  await page.keyboard.press('Escape');
  await until(() => !document.querySelector('.overlay'));

  log('Log out from account settings, since phones have no side rail');
  await click('.topbar .avatar');
  await click('[data-settings-action=logout]');
  await page.waitForSelector('#get-started, #login', { timeout: 15000 });
  assert.ok(!(await page.$('.bottom-bar')), 'logged out: no album navigation');
  const manifest = await (await fetch(`${base}manifest.webmanifest`)).json();
  assert.equal(manifest.display, 'standalone');
  for (const icon of manifest.icons)
    assert.equal((await fetch(base + icon.src)).headers.get('content-type'), 'image/png');
  console.log('PASS');
} catch (e) {
  process.exitCode = 1;
  await shot('failure').catch(() => {});
  console.log('FAILED at:', step, '\n', e.stack);
} finally {
  console.log('browser errors:', [...new Set(errors)]);
  await browser.close();
  server.kill();
}
