import { DISK_SYMBOLS, SYMBOLS } from './symbols.js';
import type { SymbolDrawing } from './symbols.js';
import type { AppStatus, Dashboard, DiskDriveStatus, Health, StatusSummary, SystemStats, UpdateStatus, DiskVolume, Features, SpaceLevel, Matcher, Polling, ProcessRow, ProcessSummary, StoredApp } from '../src/api.ts';

const DEFAULT_POLL_MS = 5000; // until the server says otherwise (Settings)
// Every element looked up here is in index.html; say what kind it is where it matters (a dialog, a form, an input).
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

type Tab = 'dashboard' | 'services' | 'processes' | 'disks';

// An error from api(): `status` is the HTTP status, absent when the server could not be reached at all.
type ApiError = Error & { status?: number };

const state: {
  csrf: string | null;
  features: Features;
  update: UpdateStatus | null; // null: this server doesn't look for updates (or hasn't said yet)
  tab: Tab;
  dashboard: Dashboard | null;
  history: { sampledAt: number; cpu: number[]; netIn: number[]; netOut: number[] }; // the last readings, for the little graphs
  apps: AppStatus[];
  rawApps: Map<string, StoredApp>; // id -> stored definition, for the editor
  procs: ProcessRow[];
  disks: DiskDriveStatus[];
  disksRefresh: { at: number; everyMs: number } | null; // when the whole list was last read, and how often it is read again
  editingId: string | null;
  detailsId: string | null;
  pollMs: number;
} = {
  csrf: null,
  features: { killScope: 'any', canEdit: true, updates: false },
  update: null,
  tab: 'dashboard',
  dashboard: null,
  history: { sampledAt: 0, cpu: [], netIn: [], netOut: [] },
  apps: [],
  rawApps: new Map(),
  procs: [],
  disks: [],
  disksRefresh: null,
  editingId: null,
  detailsId: null,
  pollMs: DEFAULT_POLL_MS,
};
let timer: ReturnType<typeof setTimeout> | undefined;

// ---------- helpers ----------

