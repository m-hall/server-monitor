import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AppIcons, bundleOfPath, words } from '../src/appicons.ts';
import { AppManager } from '../src/apps.ts';
import { ConfigStore } from '../src/config.ts';
import { ProcessTable } from '../src/procs.ts';
import { DISK_SYMBOLS, SYMBOLS } from '../public/symbols.ts';
import type { Proc } from '../src/procs.ts';

// A folder of empty apps (just enough of a bundle to be taken for one) to look in.
function appsFolder(t: { after(fn: () => void): void }, ...names: string[]) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'monitor-apps-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const name of names) {
    fs.mkdirSync(path.join(dir, `${name}.app`, 'Contents'), { recursive: true });
    fs.writeFileSync(path.join(dir, `${name}.app`, 'Contents', 'Info.plist'), '');
  }
  return dir;
}

test('the app a program belongs to is the outermost .app in its path', () => {
  assert.equal(bundleOfPath('/Applications/Plex.app/Contents/MacOS/Plex'), '/Applications/Plex.app');
  assert.equal(bundleOfPath('/Applications/Plex Media Server.app/Contents/MacOS/Plex Media Server'), '/Applications/Plex Media Server.app');
  assert.equal(bundleOfPath('/Applications/Zen.app/Contents/MacOS/zen'), '/Applications/Zen.app');
  assert.equal(bundleOfPath('/Applications/Zen.app/Contents/Frameworks/Zen Helper.app/Contents/MacOS/Zen Helper'), '/Applications/Zen.app');
  assert.equal(bundleOfPath('/Applications/Plex.app'), '/Applications/Plex.app');
  assert.equal(bundleOfPath('/usr/local/bin/node'), null);
  assert.equal(bundleOfPath('/opt/my.application/bin/run'), null);
  assert.equal(bundleOfPath('Plex.app/Contents/MacOS/Plex'), null, 'not an absolute path');
});

test('a start command is split into words as a shell would', () => {
  assert.deepEqual(words(`open -a 'Plex Media Server'`), ['open', '-a', 'Plex Media Server']);
  assert.deepEqual(words('open -a "Visual Studio Code" && echo done'), ['open', '-a', 'Visual Studio Code', '&&', 'echo', 'done']);
  assert.deepEqual(words('open /Applications/Plex\\ Media\\ Server.app'), ['open', '/Applications/Plex Media Server.app']);
});

test('finds the app from a running process, then from the start command, then from the process name', (t) => {
  const folder = appsFolder(t, 'Plex Media Server', 'Other');
  const icons = new AppIcons({ folders: [folder] });
  const matcher = { name: 'Other' };

  // a running process wins, even over a start command that points elsewhere
  assert.equal(
    icons.bundleFor({ programs: ['/usr/bin/x', '/Applications/Running.app/Contents/MacOS/Running'], matcher, start: `open -a 'Plex Media Server'` }),
    '/Applications/Running.app',
  );
  // `open -a` looks in the app folders, by name, with or without ".app"
  assert.equal(icons.bundleFor({ programs: [], matcher: null, start: `open -a 'Plex Media Server'` }), path.join(folder, 'Plex Media Server.app'));
  assert.equal(icons.bundleFor({ programs: [], matcher: null, start: `cd ~ && open -a "Other.app"` }), path.join(folder, 'Other.app'));
  // so does a path, if the app is there
  assert.equal(icons.bundleFor({ programs: [], matcher: null, start: `open '${folder}/Other.app'` }), path.join(folder, 'Other.app'));
  assert.equal(icons.bundleFor({ programs: [], matcher: null, start: `open '${folder}/Missing.app'` }), null);
  // with nothing else to go on, an installed app named like the process
  assert.equal(icons.bundleFor({ programs: [], matcher, start: undefined }), path.join(folder, 'Other.app'));
});

