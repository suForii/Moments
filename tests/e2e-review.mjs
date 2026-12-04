// Possible matches in Chrome: node tests/e2e-review.mjs <folder with f12.jpg and f47.jpg>
// The cutoffs are moved so every face lands in the "possible match" zone.
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import puppeteer from 'puppeteer-core';

const dir = process.argv[2],
  base = 'http://localhost:8947/';
const server = spawn('node', ['tools/dev-server.mjs'], {
  env: { ...process.env, PORT: '8947', MATCH_DISTANCE: '0.000001', SUGGEST_DISTANCE: '1.9' },
  stdio: ['ignore', 'pipe', 'inherit'],
});
await new Promise((r) => server.stdout.once('data', r));
const browser = await puppeteer.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  args: ['--enable-unsafe-swiftshader'],
  protocolTimeout: 300000,
});
const errors = [];
let step = '';
const log = (s) => console.log('-', (step = s));
async function user(name) {
  const page = await (await browser.createBrowserContext()).newPage();
  await page.setViewport({ width: 1280, height: 900 });
  page.on('pageerror', (e) => errors.push(`${name}: ${e.message}`));
  page.on('console', (m) => m.type() === 'error' && errors.push(`${name}: ${m.text()}`));
  return page;
}
const click = async (p, s) => {
  await p.waitForSelector(s, { timeout: 15000 });
  await p.$eval(s, (el) => el.click());
};
const type = async (p, s, v) => {
  await p.waitForSelector(s, { timeout: 15000 });
  await p.type(s, v);
};
const text = (p, s = 'body') => p.$eval(s, (el) => el.innerText);
const until = (p, fn, ...args) => p.waitForFunction(fn, { timeout: 90000, polling: 300 }, ...args);
async function signup(p, name) {
  await click(p, '#get-started');
  await type(p, '[name=name]', name);
  await type(p, '[name=email]', `${name.toLowerCase()}@example.test`);
  await type(p, '[name=password]', 'local-test-only');
  await click(p, '#auth-form .primary');
}
// A slightly different picture of the same face, so selfies and uploads are not identical.
async function variant(p, file, out, filter) {
  const src = 'data:image/jpeg;base64,' + readFileSync(`${dir}/${file}`).toString('base64');
  const url = await p.evaluate(
    async (src, filter) => {
      const img = new Image();
      img.src = src;
      await img.decode();
      const c = document.createElement('canvas');
      c.width = c.height = 900;
      const x = c.getContext('2d');
      x.fillStyle = '#777';
      x.fillRect(0, 0, 900, 900);
      x.filter = filter;
      x.drawImage(img, 170, 170, 560, 560);
      return c.toDataURL('image/jpeg', 0.9);
    },
    src,
    filter,
  );
  writeFileSync(`${dir}/${out}`, Buffer.from(url.split(',')[1], 'base64'));
  return `${dir}/${out}`;
}