async function api(path: string, { method = 'GET', body }: { method?: string; body?: unknown } = {}): Promise<any> {
  const headers: Record<string, string> = {};
  if (method !== 'GET') {
    headers['Content-Type'] = 'application/json';
    if (state.csrf) headers['X-CSRF-Token'] = state.csrf;
  }
  const res = await fetch(path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: 'same-origin',
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== '/api/login') showLogin();
  if (!res.ok) throw Object.assign(new Error(data.error || `Request failed (${res.status})`), { status: res.status }) as ApiError;
  return data;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(label: string, className: string, onClick: () => void): HTMLButtonElement {
  const b = el('button', className, label);
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
}

// ---------- icon buttons and tooltips ----------

const ICONS: Record<string, string[]> = {
  start: ['M8 5v14l11-7z'],
  quit: ['M12 3v9', 'M6.3 6.3a8 8 0 1 0 11.4 0'],
  forceQuit: ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z', 'M9 9l6 6', 'M15 9l-6 6'],
  details: ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z', 'M12 11v5', 'M12 8h.01'],
  edit: ['M12 20h9', 'M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z'],
  refresh: ['M20 12a8 8 0 1 1-2.3-5.7', 'M20 4v5h-5'],
};

function icon(name: string): SVGSVGElement {
  return outline(ICONS[name]);
}

function outline(paths: string[]): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  for (const d of paths) {
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}

// A button that shows only an icon; its name is the tooltip and the accessible label.
function iconButton(name: string, label: string, className: string, onClick: () => void): HTMLButtonElement {
  const b = button('', `icon small ${className}`.trim(), onClick);
  b.append(icon(name));
  b.dataset.tip = label;
  b.setAttribute('aria-label', label);
  return b;
}

// One tooltip for the whole page: below the element unless there isn't room, then above it.
const tip = el('div', 'tooltip');
tip.setAttribute('role', 'tooltip');
tip.hidden = true;
document.body.append(tip);
let tipTarget: HTMLElement | null = null;

function showTip(target: HTMLElement): void {
  tipTarget = target;
  tip.textContent = target.dataset.tip || '';
  tip.hidden = false;
  const r = target.getBoundingClientRect();
  const t = tip.getBoundingClientRect();
  const gap = 6;
  const margin = 8;
  let top = r.bottom + gap;
  if (top + t.height > window.innerHeight - margin) top = r.top - gap - t.height;
  const left = Math.min(Math.max(r.left + r.width / 2 - t.width / 2, margin), window.innerWidth - t.width - margin);
  tip.style.top = `${Math.max(top, margin)}px`;
  tip.style.left = `${left}px`;
}

function hideTip(): void {
  tipTarget = null;
  tip.hidden = true;
}

const tipOwner = (e: Event): HTMLElement | null => (e.target instanceof Element ? e.target.closest<HTMLElement>('[data-tip]') : null);
document.addEventListener('mouseover', (e) => { const t = tipOwner(e); if (t) showTip(t); });
document.addEventListener('mouseout', (e) => { if (tipOwner(e)) hideTip(); });
document.addEventListener('focusin', (e) => { const t = tipOwner(e); if (t && t.matches(':focus-visible')) showTip(t); });
document.addEventListener('focusout', () => hideTip());
document.addEventListener('pointerdown', () => hideTip());
document.addEventListener('scroll', () => hideTip(), true);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') hideTip(); });

function banner(message?: string): void {
  $('banner').textContent = message || '';
  $('banner').hidden = !message;
}

// Decimal units, as Finder and the drive's label count them.
function formatBytes(bytes: number): string {
  const units = ['bytes', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let n = bytes;
  let i = 0;
  while (n >= 1000 && i < units.length - 1) { n /= 1000; i += 1; }
  return i === 0 ? `${n} bytes` : `${n >= 100 ? Math.round(n) : n.toFixed(1)} ${units[i]}`;
}

function formatMem(kb: number): string {
  if (kb >= 1024 * 1024) return `${(kb / 1024 / 1024).toFixed(1)} GB`;
  return `${Math.round(kb / 1024)} MB`;
}

// ps etime: [[dd-]hh:]mm:ss
function formatUptime(etime: string): string {
  const m = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/.exec(etime);
  if (!m) return etime;
  const [d, h, min, s] = [m[1] || 0, m[2] || 0, m[3], m[4]].map(Number);
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${min}m`;
  if (min) return `${min}m ${s}s`;
  return `${s}s`;
}

function stateLabel(p: Pick<ProcessSummary, 'flags' | 'stat'>): string {
  if (p.flags.length) return p.flags.join(', ');
  const c = p.stat[0];
  return ({ R: 'running', S: 'sleeping', I: 'idle' } as Record<string, string>)[c] || p.stat;
}

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

function slugify(name: string): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  return slug || 'service';
}

function uniqueId(base: string): string {
  const taken = new Set(state.apps.map((a) => a.id));
  if (!taken.has(base)) return base;
  let i = 2;
  while (taken.has(`${base}-${i}`)) i += 1;
  return `${base}-${i}`;
}

// ---------- views ----------

function showLogin() {
  clearTimeout(timer);
  state.csrf = null;
  $('dashboard').hidden = true;
  $('login').hidden = false;
  ($<HTMLFormElement>('login-form').elements.namedItem('password') as HTMLInputElement).value = '';
  if ($<HTMLDialogElement>('editor').open) $<HTMLDialogElement>('editor').close();
  if ($<HTMLDialogElement>('details-dialog').open) $<HTMLDialogElement>('details-dialog').close();
  if ($<HTMLDialogElement>('update-dialog').open) $<HTMLDialogElement>('update-dialog').close();
}

// Whether the Dashboard tab opens with the status summary. A per-browser choice, so it lives here and not in the config.
const SUMMARY_KEY = 'showSummary';
function summaryShown(): boolean {
  try {
    return localStorage.getItem(SUMMARY_KEY) !== 'false'; // shown unless it was turned off
  } catch {
    return true; // storage blocked: the default
  }
}
function showSummary(shown: boolean): void {
  try {
    localStorage.setItem(SUMMARY_KEY, String(shown));
  } catch {
    // not remembered, but it still applies until the page is reloaded
  }
  $('status-hero').hidden = !shown;
}

function showDashboard() {
  $('login').hidden = true;
  $('dashboard').hidden = false;
  $('add-service').hidden = !state.features.canEdit;
  $('settings').hidden = !state.features.canEdit;
  $('updates').hidden = !state.features.updates;
  $('status-hero').hidden = !summaryShown();
  renderUpdates();
  selectTab(state.tab);
}

function selectTab(tab: Tab): void {
  state.tab = tab;
  for (const name of ['dashboard', 'services', 'processes', 'disks'] as const) {
    $(`view-${name}`).hidden = name !== tab;
    $(`tab-${name}`).setAttribute('aria-selected', String(name === tab));
  }
  refresh();
}

async function refresh(): Promise<void> {
  clearTimeout(timer);
  try {
    if (state.tab === 'dashboard') {
      const data: Dashboard = await api('/api/dashboard');
      state.dashboard = data;
      if (!installWatch) setUpdate(data.update);
      if (data.pollSeconds) state.pollMs = data.pollSeconds * 1000;
      remember(data.system);
      renderDashboard();
    } else if (state.tab === 'services') {
      const [{ apps, pollSeconds, update }, config] = await Promise.all([api('/api/apps'), api('/api/config')]);
      state.apps = apps;
      if (!installWatch) setUpdate(update);
      if (pollSeconds) state.pollMs = pollSeconds * 1000; // changed in Settings, here or on another device
      state.rawApps = new Map((config.apps as StoredApp[]).map((a) => [a.id, a]));
      renderServices();
    } else if (state.tab === 'disks') {
      setDisks(await api('/api/disks'));
      renderDisks();
    } else {
      state.procs = (await api(`/api/processes${$<HTMLInputElement>('proc-mine').checked ? '' : '?all=1'}`)).processes;
      renderProcesses();
    }
    $('updated').textContent = `Updated ${new Date().toLocaleTimeString()}`;
    banner('');
  } catch (err) {
    const { status, message } = err as ApiError;
    if (status !== 401) banner(status ? message : `Cannot reach the server: ${message}`);
  }
  if (!$('dashboard').hidden && !installWatch) timer = setTimeout(refresh, state.pollMs); // an install being followed does its own asking
}

// ---------- dashboard ----------

// The machine's numbers, and everything that counts toward the status (the colour of the menu bar icon). The little
// graphs are the last readings this page has seen, so they start empty and fill as it polls.

const HISTORY_LENGTH = 60;
const SVG_NS = 'http://www.w3.org/2000/svg';

function remember(system: SystemStats): void {
  const h = state.history;
  if (h.sampledAt === system.sampledAt) return; // the server hands the same reading to everyone asking within a second
  h.sampledAt = system.sampledAt;
  const add = (list: number[], value: number) => {
    list.push(value);
    if (list.length > HISTORY_LENGTH) list.shift();
  };
  add(h.cpu, system.cpu.usedPercent);
  add(h.netIn, system.network?.inBytesPerSecond ?? 0);
  add(h.netOut, system.network?.outBytesPerSecond ?? 0);
}

function formatRate(bytesPerSecond: number): string {
  return bytesPerSecond < 1000 ? `${Math.round(bytesPerSecond)} B/s` : `${formatBytes(bytesPerSecond)}/s`;
}

function formatDuration(seconds: number): string {
  const [d, h, m] = [Math.floor(seconds / 86400), Math.floor(seconds / 3600) % 24, Math.floor(seconds / 60) % 60];
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${m}m`;
  return `${m}m`;
}

const pct = (n: number) => `${Math.round(n)}%`;

// A bar for one amount against its limit. The fill turns orange from three quarters and red from nine tenths.
function gauge(fraction: number, label: string): HTMLDivElement {
  const f = Math.min(1, Math.max(0, fraction));
  const box = el('div', `gauge ${f >= 0.9 ? 'high' : f >= 0.75 ? 'mid' : ''}`.trim());
  box.setAttribute('role', 'meter');
  box.setAttribute('aria-label', label);
  box.setAttribute('aria-valuemin', '0');
  box.setAttribute('aria-valuemax', '100');
  box.setAttribute('aria-valuenow', String(Math.round(f * 100)));
  const fill = el('span');
  fill.style.width = `${f * 100}%`; // set from script: the page's content security policy forbids style attributes
  box.append(fill);
  return box;
}

// A line of the last readings, newest at the right edge. `max` is what the top of the graph stands for.
function sparkline(lines: { values: number[]; className: string }[], max: number, label: string): SVGSVGElement {
  const [width, height] = [120, 32];
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
  svg.setAttribute('preserveAspectRatio', 'none');
  svg.setAttribute('class', 'spark');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', label);
  const title = document.createElementNS(SVG_NS, 'title');
  title.textContent = label;
  svg.append(title);
  const base = document.createElementNS(SVG_NS, 'line');
  for (const [name, value] of [['x1', 0], ['x2', width], ['y1', height - 1], ['y2', height - 1]] as const) base.setAttribute(name, String(value));
  base.setAttribute('class', 'spark-base');
  svg.append(base);
  const step = width / (HISTORY_LENGTH - 1);
  for (const { values, className } of lines) {
    if (values.length < 2) continue;
    const left = width - (values.length - 1) * step;
    const points = values.map((v, i) => `${(left + i * step).toFixed(1)},${(height - 3 - Math.min(1, v / max) * (height - 6)).toFixed(1)}`);
    const line = document.createElementNS(SVG_NS, 'polyline');
    line.setAttribute('points', points.join(' '));
    line.setAttribute('class', `spark-line ${className}`);
    svg.append(line);
  }
  return svg;
}

function statTile(label: string, value: string, ...rest: (Node | string)[]): HTMLDivElement {
  const tile = el('div', 'card stat');
  tile.append(el('div', 'stat-label', label), el('div', 'stat-value', value), ...rest.map((r) => (typeof r === 'string' ? el('div', 'sub', r) : r)));
  return tile;
}

function cpuTile(s: SystemStats): HTMLDivElement {
  const { usedPercent, userPercent, systemPercent } = s.cpu;
  const peak = Math.max(0, ...state.history.cpu);
  return statTile(
    'CPU', pct(usedPercent),
    `${pct(userPercent)} programs · ${pct(systemPercent)} system · ${s.cores} cores`,
    gauge(usedPercent / 100, 'CPU in use'),
    sparkline([{ values: state.history.cpu, className: 'in' }], 100, `CPU use over the last ${state.history.cpu.length} readings: now ${pct(usedPercent)}, highest ${pct(peak)}`),
  );
}

function memoryTile(s: SystemStats): HTMLDivElement {
  const m = s.memory;
  const parts = [
    ['App', m.appBytes, 'seg-1'], ['Wired', m.wiredBytes, 'seg-2'], ['Compressed', m.compressedBytes, 'seg-3'],
  ] as const;
  const swap = m.swapUsedBytes !== null && m.swapTotalBytes !== null
    ? `Swap: ${formatBytes(m.swapUsedBytes)} of ${formatBytes(m.swapTotalBytes)}`
    : null;
  const extras: Node[] = [];
  if (parts.every(([, bytes]) => bytes !== null)) {
    // thin segmented bar, with the figures in a legend under it
    const bar = el('div', 'gauge segments');
    bar.setAttribute('role', 'img');
    bar.setAttribute('aria-label', `${formatBytes(m.usedBytes)} of ${formatBytes(m.totalBytes)} in use: ${parts.map(([name, bytes]) => `${name} ${formatBytes(bytes!)}`).join(', ')}`);
    const legend = el('ul', 'legend');
    for (const [name, bytes, className] of parts) {
      const part = el('span', className);
      part.style.width = `${(bytes! / m.totalBytes) * 100}%`;
      bar.append(part);
      const item = el('li');
      item.append(el('span', `swatch ${className}`), `${name} ${formatBytes(bytes!)}`);
      legend.append(item);
    }
    extras.push(bar, legend);
    if (m.cachedBytes !== null) extras.push(el('div', 'sub', `${formatBytes(m.cachedBytes)} more is cached files, which are given back when something needs the space.`));
  } else {
    extras.push(gauge(m.usedBytes / m.totalBytes, 'Memory in use'));
  }
  if (swap) extras.push(el('div', 'sub', swap));
  return statTile('Memory', formatBytes(m.usedBytes), `of ${formatBytes(m.totalBytes)} (${pct((m.usedBytes / m.totalBytes) * 100)})`, ...extras);
}

function networkTile(s: SystemStats): HTMLDivElement {
  const n = s.network;
  if (!n) return statTile('Network', '—', 'The network counters could not be read.');
  const rate = (name: string, bytes: number) => {
    const row = el('div', 'rate');
    row.append(el('span', 'sub', name), el('span', 'stat-value small', formatRate(bytes)));
    return row;
  };
  const { netIn, netOut } = state.history;
  const max = Math.max(10_000, ...netIn, ...netOut);
  const tile = el('div', 'card stat');
  tile.append(
    el('div', 'stat-label', 'Network'),
    rate('Down', n.inBytesPerSecond),
    rate('Up', n.outBytesPerSecond),
    sparkline(
      [{ values: netIn, className: 'in' }, { values: netOut, className: 'out' }], max,
      `Network speed over the last ${netIn.length} readings: down ${formatRate(n.inBytesPerSecond)}, up ${formatRate(n.outBytesPerSecond)}, busiest ${formatRate(max)}`,
    ),
    el('div', 'sub', `Since the Mac started: ${formatBytes(n.inTotalBytes)} down, ${formatBytes(n.outTotalBytes)} up`),
  );
  return tile;
}

function loadTile(s: SystemStats): HTMLDivElement {
  const [one, five, fifteen] = s.loadAverage;
  return statTile(
    'Load average', one.toFixed(2),
    `${five.toFixed(2)} over 5 min · ${fifteen.toFixed(2)} over 15 min`,
    gauge(one / s.cores, 'Load against the number of cores'),
    `${s.cores} cores: a load of ${s.cores} keeps all of them busy.`,
  );
}

function uptimeTile(s: SystemStats): HTMLDivElement {
  const count = s.processCount === null ? '' : `${s.processCount} processes running`;
  return statTile('Uptime', formatDuration(s.uptimeSeconds), `Up since ${when(Date.now() - s.uptimeSeconds * 1000)}`, ...(count ? [count] : []));
}

const HEALTH_TITLES: Record<Health, string> = {
  ok: 'Everything is fine', // the same words as the iOS app's (Health.label)
  warning: 'Needs a look',
  problem: 'Has a problem',
  unknown: 'Status unknown',
  none: 'Nothing to report',
};

function renderHero(status: StatusSummary): void {
  const hero = $('status-hero');
  hero.className = `card hero ${status.health}`;
  const text = el('div', 'hero-text');
  text.append(el('div', 'hero-title', HEALTH_TITLES[status.health]), el('div', 'sub', status.headline));
  hero.replaceChildren(el('span', 'dot'), text);
}

// How the tiles are ordered: the worst first (the red ones: offline or stormy), then the amber (starting, unresponsive or
// cloudy), then what isn't known, and last the green (online or sunny).
const TIER: Record<string, number> = {
  offline: 0, stormy: 0,
  starting: 1, unresponsive: 1, cloudy: 1,
  unknown: 2,
  online: 3, sunny: 3,
};

function renderCounted(status: StatusSummary): void {
  const box = $('counted');
  // A service's name or a drive's nickname, in a tile whose border is the status colour. A name too long for its tile is cut
  // short by the style sheet (with "..."); the whole of it and the details are in the tooltip.
  const tiles: { tier: number; disk: boolean; label: string; row: HTMLElement }[] = [];
  for (const s of status.services) {
    const row = el('div', `counted-row ${s.status}`);
    row.title = `${s.name}: ${s.detail}`;
    const head = el('div', 'counted-head');
    const picture = serviceIcon(s);
    if (picture) head.append(picture);
    head.append(el('div', 'name', s.name));
    // The foot is the same height whatever is in it, so a service's tile is as tall as a drive's.
    const foot = el('div', 'counted-foot');
    if (s.ports.length) {
      const ports = s.ports.map((p) => `:${p}`).join(' ');
      foot.append(el('div', 'sub', ports));
      row.title += ` (${s.ports.length === 1 ? 'port' : 'ports'} ${s.ports.join(', ')})`;
    }
    row.append(head, foot);
    tiles.push({ tier: TIER[s.status] ?? 2, disk: false, label: s.name, row });
  }
  for (const d of status.disks) {
    const zone = d.zone ?? 'unknown';
    const row = el('div', `counted-row zone-${zone}`);
    const used = d.usedBytes === null || d.sizeBytes === 0
      ? 'use not known'
      : `${formatBytes(d.usedBytes)} used of ${formatBytes(d.sizeBytes)} (${pct((d.usedBytes / d.sizeBytes) * 100)})`;
    row.title = d.disconnected ? `${d.name} (drive): disconnected; ${used} when it was last read` : `${d.name} (drive): ${used}`;
    const head = el('div', 'counted-head');
    head.append(diskIcon(d.symbol), el('div', 'name', d.nickname));
    const foot = el('div', 'counted-foot');
    if (d.disconnected) {
      foot.append(el('div', 'sub', 'disconnected')); // what the tile's colour and bar say is the last that was read from it
    } else if (d.usedBytes !== null && d.sizeBytes > 0) {
      foot.append(zoneBar(d.usedBytes, d.sizeBytes, d.cloudyFromBytes, d.stormyFromBytes, `${used}: ${zone}`));
    }
    row.append(head, foot);
    tiles.push({ tier: TIER[zone], disk: true, label: d.nickname, row });
  }
  // By tier, then services before drives, then by what's shown.
  tiles.sort((a, b) => a.tier - b.tier || Number(a.disk) - Number(b.disk) || a.label.localeCompare(b.label, undefined, { numeric: true }));
  const rows = tiles.map((t) => t.row);
  const notes: HTMLElement[] = [];
  if (rows.length === 0) {
    notes.push(el('div', 'sub', 'Nothing yet. Add a service on the Services tab, or track a drive from its Limits on the Disks tab.'));
  }
  if (status.disksError) notes.push(el('div', 'sub failed', `Tracked drives are left out for now: ${status.disksError}`));
  box.replaceChildren(...rows);
  $('counted-notes').replaceChildren(...notes);
}

function renderDashboard(): void {
  const data = state.dashboard;
  if (!data) return;
  const { system, status } = data;
  renderHero(status);
  $('machine').textContent = [system.hostname, system.system, system.chip].filter(Boolean).join(' · ');
  $('stats').replaceChildren(cpuTile(system), memoryTile(system), networkTile(system), loadTile(system), uptimeTile(system));
  renderCounted(status);
}

// ---------- services ----------

function renderServices(): void {
  $('empty').hidden = state.apps.length > 0;
  $('apps').replaceChildren(...state.apps.map(serviceCard));
  if (tipTarget && !tipTarget.isConnected) hideTip(); // the button it described was just replaced
  renderDetails();
}

// A symbol drawn at the size of an app icon.
function symbolIcon(paths: string[], label: string): SVGSVGElement {
  const svg = outline(paths);
  svg.classList.add('app-icon', 'symbol');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', label);
  svg.removeAttribute('aria-hidden');
  return svg;
}

// What shows beside a service: the symbol chosen for it, else the icon of the app it is, else nothing.
function serviceIcon(app: Pick<AppStatus, 'id' | 'symbol' | 'icon'>): Element | null {
  const symbol = app.symbol ? SYMBOLS[app.symbol] : undefined;
  if (symbol) return symbolIcon(symbol.paths, symbol.label);
  return app.icon ? appIcon(app) : null;
}

// What shows beside a drive: the symbol chosen for it, else the one that goes with what it is.
function diskIcon(symbol: string): SVGSVGElement {
  const shown = DISK_SYMBOLS[symbol] ?? DISK_SYMBOLS.disk;
  return symbolIcon(shown.paths, shown.label);
}

// The icon of the Mac app a service is, when it is one. Should the picture not come (the app was removed since the
// last refresh), it goes rather than leave a broken image behind.
function appIcon(app: Pick<AppStatus, 'id'>): HTMLImageElement {
  const img = el('img', 'app-icon');
  img.src = `/api/apps/${encodeURIComponent(app.id)}/icon`;
  img.alt = '';
  img.width = 28;
  img.height = 28;
  img.addEventListener('error', () => img.remove());
  return img;
}

function serviceCard(app: AppStatus): HTMLLIElement {
  const li = el('li', `card app ${app.status}`);
  const head = el('div', 'app-head');
  const name = el('div', 'name', app.name);
  if (app.observeOnly) {
    const badge = el('span', 'badge', 'observe only');
    badge.title = 'Checked only while this page is open; not counted in the menu bar status';
    name.append(' ', badge);
  }
  const picture = serviceIcon(app);
  if (picture) head.append(picture);
  head.append(name);

  const info = el('div', 'info');
  if (app.description) info.append(el('div', 'sub', app.description));
  info.append(el('div', 'sub', app.detail));
  if (app.lastStart && app.lastStart.failed) info.append(el('div', 'sub failed', app.lastStart.message));

  const actions = el('div', 'actions-row');
  const quitAllowed = state.features.killScope !== 'off';
  if (app.status === 'offline' && app.canStart) actions.append(iconButton('start', 'Start', 'primary', () => startApp(app)));
  if (app.status !== 'offline' && app.canQuit && quitAllowed) {
    actions.append(iconButton('quit', 'Quit', '', () => quitApp(app, false)));
    actions.append(iconButton('forceQuit', 'Force quit', 'danger', () => quitApp(app, true)));
  }
  actions.append(iconButton('details', 'Details', '', () => openDetails(app)));
  if (state.features.canEdit) actions.append(iconButton('edit', 'Edit', '', () => openEditor(state.rawApps.get(app.id))));

  head.append(actions);
  li.append(head, info);
  return li;
}

function openDetails(app: AppStatus): void {
  state.detailsId = app.id;
  renderDetails();
  $<HTMLDialogElement>('details-dialog').showModal();
}

// Fills the details modal from the latest status, so it stays current while it's open.
function renderDetails(): void {
  const dialog = $<HTMLDialogElement>('details-dialog');
  if (!dialog.open && !state.detailsId) return;
  const app = state.apps.find((a) => a.id === state.detailsId);
  if (!app) {
    if (dialog.open) dialog.close();
    return;
  }
  $('details-title').textContent = app.name;
  const cpu = app.processes.reduce((sum, p) => sum + p.cpu, 0);
  const rss = app.processes.reduce((sum, p) => sum + p.rssKb, 0);
  $('details-summary').textContent = app.processes.length
    ? `${app.status} · ${app.processes.length} process${app.processes.length === 1 ? '' : 'es'} · ${cpu.toFixed(1)}% CPU · ${formatMem(rss)} in total`
    : `${app.status} · ${app.detail}`;
  const box = $('details-procs');
  box.replaceChildren();
  if (app.processes.length === 0) {
    box.append(el('div', 'sub', 'No running process is associated with this service.'));
  }
  for (const p of app.processes) {
    const line = el('div', 'proc-line');
    const label = el('span', 'mono', `pid ${p.pid} · ${stateLabel(p)} · ${p.cpu.toFixed(1)}% CPU · ${formatMem(p.rssKb)} · up ${formatUptime(p.etime)}`);
    if (p.flags.length) label.classList.add('flag');
    line.append(label);
    box.append(line);
  }
}

$('details-close').addEventListener('click', () => $<HTMLDialogElement>('details-dialog').close());
$<HTMLDialogElement>('details-dialog').addEventListener('close', () => { state.detailsId = null; });

async function startApp(app: AppStatus): Promise<void> {
  try {
    await api(`/api/apps/${encodeURIComponent(app.id)}/start`, { method: 'POST', body: {} });
    banner('');
  } catch (err) {
    banner(`Could not start ${app.name}: ${(err as Error).message}`);
  }
  refresh();
}

async function quitApp(app: AppStatus, force: boolean): Promise<void> {
  const verb = force ? 'Force quit (SIGKILL)' : 'Quit (SIGTERM)';
  const extra = force ? '\n\nThe process is killed immediately and cannot save its work.' : '';
  if (!confirm(`${verb} all processes of "${app.name}"?${extra}`)) return;
  try {
    await api(`/api/apps/${encodeURIComponent(app.id)}/quit`, { method: 'POST', body: { force } });
    banner('');
  } catch (err) {
    banner(`Could not quit ${app.name}: ${(err as Error).message}`);
  }
  refresh();
}

// ---------- processes ----------

function renderProcesses(): void {
  const q = $<HTMLInputElement>('proc-filter').value.trim().toLowerCase();
  const sort = $<HTMLSelectElement>('proc-sort').value;
  const sorters: Record<string, (a: ProcessRow, b: ProcessRow) => number> = {
    cpu: (a, b) => b.cpu - a.cpu,
    mem: (a, b) => b.rssKb - a.rssKb,
    name: (a, b) => a.name.localeCompare(b.name),
    pid: (a, b) => a.pid - b.pid,
  };
  const matches = state.procs
    .filter((p) => !q || `${p.name} ${p.pid} ${p.ports.join(' ')} ${p.command}`.toLowerCase().includes(q))
    .sort(sorters[sort]);
  const shown = matches.slice(0, 300);
  $('proc-count').textContent =
    `${matches.length} process${matches.length === 1 ? '' : 'es'}` + (matches.length > shown.length ? ` (showing ${shown.length}; use the filter)` : '');
  $('proc-rows').replaceChildren(...shown.map(processRow));
}

function processRow(p: ProcessRow): HTMLTableRowElement {
  const tr = el('tr');
  const name = el('td');
  name.append(document.createTextNode(p.name));
  for (const id of p.monitoredBy) name.append(' ', el('span', 'badge', `monitored: ${id}`));
  const cmd = el('span', 'cmd', p.command);
  cmd.title = p.command;
  name.append(cmd);

  const st = el('td', p.flags.length ? 'flag' : '', stateLabel(p));
  const actions = el('td', 'row-actions');
  if (state.features.canEdit && p.mine) actions.append(button('Monitor', 'small', () => monitorProcess(p)));
  if (p.killable) {
    actions.append(button('Quit', 'small', () => quitProcess(p, false)));
    actions.append(button('Force quit', 'danger small', () => quitProcess(p, true)));
  }
  tr.append(
    name,
    el('td', 'num', String(p.pid)),
    st,
    el('td', 'num', `${p.cpu.toFixed(1)}%`),
    el('td', 'num', formatMem(p.rssKb)),
    el('td', 'num', formatUptime(p.etime)),
    el('td', '', p.ports.join(', ')),
    actions,
  );
  return tr;
}

async function quitProcess(p: ProcessRow, force: boolean): Promise<void> {
  const verb = force ? 'Force quit (SIGKILL)' : 'Quit (SIGTERM)';
  const extra = force ? '\n\nIt is killed immediately and cannot save its work.' : '';
  if (!confirm(`${verb} ${p.name} (pid ${p.pid})?${extra}`)) return;
  try {
    await api(`/api/processes/${p.pid}/quit`, { method: 'POST', body: { force, started: p.started } });
    banner('');
  } catch (err) {
    banner(`Could not quit ${p.name}: ${(err as Error).message}`);
  }
  refresh();
}

// Pre-fills the editor from a running process.
function monitorProcess(p: ProcessRow): void {
  const bundle = /^(.*?\.app)\//.exec(p.command);
  const prefill: StoredApp = {
    id: uniqueId(slugify(p.name)),
    name: p.name,
    check: p.ports.length
      ? { type: 'port', port: p.ports[0] }
      : { type: 'process', name: p.name },
    start: bundle ? `open -a ${shellQuote(bundle[1])}` : p.command,
  };
  if (p.ports.length) prefill.process = { name: p.name };
  openEditor(null, prefill, 'Filled in from the running process. Check the start command before saving. For programs started with arguments it is only a guess.');
}

// ---------- disks ----------

function renderDisks(): void {
  const showSystem = $<HTMLInputElement>('disk-system').checked;
  const cards = state.disks.map((d) => diskCard(d, showSystem));
  const volumes = state.disks.flatMap((d) => d.volumes);
  const mounted = volumes.filter((v) => v.mounted).length;
  $('disk-count').textContent = state.disks.length === 0
    ? 'No disks found.'
    : `${state.disks.length} disk${state.disks.length === 1 ? '' : 's'}, ${mounted} of ${volumes.length} volumes mounted`;
  $('disks').replaceChildren(...cards);
  renderDisksRefreshed();
  if (tipTarget && !tipTarget.isConnected) hideTip(); // the button it described was just replaced
}

function diskCard(drive: DiskDriveStatus, showSystem: boolean): HTMLDivElement {
  const card = el('div', `card disk zone-${drive.zone ?? 'unknown'}`);
  const head = el('div', 'disk-head');
  // A drive with a nickname of its own is shown by it, and its real name goes small in the card's bottom right corner.
  const title = el('div', 'name', drive.customNickname ? drive.nickname : drive.name);
  const kind = [drive.internal ? 'internal' : 'external', drive.solidState === null ? '' : drive.solidState ? 'SSD' : 'hard drive', drive.protocol];
  for (const label of kind.filter(Boolean)) title.append(' ', el('span', 'badge', label));
  if (drive.raid) {
    const { level, status, members } = drive.raid;
    const badge = el('span', 'badge', ['RAID', level?.toLowerCase()].filter(Boolean).join(' '));
    badge.title = `A RAID set made of ${members} disk${members === 1 ? '' : 's'}, shown as one drive`;
    title.append(' ', badge);
    if (status && status !== 'Online') title.append(' ', el('span', 'badge', status));
  }
  if (drive.disconnected) {
    const badge = el('span', 'badge', 'disconnected');
    badge.title = `Not connected. What is shown is what was read from it at ${new Date(drive.checkedAt).toLocaleString()}, ${drive.stormyIfDisconnected ? 'and it counts as stormy until it is plugged in again.' : 'and its zone is the one it was last read in.'}`;
    title.append(' ', badge);
  }
  if (drive.tracked) {
    const badge = el('span', 'badge', 'menu bar');
    badge.title = 'Tracked: listed in the menu bar menu, and counted in the colour of its icon';
    title.append(' ', badge);
  }
  const refresh = iconButton('refresh', drive.disconnected
    ? `Refresh: look for this disk again\nLast seen ${new Date(drive.checkedAt).toLocaleString()}`
    : `Refresh: read this disk again (the list is otherwise remembered for an hour)\nChecked ${new Date(drive.checkedAt).toLocaleTimeString()}`, '', () => refreshDisk(drive, refresh));
  head.append(diskIcon(drive.symbol ?? drive.autoSymbol));
  if (!drive.customNickname) {
    const nickname = el('span', 'nickname', drive.nickname);
    nickname.title = 'Nickname (worked out from its name)';
    head.append(nickname);
  }
  head.append(title, el('div', 'sub', formatBytes(drive.sizeBytes)));
  if (state.features.canEdit) head.append(iconButton('edit', 'Edit', '', () => openLimits(drive)));
  head.append(refresh);
  card.append(head);
  if (drive.disconnected) card.append(el('div', 'sub failed', `Disconnected. This is what was read from it at ${new Date(drive.checkedAt).toLocaleString()}; ${drive.stormyIfDisconnected ? 'it counts as stormy until it is plugged in again.' : 'its zone is the one it was last read in.'}`));
  card.append(spaceSummary(drive));
  // The line at the card's foot: a note about the volumes on the left, and on the right a nicknamed drive's own name and,
  // last, the drive's id.
  const foot = (note: string): void => {
    const line = el('div', 'disk-foot');
    if (note) line.append(el('div', 'sub', note));
    line.append(el('div', 'sub original', [drive.customNickname ? drive.name : '', drive.id].filter(Boolean).join(' · ')));
    card.append(line);
  };

  const volumes = drive.volumes.filter((v) => showSystem || !v.system);
  const hidden = drive.volumes.length - volumes.length;
  if (volumes.length === 0) {
    foot(hidden ? `Only system volumes (${hidden} hidden).` : 'No volumes on this disk.');
    return card;
  }
  const table = el('table');
  const header = el('tr');
  for (const label of ['Volume', 'Status', 'Mount point', 'Used', 'Free', 'Size']) header.append(el('th', ['Used', 'Free', 'Size'].includes(label) ? 'num' : '', label));
  header.append(el('th'));
  const thead = el('thead');
  thead.append(header);
  const tbody = el('tbody');
  tbody.append(...volumes.map((v) => volumeRow(drive, v)));
  table.append(thead, tbody);
  const wrap = el('div', 'table-wrap');
  wrap.append(table);
  card.append(wrap);
  foot(hidden ? `${hidden} system volume${hidden === 1 ? '' : 's'} hidden.` : '');
  return card;
}

const ZONES = { sunny: '\u2600\uFE0F Sunny', cloudy: '\u2601\uFE0F Cloudy', stormy: '\u26C8\uFE0F Stormy' } as const;

// The three zones side by side as a bar, with a marker where the drive's use is.
function zoneBar(usedBytes: number, sizeBytes: number, cloudyFromBytes: number, stormyFromBytes: number, label: string): HTMLDivElement {
  const clamp = (bytes: number) => Math.min(100, Math.max(0, (bytes / sizeBytes) * 100));
  const [cloudy, stormy] = [clamp(cloudyFromBytes), clamp(stormyFromBytes)];
  const zones = el('div', 'zones');
  for (const [name, width] of [['sunny', cloudy], ['cloudy', stormy - cloudy], ['stormy', 100 - stormy]] as const) {
    const segment = el('span', name);
    segment.style.width = `${width}%`; // set from script: the page's content security policy forbids style attributes
    zones.append(segment);
  }
  const marker = el('span', 'marker');
  marker.style.left = `${clamp(usedBytes)}%`;
  const bar = el('div', 'zonebar');
  bar.setAttribute('role', 'img');
  bar.setAttribute('aria-label', label);
  bar.append(zones, marker);
  return bar;
}

// How full the drive is, and which of its three zones that is: sunny up to the cloudy level, cloudy up to the stormy
// level, and stormy from there to full.
function spaceSummary(drive: DiskDriveStatus): HTMLDivElement {
  const box = el('div', 'space');
  const line = el('div', 'space-line');
  const { zone, usedBytes, sizeBytes } = drive;
  if (zone) line.append(el('span', `badge zone-chip ${zone}`, ZONES[zone]));
  if (usedBytes === null || sizeBytes === 0) {
    line.append(el('span', 'sub', 'How much of this drive is used is not known.'));
    box.append(line);
    return box;
  }
  const share = (bytes: number) => `${Math.round((bytes / sizeBytes) * 100)}%`;
  line.append(el('span', '', `${formatBytes(usedBytes)} used of ${formatBytes(sizeBytes)} (${share(usedBytes)})`));
  const levels = `cloudy from ${formatBytes(drive.cloudyFromBytes)} (${share(drive.cloudyFromBytes)}), stormy from ${formatBytes(drive.stormyFromBytes)} (${share(drive.stormyFromBytes)})`;
  line.append(el('span', 'sub', `${levels}${drive.customLimits ? '' : ' \u00b7 default limits'}`));
  box.append(line);

  const bar = zoneBar(usedBytes, sizeBytes, drive.cloudyFromBytes, drive.stormyFromBytes, `${formatBytes(usedBytes)} used of ${formatBytes(sizeBytes)}: ${zone}`);
  box.append(bar);
  if (drive.usedUnknown) {
    box.append(el('div', 'sub', `Leaves out ${drive.usedUnknown} volume${drive.usedUnknown === 1 ? '' : 's'} that ${drive.usedUnknown === 1 ? 'is' : 'are'} not mounted, so ${drive.usedUnknown === 1 ? 'its' : 'their'} use is not known.`));
  }
  return box;
}

async function refreshDisk(drive: DiskDriveStatus, trigger: HTMLButtonElement): Promise<void> {
  trigger.disabled = true;
  try {
    const { disk } = await api(`/api/disks/${encodeURIComponent(drive.id)}/refresh`, { method: 'POST', body: {} });
    state.disks = state.disks.map((d) => (d.id === drive.id ? disk : d));
    banner('');
  } catch (err) {
    const { status, message } = err as ApiError;
    if (status === 404) state.disks = state.disks.filter((d) => d.id !== drive.id); // unplugged since it was last read
    else banner(`Could not refresh ${drive.name}: ${message}`);
  }
  renderDisks();
}

function setDisks(data: { disks: DiskDriveStatus[]; refreshedAt: number | null; refreshEveryMs: number }): void {
  state.disks = data.disks;
  state.disksRefresh = data.refreshedAt === null ? null : { at: data.refreshedAt, everyMs: data.refreshEveryMs };
}

// How long until the next full refresh: hours and minutes ("1:05") from a minute on, then seconds ("42s").
function countdown(ms: number): string {
  if (ms < 60_000) return `${Math.max(0, Math.ceil(ms / 1000))}s`;
  const minutes = Math.floor(ms / 60_000);
  return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}`;
}

// How often the drives are read again, as it follows "every": "hour", "15 minutes", "90 seconds".
function refreshEvery(seconds: number): string {
  const secs = Math.round(seconds);
  const [unit, size] = secs % 3600 === 0 ? ['hour', 3600] : secs % 60 === 0 ? ['minute', 60] : ['second', 1];
  const n = secs / (size as number);
  return n === 1 ? (unit as string) : `${n} ${unit}s`;
}

// The time of the last full refresh beside Refresh all, and in its tooltip how often that happens and the time to the next
// one. The tooltip is kept up to date every second, also while it is showing.
function renderDisksRefreshed(): void {
  const label = $('disks-refreshed');
  const r = state.disksRefresh;
  label.hidden = r === null;
  if (r === null) return;
  const left = r.at + r.everyMs - Date.now();
  label.textContent = `Refreshed ${new Date(r.at).toLocaleTimeString()}`;
  label.dataset.tip = [
    `The whole list is read again every ${refreshEvery(r.everyMs / 1000)}, when it is next asked for.`,
    left > 0 ? `Next refresh in ${countdown(left)}` : 'Next refresh: due, on the next request',
  ].join('\n');
  if (tipTarget === label) showTip(label);
}
setInterval(renderDisksRefreshed, 1000);

async function refreshAllDisks(): Promise<void> {
  const trigger = $<HTMLButtonElement>('disks-refresh');
  trigger.disabled = true;
  try {
    setDisks(await api('/api/disks/refresh', { method: 'POST', body: {} }));
    banner('');
    renderDisks();
  } catch (err) {
    banner(`Could not refresh the disks: ${(err as Error).message}`);
  } finally {
    trigger.disabled = false;
  }
}

function volumeRow(drive: DiskDriveStatus, v: DiskVolume): HTMLTableRowElement {
  const tr = el('tr');
  const name = el('td', '', v.name);
  name.append(el('span', 'cmd', v.kind));
  const status = el('td', v.mounted ? 'mounted' : 'unmounted', drive.disconnected ? 'Disconnected' : v.mounted ? 'Mounted' : 'Not mounted');
  const mountPoint = el('td', 'mono', v.mountPoint ?? '—');
  const usage = el('td', 'num');
  if (v.usedBytes === null) {
    usage.textContent = '—';
  } else {
    usage.append(formatBytes(v.usedBytes));
    if (v.sizeBytes > 0) {
      const meter = el('meter');
      meter.min = 0;
      meter.max = v.sizeBytes;
      meter.low = v.sizeBytes * 0.75;
      meter.high = v.sizeBytes * 0.9;
      meter.optimum = 0;
      meter.value = v.usedBytes;
      meter.setAttribute('aria-label', `${v.name} used`);
      usage.append(meter);
    }
  }
  const free = v.freeBytes === null ? '—' : formatBytes(v.freeBytes);
  const size = el('td', 'num', v.sizeBytes > 0 ? formatBytes(v.sizeBytes) : '—');
  if (v.shared) size.title = 'Shared with the other volumes in this APFS container';
  const actions = el('td', 'row-actions');
  if (drive.disconnected) {
    // nothing to mount: it is not here
  } else if (!v.mounted) {
    const mount = button('Mount', 'small', () => setMounted(drive, v, true, mount));
    actions.append(mount);
  } else if (v.canUnmount) {
    const unmount = button('Unmount', 'small', () => setMounted(drive, v, false, unmount));
    actions.append(unmount);
  }
  tr.append(name, status, mountPoint, usage, el('td', 'num', free), size, actions);
  return tr;
}

// Mounts or unmounts one volume. The server answers with the drive as it is afterwards, so the card shows what happened.
async function setMounted(drive: DiskDriveStatus, volume: DiskVolume, mount: boolean, trigger: HTMLButtonElement): Promise<void> {
  trigger.disabled = true;
  trigger.textContent = mount ? 'Mounting…' : 'Unmounting…';
  try {
    const { disk } = await api(`/api/disks/volumes/${encodeURIComponent(volume.id)}/${mount ? 'mount' : 'unmount'}`, { method: 'POST', body: {} });
    state.disks = disk ? state.disks.map((d) => (d.id === drive.id ? disk : d)) : state.disks.filter((d) => d.id !== drive.id);
    banner('');
  } catch (err) {
    banner(`Could not ${mount ? 'mount' : 'unmount'} ${volume.name}: ${(err as ApiError).message}`);
  }
  renderDisks();
}

// ---------- disk limits ----------

const limitsForm = () => $<HTMLFormElement>('limits-form').elements as unknown as {
  cloudyValue: HTMLInputElement;
  cloudyUnit: HTMLSelectElement;
  stormyValue: HTMLInputElement;
  stormyUnit: HTMLSelectElement;
  tracked: HTMLSelectElement; // 'tracked' or 'observe'
  stormyIfDisconnected: HTMLInputElement;
  nickname: HTMLInputElement;
};

const UNIT_BYTES = { GB: 1e9, TB: 1e12 } as const;
let limitsFor: DiskDriveStatus | null = null;

function showLevel(level: SpaceLevel, value: HTMLInputElement, unit: HTMLSelectElement): void {
  if ('percent' in level) {
    value.value = String(level.percent);
    unit.value = '%';
  } else {
    unit.value = level.bytes >= UNIT_BYTES.TB ? 'TB' : 'GB';
    value.value = String(+(level.bytes / UNIT_BYTES[unit.value as 'GB' | 'TB']).toFixed(3));
  }
}

function readLevel(value: HTMLInputElement, unit: HTMLSelectElement): SpaceLevel {
  const n = Number(value.value);
  return unit.value === '%' ? { percent: n } : { bytes: Math.round(n * UNIT_BYTES[unit.value as 'GB' | 'TB']) };
}

function openLimits(drive: DiskDriveStatus): void {
  const f = limitsForm();
  limitsFor = drive;
  $('limits-title').textContent = `Drive settings: ${drive.name}`;
  f.tracked.value = drive.tracked ? 'tracked' : 'observe';
  f.stormyIfDisconnected.checked = drive.stormyIfDisconnected;
  f.stormyIfDisconnected.disabled = !drive.tracked;
  f.nickname.value = drive.customNickname ? drive.nickname : '';
  f.nickname.placeholder = defaultNickname(drive.name);
  const automatic = DISK_SYMBOLS[drive.autoSymbol] ?? DISK_SYMBOLS.disk;
  diskPicker.show(drive.symbol ?? '', { icon: () => outline(automatic.paths), note: automatic.label });
  $('limits-hint').textContent = drive.usedBytes === null
    ? `${formatBytes(drive.sizeBytes)} drive. ${drive.customLimits ? '' : 'These are the defaults.'}`
    : `${formatBytes(drive.usedBytes)} used of ${formatBytes(drive.sizeBytes)}. ${drive.customLimits ? '' : 'These are the defaults.'}`;
  $('limits-error').textContent = '';
  $('limits-reset').hidden = !drive.customLimits;
  showLevel(drive.limits.cloudy, f.cloudyValue, f.cloudyUnit);
  showLevel(drive.limits.stormy, f.stormyValue, f.stormyUnit);
  $<HTMLDetailsElement>('section-levels').open = false; // the levels are usually left alone
  $<HTMLDialogElement>('limits-dialog').showModal();
}

async function saveLimits(limits: { cloudy: SpaceLevel; stormy: SpaceLevel } | null): Promise<void> {
  $('limits-error').textContent = '';
  try {
    await api('/api/config/disk', { method: 'PUT', body: { key: limitsFor!.key, limits, tracked: limitsForm().tracked.value === 'tracked', stormyIfDisconnected: limitsForm().stormyIfDisconnected.checked, nickname: limitsForm().nickname.value.trim(), symbol: diskPicker.value() } });
    $<HTMLDialogElement>('limits-dialog').close();
    refresh();
  } catch (err) {
    $('limits-error').textContent = (err as Error).message;
  }
}

// Staying stormy when unplugged only means something for a tracked drive.
$<HTMLFormElement>('limits-form').addEventListener('change', (e) => {
  const f = limitsForm();
  if (e.target === f.tracked) f.stormyIfDisconnected.disabled = f.tracked.value !== 'tracked';
});
$('limits-cancel').addEventListener('click', () => $<HTMLDialogElement>('limits-dialog').close());
$('limits-reset').addEventListener('click', () => saveLimits(null));
$<HTMLFormElement>('limits-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const f = limitsForm();
  saveLimits({ cloudy: readLevel(f.cloudyValue, f.cloudyUnit), stormy: readLevel(f.stormyValue, f.stormyUnit) });
});

// ---------- collapsible sections ----------

// A browser can't point at an invalid control inside a closed section, and then the form silently refuses to submit.
document.addEventListener('invalid', (e) => {
  const section = (e.target as Element).closest('details');
  if (section) section.open = true;
}, true);

// ---------- editor ----------

// The controls of the add/edit form, by their `name` in index.html.
interface EditorFields {
  name: HTMLInputElement;
  id: HTMLInputElement;
  description: HTMLInputElement;
  checkType: HTMLSelectElement;
  checkMatchBy: HTMLSelectElement;
  checkMatchValue: HTMLInputElement;
  host: HTMLInputElement;
  port: HTMLInputElement;
  url: HTMLInputElement;
  expectStatus: HTMLInputElement;
  insecure: HTMLInputElement;
  procMatchBy: HTMLSelectElement;
  procMatchValue: HTMLInputElement;
  start: HTMLTextAreaElement;
  cwd: HTMLInputElement;
  startGraceSeconds: HTMLInputElement;
  observeOnly: HTMLSelectElement; // 'tracked' or 'observe'
}

const form = () => $<HTMLFormElement>('editor-form');
const fields = () => form().elements as unknown as EditorFields; // form.name / form.id are the <form>'s own attributes, so always go through .elements

function syncEditorGroups(): void {
  const type = fields().checkType.value;
  for (const group of form().querySelectorAll<HTMLElement>('[data-for]')) group.hidden = group.dataset.for !== type;
  for (const group of form().querySelectorAll<HTMLElement>('[data-for-not]')) group.hidden = group.dataset.forNot === type;
}

function setMatcher(f: EditorFields, prefix: 'check' | 'proc', matcher: Matcher | undefined): void {
  f[`${prefix}MatchBy`].value = matcher && matcher.pattern ? 'pattern' : 'name';
  f[`${prefix}MatchValue`].value = matcher ? matcher.name || matcher.pattern || '' : '';
}

function openEditor(app: StoredApp | null | undefined, prefill?: StoredApp, hint?: string): void {
  const f = fields();
  const isNew = !app;
  const src: StoredApp = app || prefill || { id: '', name: '', check: { type: 'process' } };
  state.editingId = app ? app.id : null;
  form().reset();
  $('editor-title').textContent = app ? `Edit ${app.name}` : 'Add service';
  $('editor-hint').textContent = hint || '';
  $('editor-hint').hidden = !hint;
  $('editor-error').textContent = '';
  $('editor-delete').hidden = isNew;

  f.name.value = src.name || '';
  f.id.value = src.id || '';
  f.id.readOnly = !isNew;
  f.description.value = src.description || '';
  f.checkType.value = src.check.type;
  setMatcher(f, 'check', src.check);
  f.host.value = src.check.host && src.check.host !== '127.0.0.1' ? src.check.host : '';
  f.port.value = String(src.check.port || '');
  f.url.value = src.check.url || '';
  f.expectStatus.value = String(src.check.expectStatus || '');
  f.insecure.checked = Boolean(src.check.insecure);
  setMatcher(f, 'proc', src.process);
  f.start.value = src.start || '';
  f.cwd.value = src.cwd || '';
  f.startGraceSeconds.value = String(src.startGraceSeconds === undefined ? 30 : src.startGraceSeconds);
  f.observeOnly.value = src.observeOnly ? 'observe' : 'tracked';
  const detected = app ? state.apps.find((a) => a.id === app.id) : undefined;
  servicePicker.show(src.symbol ?? '', detected && detected.icon
    ? { icon: () => appIcon(detected), note: 'the app\'s own icon' }
    : { icon: null, note: app ? 'no app icon found, so none' : 'the app\'s own icon, if it is one' });
  syncEditorGroups();
  // Starting it is optional, and so is the check once the service exists, so those stay folded away. A new service has
  // to say how to tell it's healthy, so that section starts open.
  $<HTMLDetailsElement>('section-healthy').open = isNew;
  $<HTMLDetailsElement>('section-start').open = false;
  $<HTMLDialogElement>('editor').showModal();
  f.name.focus();
}

function matcherFrom(f: EditorFields, prefix: 'check' | 'proc'): Matcher | undefined {
  const value = f[`${prefix}MatchValue`].value.trim();
  if (!value) return undefined;
  return { [f[`${prefix}MatchBy`].value]: value };
}

function appFromForm(): StoredApp {
  const f = fields();
  const type = f.checkType.value as StoredApp['check']['type'];
  let check: StoredApp['check'];
  if (type === 'process') {
    check = { type, ...(matcherFrom(f, 'check') || {}) };
  } else if (type === 'port') {
    check = { type, host: f.host.value.trim() || undefined, port: Number(f.port.value) };
  } else {
    check = { type, url: f.url.value.trim() };
    if (f.expectStatus.value) check.expectStatus = Number(f.expectStatus.value);
    if (f.insecure.checked) check.insecure = true;
  }
  const app: StoredApp = {
    id: f.id.value.trim(),
    name: f.name.value.trim(),
    description: f.description.value.trim() || undefined,
    check,
    start: f.start.value.trim() || undefined,
    cwd: f.cwd.value.trim() || undefined,
    startGraceSeconds: Number(f.startGraceSeconds.value),
    observeOnly: f.observeOnly.value === 'observe',
    symbol: servicePicker.value() || undefined,
  };
  if (type !== 'process') app.process = matcherFrom(f, 'proc');
  return app;
}

fields().checkType.addEventListener('change', syncEditorGroups);

// ---------- symbol pickers ----------

// One choice of a symbol picker: a radio button, drawn as the symbol.
function symbolChoice(value: string, label: string, content: Node): HTMLLabelElement {
  const choice = el('label', 'symbol-choice');
  const input = el('input');
  input.type = 'radio';
  input.name = 'symbol';
  input.value = value;
  input.defaultChecked = value === ''; // what form.reset() goes back to
  choice.title = label;
  choice.append(input, content);
  return choice;
}

interface SymbolPicker {
  value(): string; // the chosen symbol's id, or "" for Automatic
  // Starts it folded away, with `chosen` selected. `automatic` says what Automatic comes to for this one: a drawing of
  // it (if there is one) and a few words.
  show(chosen: string, automatic: { icon: (() => Node) | null; note: string }): void;
}

// A picker for the symbols in `symbols`, in `host`. It stays folded away until asked for, and says what is chosen on its
// first line. "Automatic" is on a line of its own, above the symbols, and shows what it would give, so that it can be
// told from them.
function createSymbolPicker(host: HTMLElement, symbols: Record<string, SymbolDrawing>, automaticTitle: string, hint: string): SymbolPicker {
  const current = el('span', 'symbol-current');
  const summary = el('summary');
  summary.append(el('span', 'symbol-label', 'Symbol'), ' ', current);
  const slot = el('span', 'symbol-slot');
  const note = el('span', 'symbol-note');
  const line = el('span', 'symbol-auto-line');
  line.append(slot, el('span', 'symbol-auto-text', 'Automatic'), note);
  const automaticChoice = symbolChoice('', automaticTitle, line);
  automaticChoice.classList.add('symbol-auto');
  const grid = el('div', 'symbol-grid');
  grid.setAttribute('role', 'radiogroup');
  grid.setAttribute('aria-label', 'Symbol');
  grid.append(...Object.entries(symbols).map(([id, symbol]) => symbolChoice(id, symbol.label, outline(symbol.paths))));
  const body = el('div', 'symbol-body');
  body.append(automaticChoice, grid, el('p', 'hint', hint));
  const details = el('details', 'symbol-picker');
  details.append(summary, body);
  host.replaceChildren(details);

  let automaticIcon: (() => Node) | null = null;
  const inputs = () => [...details.querySelectorAll<HTMLInputElement>('input')];
  const value = () => inputs().find((input) => input.checked)?.value ?? '';
  const showCurrent = () => {
    const chosen = symbols[value()];
    if (chosen) current.replaceChildren(outline(chosen.paths), chosen.label);
    else current.replaceChildren(...(automaticIcon ? [automaticIcon(), 'Automatic'] : ['Automatic']));
  };
  details.addEventListener('change', showCurrent);
  return {
    value,
    show(chosen, automatic) {
      automaticIcon = automatic.icon;
      slot.replaceChildren(...(automatic.icon ? [automatic.icon()] : []));
      note.textContent = automatic.note;
      for (const input of inputs()) input.checked = input.value === (symbols[chosen] ? chosen : '');
      details.open = false;
      showCurrent();
    },
  };
}

const servicePicker = createSymbolPicker(
  $('symbol-picker'),
  SYMBOLS,
  'Automatic: the app\'s own icon, if it has one',
  'Shown at the start of the card. Left on Automatic, a service that is a Mac app shows that app\'s icon and any other shows nothing. A symbol chosen here is shown instead, which helps when services have no icon or their icons look alike.',
);
const diskPicker = createSymbolPicker(
  $('disk-symbol-picker'),
  DISK_SYMBOLS,
  'Automatic: the symbol that goes with what the Mac says the drive is',
  'Shown at the start of the drive\'s card. Left on Automatic, it is a disc for a CD or DVD drive, a stack for a RAID set, a drive on a cable for one outside the Mac, and a hard disk for the rest. Choose another when the Mac can\'t tell, such as a USB stick.',
);

// What a drive with no nickname is called, as src/nickname.ts works it out: the first letter of each word, or the
// first 3 letters of a name that is one word.
function defaultNickname(name: string): string {
  const words = name.match(/[\p{L}\p{N}]+/gu) ?? [];
  if (words.length === 0) return Array.from(name.trim()).slice(0, 3).join('');
  if (words.length === 1) return Array.from(words[0]).slice(0, 3).join('');
  return words.map((word) => Array.from(word)[0]).join('').toUpperCase();
}

fields().name.addEventListener('input', () => {
  const { id, name } = fields();
  if (state.editingId === null && !id.dataset.touched) id.value = uniqueId(slugify(name.value));
});
fields().id.addEventListener('input', () => { fields().id.dataset.touched = '1'; });
$('editor-cancel').addEventListener('click', () => $<HTMLDialogElement>('editor').close());

form().addEventListener('submit', async (e) => {
  e.preventDefault();
  $('editor-error').textContent = '';
  const app = appFromForm();
  try {
    await api(`/api/config/apps/${encodeURIComponent(app.id)}`, { method: 'PUT', body: { app } });
    $<HTMLDialogElement>('editor').close();
    refresh();
  } catch (err) {
    $('editor-error').textContent = (err as Error).message;
  }
});

$('editor-delete').addEventListener('click', async () => {
  const id = state.editingId!;
  if (!confirm(`Stop monitoring "${id}"? This only removes it from the list; the program itself is not touched.`)) return;
  try {
    await api(`/api/config/apps/${encodeURIComponent(id)}`, { method: 'DELETE' });
    $<HTMLDialogElement>('editor').close();
    refresh();
  } catch (err) {
    $('editor-error').textContent = (err as Error).message;
  }
});

$<HTMLDialogElement>('editor').addEventListener('close', () => {
  delete fields().id.dataset.touched;
});

// ---------- settings ----------

const settingsForm = () => $<HTMLFormElement>('settings-form').elements as unknown as {
  servicesInAppValue: HTMLInputElement;
  servicesInAppUnit: HTMLSelectElement;
  servicesIdleValue: HTMLInputElement;
  servicesIdleUnit: HTMLSelectElement;
  disksValue: HTMLInputElement;
  disksUnit: HTMLSelectElement;
  showSummary: HTMLInputElement;
};

// A rate is kept in seconds and shown in the biggest unit that divides it evenly: 3600 is "1 hour", 90 is "90 seconds".
function showRate(seconds: number, value: HTMLInputElement, unit: HTMLSelectElement): void {
  const size = [3600, 60].find((s) => seconds % s === 0) ?? 1;
  value.value = String(seconds / size);
  unit.value = String(size);
}

function readRate(value: HTMLInputElement, unit: HTMLSelectElement): number {
  return Number(value.value) * Number(unit.value);
}

async function openSettings() {
  $('settings-error').textContent = '';
  try {
    const { polling } = await api('/api/config');
    const f = settingsForm();
    showRate(polling.servicesInAppSeconds, f.servicesInAppValue, f.servicesInAppUnit);
    showRate(polling.servicesIdleSeconds, f.servicesIdleValue, f.servicesIdleUnit);
    showRate(polling.disksSeconds, f.disksValue, f.disksUnit);
    settingsForm().showSummary.checked = summaryShown();
  } catch (err) {
    banner(`Could not load settings: ${(err as Error).message}`);
    return;
  }
  $<HTMLDialogElement>('settings-dialog').showModal();
  settingsForm().servicesInAppValue.focus();
}

$('settings').addEventListener('click', openSettings);
$('settings-cancel').addEventListener('click', () => $<HTMLDialogElement>('settings-dialog').close());
$<HTMLFormElement>('settings-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = settingsForm();
  $('settings-error').textContent = '';
  try {
    const { polling } = await api('/api/config/polling', {
      method: 'PUT',
      body: {
        polling: {
          servicesInAppSeconds: readRate(f.servicesInAppValue, f.servicesInAppUnit),
          servicesIdleSeconds: readRate(f.servicesIdleValue, f.servicesIdleUnit),
          disksSeconds: readRate(f.disksValue, f.disksUnit),
        },
      },
    });
    state.pollMs = polling.servicesInAppSeconds * 1000;
    showSummary(f.showSummary.checked);
    $<HTMLDialogElement>('settings-dialog').close();
    refresh(); // restarts the timer at the new rate
  } catch (err) {
    $('settings-error').textContent = (err as Error).message;
  }
});

// ---------- updates ----------

// What the server says about new versions arrives with every refresh of the services. Installing is the server's doing:
// it downloads and checks the new version, quits and starts again, which signs everyone out.

let installWatch: Promise<void> | null = null; // set while an install is being followed

function setUpdate(update: UpdateStatus | null): void {
  state.update = update;
  renderUpdates();
}

function when(ms: number): string {
  return new Date(ms).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
}

function safeLink(a: HTMLElement, url: string | undefined): void {
  const ok = url !== undefined && new URL(url).protocol === 'https:';
  a.hidden = !ok;
  if (ok) a.setAttribute('href', url);
}

function renderUpdates(): void {
  const u = state.update;
  const button = $('updates');
  button.hidden = !state.features.updates;
  button.className = u?.available || u?.installing ? 'primary' : '';
  button.textContent = u?.installing ? `Installing ${u.installing.version}…` : u?.available ? `Update ${u.available.version} available` : 'Updates';

  if (!u) { // the Dashboard or Services tab hasn't been shown yet, which is what brings the status
    $('update-version').textContent = '';
    $('update-summary').textContent = 'Not checked yet.';
    return;
  }
  $('update-version').textContent = `This Mac is running Server Monitor ${u.currentVersion}.`;
  let summary: string;
  let hint = '';
  if (u.installing) {
    summary = `Installing ${u.installing.version}…`;
    hint = 'The new version is downloaded and checked first. Then Server Monitor quits and starts again, so this page is unavailable for a few moments and you will need to sign in again.';
  } else if (u.available) {
    summary = `Version ${u.available.version} is available.`;
    hint = u.canInstall
      ? 'Installing downloads it, checks it against the checksum and signature published with the release, replaces the app and starts it again. Your settings and logins are kept, and the old version is moved to the Trash once the new one is running.'
      : (u.installBlocked ?? '');
  } else if (u.checking) {
    summary = 'Checking…';
  } else if (u.checkedAt) {
    summary = `You have the newest version. Last checked ${when(u.checkedAt)}.`;
  } else {
    summary = 'Not checked yet.';
  }
  $('update-summary').textContent = summary;
  $('update-hint').textContent = hint;
  $('update-hint').hidden = !hint;
  $('update-error').textContent = u.error ?? '';
  safeLink($('update-notes'), u.available?.releaseNotesUrl);
  safeLink($('update-releases'), u.releasesUrl);
  const check = $<HTMLButtonElement>('update-check');
  check.disabled = u.checking || !!u.installing;
  check.textContent = u.checking ? 'Checking…' : 'Check for updates';
  const install = $<HTMLButtonElement>('update-install');
  install.hidden = !u.available || !u.canInstall && !u.installing;
  install.disabled = !!u.installing;
  install.textContent = u.installing ? 'Installing…' : `Install ${u.available?.version ?? ''} and restart`;
}

async function checkForUpdates(): Promise<void> {
  if (state.update) setUpdate({ ...state.update, checking: true, error: null });
  try {
    setUpdate((await api('/api/update/check', { method: 'POST', body: {} })).update);
  } catch (err) {
    if (state.update) setUpdate({ ...state.update, checking: false, error: (err as Error).message });
    else $('update-error').textContent = (err as Error).message;
  }
}

async function installUpdate(): Promise<void> {
  const u = state.update;
  if (!u?.available || !u.canInstall) return;
  const version = u.available.version;
  if (!confirm(`Install Server Monitor ${version} on this Mac? It restarts, so the dashboard is unavailable for a few moments and you will have to sign in again. Services you monitor are not touched.`)) return;
  try {
    setUpdate((await api('/api/update/install', { method: 'POST', body: { version } })).update);
  } catch (err) {
    if (state.update) setUpdate({ ...state.update, error: (err as Error).message });
    return;
  }
  installWatch = followInstall(version).finally(() => { installWatch = null; });
}

// Waits for the install to end one way or the other. While the updater downloads, the server still answers, saying so.
// Then the server goes away and comes back as the new version, with no sessions, so the first answer to be a 401 means
// it worked. An answer that no longer says "installing" means it failed, and says why.
async function followInstall(version: string): Promise<void> {
  clearTimeout(timer);
  const gaveUpAt = Date.now() + 20 * 60_000;
  while (Date.now() < gaveUpAt) {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    let res: Response;
    try {
      res = await fetch('/api/apps', { credentials: 'same-origin' });
    } catch {
      continue; // restarting
    }
    if (res.status === 401) {
      showLogin();
      const note = $('login-note');
      note.textContent = `Server Monitor was updated to ${version}. Sign in again.`;
      note.hidden = false;
      return;
    }
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.update) {
      setUpdate(data.update);
      if (!data.update.installing) break; // the updater gave up: its reason is in the status
    }
  }
  if (state.update && state.update.installing) {
    setUpdate({ ...state.update, installing: null, error: 'The update is taking much longer than expected. Check on the Mac running Server Monitor.' });
  }
  refresh(); // starts polling again
}

$('updates').addEventListener('click', () => {
  renderUpdates();
  $<HTMLDialogElement>('update-dialog').showModal();
});
$('update-close').addEventListener('click', () => $<HTMLDialogElement>('update-dialog').close());
$('update-check').addEventListener('click', checkForUpdates);
$('update-install').addEventListener('click', installUpdate);

// ---------- wiring ----------

$('add-service').addEventListener('click', () => openEditor(null));
$('tab-dashboard').addEventListener('click', () => selectTab('dashboard'));
$('tab-services').addEventListener('click', () => selectTab('services'));
$('tab-processes').addEventListener('click', () => selectTab('processes'));
$('tab-disks').addEventListener('click', () => selectTab('disks'));
$<HTMLInputElement>('disk-system').addEventListener('change', renderDisks);
$('disks-refresh').addEventListener('click', refreshAllDisks);
$<HTMLInputElement>('proc-filter').addEventListener('input', renderProcesses);
$<HTMLSelectElement>('proc-sort').addEventListener('change', renderProcesses);
$<HTMLInputElement>('proc-mine').addEventListener('change', refresh);

$<HTMLFormElement>('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = (e.target as HTMLFormElement).elements as unknown as { username: HTMLInputElement; password: HTMLInputElement };
  $('login-error').textContent = '';
  $('login-note').hidden = true;
  try {
    const data = await api('/api/login', {
      method: 'POST',
      body: { username: f.username.value, password: f.password.value },
    });
    state.csrf = data.csrf;
    state.features = data.features;
    showDashboard();
  } catch (err) {
    $('login-error').textContent = (err as Error).message;
  }
});

$('logout').addEventListener('click', async () => {
  try {
    await api('/api/logout', { method: 'POST', body: {} });
  } finally {
    showLogin();
  }
});

(async () => {
  try {
    const me = await api('/api/me');
    state.csrf = me.csrf;
    state.features = me.features;
    showDashboard();
  } catch {
    showLogin();
  }
})();