test('a service that is no app has no icon', (t) => {
  const icons = new AppIcons({ folders: [appsFolder(t, 'Plex')] });
  assert.equal(icons.bundleFor({ programs: ['/opt/homebrew/bin/postgres'], matcher: { name: 'postgres' }, start: 'brew services start postgresql' }), null);
  assert.equal(icons.bundleFor({ programs: [], matcher: { pattern: 'npm start' }, start: 'cd ~/app && nohup npm start' }), null);
  assert.equal(icons.bundleFor({ programs: [], matcher: null, start: null }), null);
  // a name is looked up, never used as a path
  assert.equal(icons.installed('../Plex'), null);
  assert.equal(icons.installed(''), null);
});

test('the manager reports a service\'s icon, from its processes when it has them', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'monitor-cfg-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify({
    apps: [
      { id: 'gui', name: 'Gui', check: { type: 'process', name: 'Gui' } },
      { id: 'cli', name: 'Cli', check: { type: 'process', name: 'cli' } },
    ],
  }));
  const proc = (pid: number, name: string, program: string) => ({ pid, name, path: program, flags: [], cpu: 0, rssKb: 0, etime: '', started: '', stat: 'S' }) as unknown as Proc;
  const procs = {
    matching: async (m: { name?: string }) => (m.name === 'Gui' ? [proc(1, 'Gui', '/Applications/Gui.app/Contents/MacOS/Gui')] : [proc(2, 'cli', '/usr/bin/cli')]),
  } as unknown as ProcessTable;
  const manager = new AppManager(new ConfigStore(file), procs, dir, new AppIcons({ folders: [] }));
  const status = await manager.status();
  assert.deepEqual(status.map((a) => [a.id, a.icon]), [['gui', true], ['cli', false]]);
  assert.equal(await manager.iconOf('cli'), null);
  assert.equal(await manager.iconOf('missing'), null);
});

// What the Mac itself draws: only here can that be checked.
test('draws the icon of a real app as a PNG', { skip: process.platform !== 'darwin' || !fs.existsSync('/System/Applications/Calculator.app') }, async () => {
  const png = await new AppIcons().png('/System/Applications/Calculator.app');
  assert.ok(png, 'drew something');
  assert.equal(png.subarray(1, 4).toString('ascii'), 'PNG');
  assert.equal(png.readUInt32BE(16), 128, 'width');
  assert.equal(png.readUInt32BE(20), 128, 'height');
  assert.equal(await new AppIcons().png('/Applications/Does Not Exist.app'), null);
});

test('a symbol is kept in the file only when one is chosen, and must be one that exists', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'monitor-symbol-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'config.json');
  const store = new ConfigStore(file);
  const app = { id: 'a', name: 'Alpha', check: { type: 'port', port: 80 } };
  assert.equal('symbol' in store.upsert('a', app), false);
  assert.equal(store.apps[0].symbol, null); // not chosen: the app's own icon, if it has one
  assert.equal('symbol' in store.upsert('a', { ...app, symbol: '' }), false);
  assert.equal(store.upsert('a', { ...app, symbol: 'database' }).symbol, 'database');
  assert.equal(new ConfigStore(file).apps[0].symbol, 'database'); // survives a reload
  assert.equal('symbol' in store.upsert('a', app), false); // choosing "Auto" again clears it
  assert.throws(() => store.upsert('a', { ...app, symbol: 'nope' }), /symbol must be one of/);
  assert.throws(() => store.upsert('a', { ...app, symbol: 'constructor' }), /symbol must be one of/);
  assert.throws(() => store.upsert('a', { ...app, symbol: 5 }), /symbol must be one of/);
});

test('every symbol has a name and something to draw', () => {
  for (const [id, symbol] of [...Object.entries(SYMBOLS), ...Object.entries(DISK_SYMBOLS)]) {
    assert.match(id, /^[a-z]+$/);
    assert.ok(symbol.label, `${id} has a label`);
    assert.ok(symbol.paths.length > 0 && symbol.paths.every((d) => /^M[\d .,a-zA-Z-]+$/.test(d)), `${id} has path data`);
  }
  for (const set of [SYMBOLS, DISK_SYMBOLS]) {
    assert.equal(new Set(Object.values(set).map((s) => s.label)).size, Object.keys(set).length, 'no two share a label');
  }
});
