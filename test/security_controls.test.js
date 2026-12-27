'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const sharp = require('sharp');
const server = require('../server');

test('every registered rate-limit route has a positive cap', () => {
  const root = path.join(__dirname, '..');
  // Route modules are registered by server.js as well as the entry point.
  const files = [root, path.join(root, 'routes')].flatMap(directory =>
    fs.readdirSync(directory).filter(name => name.endsWith('.js'))
      .map(name => path.join(directory, name))
  );
  const routes = new Set();
  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8');
    for (const match of source.matchAll(/rateLimit\('([^']+)'\)/g)) routes.add(match[1]);
  }
  assert.ok(routes.size > 10, 'route search found too few guards');
  for (const route of routes) {
    assert.ok(Number.isSafeInteger(server._rateLimits[route]) &&
      server._rateLimits[route] > 0, `missing rate limit for ${route}`);
  }
});

test('scan image decoding rejects a fake JPEG label', async () => {
  await assert.rejects(server._prepareImage(Buffer.from('not an image')));
});

test('scan image is re-encoded without EXIF metadata', async () => {
  const original = await sharp({
    create: { width: 3, height: 2, channels: 3, background: '#ff0000' },
  }).withMetadata({ orientation: 6 }).jpeg().toBuffer();
  assert.ok((await sharp(original).metadata()).exif);
  const sanitized = await server._prepareImage(original);
  const metadata = await sharp(sanitized).metadata();
  assert.equal(metadata.format, 'jpeg');
  assert.equal(metadata.exif, undefined);
  assert.equal(metadata.orientation, undefined);
});