try {
  const ann = await user('Ann'),
    bob = await user('Bob');
  log('Ann creates an album; Bob joins and adds selfies');
  await ann.goto(base);
  await signup(ann, 'Ann');
  await click(ann, '#match-uploads');
  await click(ann, '#privacy-save');
  await until(ann, () => !document.querySelector('.overlay'));
  await click(ann, '[data-action=create]');
  await type(ann, '#create-form [name=name]', 'Review party');
  await type(ann, '#create-form [name=location]', 'Ithaca');
  await click(ann, '#create-form .primary');
  await until(ann, () => document.querySelector('h1')?.innerText === 'Review party');
  await click(ann, '[data-action=invite]');
  await ann.waitForSelector('.invite-code');
  const code = (await text(ann, '.invite-code')).trim();
  await ann.keyboard.press('Escape');

  await bob.goto(`${base}?join=${code}`);
  await signup(bob, 'Bob');
  await click(bob, '#use-face');
  await click(bob, '#privacy-save');
  await bob.waitForSelector('.enrollment-preview');
  const phoneUrl = await bob.$eval('.enrollment-preview', (a) => a.href);
  const phone = await user('Phone');
  await phone.setRequestInterception(true);
  phone.on('request', (r) =>
    r.url().endsWith('/angles.js')
      ? r.respond({
          contentType: 'text/javascript',
          body: 'export const angleProblem = () => null;',
        })
      : r.continue(),
  );
  await phone.goto(phoneUrl);
  await (
    await phone.$('#upload')
  ).uploadFile(
    await variant(phone, 'f12.jpg', 'r1.jpg', 'none'),
    await variant(phone, 'f12.jpg', 'r2.jpg', 'brightness(1.1)'),
    await variant(phone, 'f12.jpg', 'r3.jpg', 'contrast(0.92)'),
  );
  await until(phone, () => !document.querySelector('#complete').disabled);
  await click(phone, '#complete');
  await until(phone, () => !document.querySelector('#done').hidden);
  await until(bob, () => !document.querySelector('#selfie-next').disabled);
  await click(bob, '#selfie-next');
  await click(bob, '#accept-invite');
  await until(bob, () => document.querySelector('h1')?.innerText === 'Review party');

  log('Ann uploads Bob and a stranger; both are held as possible matches, nothing is sent');
  await (
    await ann.$('#upload')
  ).uploadFile(
    await variant(ann, 'f12.jpg', 'u-bob.jpg', 'brightness(0.9)'),
    await variant(ann, 'f47.jpg', 'u-other.jpg', 'none'),
  );
  await until(ann, () => document.querySelectorAll('.photo-tag.review').length === 2);
  assert.match(await text(ann, '.review-banner'), /2 possible matches need your OK/);
  await bob.reload();
  await click(bob, '.album-card'); // people land on the albums home
  await until(bob, () => document.querySelector('.tabs'));
  await click(bob, '[data-tab=ofme]');
  assert.equal((await bob.$$('.photo')).length, 0, 'Bob sees nothing before Ann answers');

  log('Ann answers: yes for the photo of Bob, no for the stranger');
  await click(ann, '[data-action=review-matches]');
  const answers = [];
  for (let i = 0; i < 2; i++) {
    await until(
      ann,
      (n) => document.querySelector('.review-dialog .eyebrow')?.innerText.includes(`${n} OF 2`),
      i + 1,
    );
    await until(ann, () => document.querySelector('#review-image')?.naturalWidth > 0);
    assert.match(await text(ann, '.review-dialog h2'), /Is this Bob\?/);
    assert.ok(await ann.$('#review-face'), 'the face is shown enlarged');
    const name = await ann.$eval('#review-image', (i) => i.alt);
    if (i === 0) await ann.screenshot({ path: `${dir}/review.png` });
    const yes = name === 'u-bob.jpg';
    answers.push([name, yes]);
    await click(ann, yes ? '#review-yes' : '#review-no');
    await until(
      ann,
      (prev) =>
        document.querySelector('#review-image')?.alt !== prev ||
        !document.querySelector('.overlay'),
      name,
    );
  }
  assert.deepEqual(answers.map(([n]) => n).sort(), ['u-bob.jpg', 'u-other.jpg']);
  await until(
    ann,
    () => !document.querySelector('.overlay') && !document.querySelector('.review-banner'),
  );

  await bob.reload();
  await click(bob, '.album-card'); // people land on the albums home
  await until(bob, () => document.querySelector('.tabs'));
  await click(bob, '[data-tab=ofme]');
  await until(bob, () => document.querySelector('.photo img')?.naturalWidth > 0);
  assert.equal((await bob.$$('.photo')).length, 1);
  assert.match(await text(bob, '#photos'), /u-bob/);

  log('A re-check does not ask again or undo the answers');
  await ann.reload();
  await click(ann, '.album-card'); // people land on the albums home
  await until(ann, () => document.querySelectorAll('.photo[data-photo] img').length === 2);
  await new Promise((r) => setTimeout(r, 3000));
  assert.equal((await ann.$$('.photo-tag.review')).length, 0);
  assert.equal((await ann.$$('.review-banner')).length, 0);
  console.log('PASS');
} catch (e) {
  process.exitCode = 1;
  console.log('FAILED at:', step, '\n', e.stack);
} finally {
  console.log('browser errors:', [...new Set(errors)]);
  await browser.close();
  server.kill();
}
