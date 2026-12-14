'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { ConfigStore } = require('../src/config');
const { loadTlsCredentials } = require('../src/cert');
const { createServer } = require('../src/server');

const PUBLIC = path.join(__dirname, '..', 'public');
const MENUBAR = path.join(__dirname, '..', 'macos', 'Resources');
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const read = (name) => fs.readFileSync(path.join(PUBLIC, name));

// width, height and colour type from a PNG's IHDR chunk
function pngInfo(buf) {
  assert.equal(buf.subarray(0, 8).compare(PNG_SIGNATURE), 0, 'is a PNG');
  assert.equal(buf.toString('ascii', 12, 16), 'IHDR');
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), colorType: buf[25] };
}

test('favicon files are valid and the right size', () => {
  const small = pngInfo(read('favicon-32.png'));
  assert.deepEqual([small.width, small.height], [32, 32]);
  const touch = pngInfo(read('apple-touch-icon.png'));
  assert.deepEqual([touch.width, touch.height], [180, 180]);

  const ico = read('favicon.ico');
  assert.deepEqual([ico.readUInt16LE(0), ico.readUInt16LE(2)], [0, 1], 'ICO header (reserved 0, type 1 = icon)');
  const count = ico.readUInt16LE(4);
  assert.equal(count, 3);
  const sizes = [];
  for (let i = 0; i < count; i++) {
    const entry = 6 + i * 16;
    const size = ico[entry] || 256;
    const length = ico.readUInt32LE(entry + 8);
    const offset = ico.readUInt32LE(entry + 12);
    assert.ok(offset + length <= ico.length, 'image lies inside the file');
    const image = pngInfo(ico.subarray(offset, offset + length));
    assert.deepEqual([image.width, image.height], [size, size], `ICO entry ${i} matches its declared size`);
    sizes.push(size);
  }
  assert.deepEqual(sizes, [16, 32, 48]);
});

// pixels of an 8-bit RGBA PNG (the only kind the icon script writes), with the row filters undone
function decodePng(buf) {
  const { width, height, colorType } = pngInfo(buf);
  assert.equal(colorType, 6, 'RGBA');
  assert.equal(buf[24], 8, '8 bits per channel');
  assert.equal(buf[28], 0, 'not interlaced');
  const idat = [];
  for (let offset = 8; offset < buf.length; ) {
    const length = buf.readUInt32BE(offset);
    if (buf.toString('ascii', offset + 4, offset + 8) === 'IDAT') idat.push(buf.subarray(offset + 8, offset + 8 + length));
    offset += 12 + length;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * 4;
  const data = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    for (let x = 0; x < stride; x++) {
      const a = x >= 4 ? data[y * stride + x - 4] : 0;
      const b = y > 0 ? data[(y - 1) * stride + x] : 0;
      const c = x >= 4 && y > 0 ? data[(y - 1) * stride + x - 4] : 0;
      const paeth = () => {
        const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
        return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      };
      const predicted = [0, a, b, (a + b) >> 1, paeth()][filter];
      assert.notEqual(predicted, undefined, `known PNG filter (${filter})`);
      data[y * stride + x] = (raw[y * (stride + 1) + 1 + x] + predicted) & 255;
    }
  }
  return { width, height, data };
}

test('menu bar images are the same line drawing in black and in white, on transparent backgrounds', () => {
  const sizes = {};
  for (const scale of ['', '@2x']) {
    const black = decodePng(fs.readFileSync(path.join(MENUBAR, `menubar-black${scale}.png`)));
    const white = decodePng(fs.readFileSync(path.join(MENUBAR, `menubar-white${scale}.png`)));
    assert.deepEqual([white.width, white.height], [black.width, black.height], `${scale || '1x'}: same size`);
    assert.equal(black.height, scale ? 36 : 18, `${scale || '1x'}: an 18 point tall menu bar icon`);
    let drawn = 0;
    let clear = 0;
    for (let i = 0; i < black.data.length; i += 4) {
      assert.equal(black.data[i + 3], white.data[i + 3], 'the two colours have exactly the same shape');
      if (black.data[i + 3] === 0) { clear++; continue; }
      drawn++;
      assert.deepEqual([...black.data.subarray(i, i + 3)], [0, 0, 0], 'drawn pixels are pure black');
      assert.deepEqual([...white.data.subarray(i, i + 3)], [255, 255, 255], 'drawn pixels are pure white');
    }
    const pixels = drawn + clear;
    assert.ok(drawn > pixels * 0.1, `${scale || '1x'}: something is drawn`);
    assert.ok(clear > pixels * 0.3, `${scale || '1x'}: the background is transparent, not a filled shape`);
    sizes[scale || '1x'] = [black.width, black.height];
  }
  assert.deepEqual(sizes['@2x'], sizes['1x'].map((n) => n * 2), '@2x is exactly twice the 1x');
});

test('every page links the favicon, and the links point at real files', () => {
  const pages = fs.readdirSync(PUBLIC).filter((f) => f.endsWith('.html'));
  assert.ok(pages.length >= 3);
  for (const page of pages) {
    const html = fs.readFileSync(path.join(PUBLIC, page), 'utf8');
    const hrefs = [...html.matchAll(/<link[^>]*rel="(?:icon|apple-touch-icon)"[^>]*href="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(hrefs.sort(), ['/apple-touch-icon.png', '/favicon-32.png', '/favicon.ico'], `${page} icon links`);
    for (const href of hrefs) assert.ok(fs.existsSync(path.join(PUBLIC, href.slice(1))), `${page}: ${href} exists`);
  }
});

function get(port, urlPath) {
  return new Promise((resolve, reject) => {
    https.get({ host: '127.0.0.1', port, path: urlPath, rejectUnauthorized: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    }).on('error', reject);
  });
}

test('the server delivers the icons (binary-exact, cacheable) to visitors who are not signed in', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'monitor-icons-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify({ server: { dataDir: 'data' }, apps: [] }));
  const store = new ConfigStore(file);
  // setup mode (no login yet) is the harshest case: the setup page needs its favicon before anyone can sign in
  const srv = createServer({ store, user: null, setupToken: 'tok', tls: loadTlsCredentials(store.config.server.tls, store.config.server.dataDir) });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  const { port } = srv.address();

  const expected = [
    ['/favicon.ico', 'favicon.ico', 'image/x-icon'],
    ['/favicon-32.png', 'favicon-32.png', 'image/png'],
    ['/apple-touch-icon.png', 'apple-touch-icon.png', 'image/png'],
  ];
  for (const [url, name, type] of expected) {
    const res = await get(port, url);
    assert.equal(res.status, 200, url);
    assert.equal(res.headers['content-type'], type, url);
    assert.equal(res.body.compare(read(name)), 0, `${url} is served byte for byte`);
    assert.match(res.headers['cache-control'], /public, max-age=\d+/, `${url} is cacheable`);
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
  }
  // pages stay uncached (they carry per-session state); only the icons are cacheable
  assert.equal((await get(port, '/setup')).headers['cache-control'], 'no-store');
});
