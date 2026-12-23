import fs from 'node:fs';
import path from 'node:path';
import type { DiskLimits, KillScope, Matcher, Polling, SpaceLevel, StoredApp } from './api.ts';
import { orderProblem } from './limits.ts';
import { tidyName } from './cert.ts';
import { DISK_SYMBOLS, SYMBOLS } from '../public/symbols.ts';
import { MAX_NICKNAME_LENGTH } from './nickname.ts';

// Untrusted JSON (the config file, or a request body): every field is checked before it is used.
type Raw = Record<string, any>;

export type Check =
  | { type: 'port'; host: string; port: number }
  | { type: 'http'; url: string; expectStatus?: number; insecure?: boolean }
  | ({ type: 'process' } & Matcher);

export interface App {
  id: string;
  name: string;
  symbol: string | null; // null: not set, so the app's own icon is shown, if it has one
  description: string;
  check: Check;
  process: Matcher | null;
  start: string | null;
  cwd: string | null;
  startGraceSeconds: number;
  observeOnly: boolean;
}

export interface ServerSettings {
  host: string;
  port: number;
  sessionHours: number;
  dataDir: string;
  killScope: KillScope;
  allowConfigEdit: boolean;
  allowUpdate: boolean;
  tls: { certFile: string | null; keyFile: string | null; altNames: string[] };
}

export interface Config {
  server: ServerSettings;
  apps: App[];
  polling: Polling;
  diskLimits: Map<string, DiskLimits>; // by drive key (see DiskDrive.key); a drive not in here has the defaults
  trackedDisks: Set<string>; // drive keys: these are shown in the menu bar, and count toward the colour of its icon
  stormyIfDisconnected: Set<string>; // drive keys: when one of these is tracked and unplugged, it stays listed as it was last read, and is stormy
  diskNicknames: Map<string, string>; // by drive key; a drive not in here has the default nickname
  diskSymbols: Map<string, string>; // by drive key; a drive not in here has the symbol that goes with what it is
}

export const ROOT = path.resolve(import.meta.dirname, '..');
const ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const KILL_SCOPES: readonly KillScope[] = ['any', 'apps', 'off'];
const DEFAULT_GRACE_SECONDS = 30;
// How often things are checked, in seconds. Changed live from the dashboard's settings.
const DEFAULT_POLLING: Polling = { servicesInAppSeconds: 5, servicesIdleSeconds: 3, disksSeconds: 3600 };
const POLLING_MAX_SECONDS: Record<keyof Polling, number> = { servicesInAppSeconds: 3600, servicesIdleSeconds: 3600, disksSeconds: 86400 };
// What these were called before the disk rate existed. A config.json (or a client) that still uses them keeps working.
const LEGACY_POLLING_KEYS: Partial<Record<keyof Polling, string>> = { servicesInAppSeconds: 'dashboardSeconds', servicesIdleSeconds: 'menuBarSeconds' };

function fail(msg: string): never {
  throw new Error(`config: ${msg}`);
}

function isPort(n: unknown): n is number {
  return typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= 65535;
}

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

function validateMatcher(m: Raw | null | undefined, where: string, { required }: { required: boolean }): Matcher | null {
  if (m === undefined || m === null) {
    if (required) fail(`${where} is required`);
    return null;
  }
  if (typeof m !== 'object') fail(`${where} must be an object`);
  if (str(m.name)) return { name: str(m.name) };
  if (str(m.pattern)) return { pattern: str(m.pattern) };
  return fail(`${where} needs "name" (exact process name) or "pattern" (text in the command line)`);
}

function validateCheck(check: Raw, where: string): Check {
  if (!check || typeof check !== 'object') fail(`${where}.check must be an object`);
  switch (check.type) {
    case 'port':
      if (!isPort(check.port)) fail(`${where}.check.port must be 1-65535`);
      return { type: 'port', host: str(check.host) || '127.0.0.1', port: check.port };
    case 'http': {
      let url: URL;
      try {
        url = new URL(check.url);
      } catch {
        fail(`${where}.check.url is not a valid URL`);
      }
      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        fail(`${where}.check.url must be http or https`);
      }
      if (check.expectStatus !== undefined && !Number.isInteger(check.expectStatus)) {
        fail(`${where}.check.expectStatus must be an integer`);
      }
      return {
        type: 'http',
        url: url.href,
        expectStatus: check.expectStatus,
        insecure: check.insecure === true,
      };
    }
    case 'process':
      return { type: 'process', ...validateMatcher(check, `${where}.check`, { required: true }) };
    default:
      return fail(`${where}.check.type must be "port", "http" or "process"`);
  }
}

// A drive's nickname, or null for none (blank means none: the default is worked out when it is needed).
function validateNickname(value: unknown, where: string): string | null {
  if (value !== undefined && value !== null && typeof value !== 'string') fail(`${where} must be text`);
  const nickname = str(value);
  if (nickname.length > MAX_NICKNAME_LENGTH) fail(`${where} must be at most ${MAX_NICKNAME_LENGTH} characters`);
  return nickname || null;
}

// A symbol's id, or null for none (blank means none).
function validateSymbol(value: unknown, where: string): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !Object.hasOwn(SYMBOLS, value)) fail(`${where} must be one of: ${Object.keys(SYMBOLS).join(', ')}`);
  return value;
}

function validateApp(app: Raw, where: string, seen: Set<string>): App {
  if (!app || typeof app !== 'object') fail(`${where} must be an object`);
  if (typeof app.id !== 'string' || !ID_RE.test(app.id)) {
    fail(`${where}.id must be lowercase letters, digits, "-" or "_" (max 64, not starting with - or _)`);
  }
  if (seen.has(app.id)) fail(`${where}.id "${app.id}" is duplicated`);
  seen.add(app.id);
  if (!str(app.name)) fail(`${where}.name is required`);
  const symbol = validateSymbol(app.symbol, `${where}.symbol`);
  if (app.start !== undefined && app.start !== null && typeof app.start !== 'string') {
    fail(`${where}.start must be a shell command`);
  }
  const grace = app.startGraceSeconds === undefined ? DEFAULT_GRACE_SECONDS : app.startGraceSeconds;
  if (!Number.isFinite(grace) || grace < 0 || grace > 3600) fail(`${where}.startGraceSeconds must be 0-3600`);

  if (app.observeOnly !== undefined && typeof app.observeOnly !== 'boolean') fail(`${where}.observeOnly must be true or false`);
  // Older config files say `affectsStatus: false` for what is now `observeOnly: true`.
  if (app.affectsStatus !== undefined && typeof app.affectsStatus !== 'boolean') fail(`${where}.affectsStatus must be true or false`);

  const check = validateCheck(app.check, where);
  return {
    id: app.id,
    name: str(app.name),
    symbol,
    description: str(app.description),
    check,
    // Only needed for port/http checks; a process check already identifies the process.
    process: check.type === 'process' ? null : validateMatcher(app.process, `${where}.process`, { required: false }),
    start: str(app.start) || null,
    cwd: str(app.cwd) || null,
    startGraceSeconds: grace,
    // false: checked in the background and counted in the menu bar icon. true: checked only when the dashboard
    // asks (that is, while it's open), and left out of the menu bar.
    observeOnly: app.observeOnly === undefined ? app.affectsStatus === false : app.observeOnly,
  };
}

// Normalized app -> the compact JSON that is written to config.json.
function serializeApp(app: App): StoredApp {
  const out: Partial<StoredApp> = { id: app.id, name: app.name };
  if (app.symbol) out.symbol = app.symbol;
  if (app.description) out.description = app.description;
  const check: StoredApp['check'] = { ...app.check };
  if (check.expectStatus === undefined) delete check.expectStatus;
  if (!check.insecure) delete check.insecure;
  out.check = check;
  if (app.process) out.process = app.process;
  if (app.start) out.start = app.start;
  if (app.cwd) out.cwd = app.cwd;
  if (app.startGraceSeconds !== DEFAULT_GRACE_SECONDS) out.startGraceSeconds = app.startGraceSeconds;
  if (app.observeOnly) out.observeOnly = true;
  return out as StoredApp;
}

function validatePolling(polling: Raw | null | undefined, where = 'polling'): Polling {
  if (polling === undefined || polling === null) return { ...DEFAULT_POLLING };
  if (typeof polling !== 'object' || Array.isArray(polling)) fail(`${where} must be an object`);
  const out: Raw = {};
  for (const [key, fallback] of Object.entries(DEFAULT_POLLING)) {
    const legacy = LEGACY_POLLING_KEYS[key as keyof Polling];
    const given = polling[key] === undefined && legacy ? polling[legacy] : polling[key];
    const value = given === undefined ? fallback : given;
    const max = POLLING_MAX_SECONDS[key as keyof Polling];
    if (!Number.isInteger(value) || value < 1 || value > max) fail(`${where}.${key} must be a whole number of seconds, 1 to ${max}`);
    out[key] = value;
  }
  return out as Polling;
}

function validateLevel(level: Raw | null | undefined, where: string): SpaceLevel {
  if (!level || typeof level !== 'object' || Array.isArray(level)) fail(`${where} must be an object`);
  const { percent, bytes } = level;
  if ((percent === undefined) === (bytes === undefined)) fail(`${where} needs "percent" or "bytes", and not both`);
  if (percent !== undefined) {
    if (typeof percent !== 'number' || !(percent > 0 && percent <= 100)) fail(`${where}.percent must be more than 0 and at most 100`);
    return { percent };
  }
  if (!Number.isSafeInteger(bytes) || bytes < 1) fail(`${where}.bytes must be a whole number of bytes, 1 or more`);
  return { bytes };
}

// `driveBytes` is the size of the drive these are for, if it's connected right now: it lets a percentage be compared
// with an amount.
function validateLimits(limits: Raw | null | undefined, where: string, driveBytes: number | null = null): DiskLimits {
  if (!limits || typeof limits !== 'object' || Array.isArray(limits)) fail(`${where} must be an object`);
  const out = { cloudy: validateLevel(limits.cloudy, `${where}.cloudy`), stormy: validateLevel(limits.stormy, `${where}.stormy`) };
  const problem = orderProblem(out, driveBytes);
  if (problem) fail(`${where}: ${problem}`);
  return out;
}

function validateDiskLimits(raw: Raw | null | undefined, where = 'diskLimits'): Map<string, DiskLimits> {
  const out = new Map<string, DiskLimits>();
  if (raw === undefined || raw === null) return out;
  if (typeof raw !== 'object' || Array.isArray(raw)) fail(`${where} must be an object`);
  for (const [key, limits] of Object.entries(raw)) out.set(validateKey(key), validateLimits(limits as Raw, `${where}["${key}"]`));
  return out;
}

function validateTrackedDisks(raw: unknown, name = 'trackedDisks'): Set<string> {
  if (raw === undefined || raw === null) return new Set();
  if (!Array.isArray(raw)) fail(`${name} must be a list of drives`);
  return new Set(raw.map((key) => validateKey(key)));
}

// The extra names for the generated certificate, as the menu bar app sends them: every one must be a host name or an
// IP address (a bad one is refused here, where it can be reported, rather than skipped when the certificate is made).
const MAX_CERTIFICATE_NAMES = 20;
function validateCertificateNames(input: unknown): string[] {
  if (!Array.isArray(input)) fail('names must be a list');
  const names = new Set<string>();
  for (const entry of input) {
    const name = tidyName(entry);
    if (!name) fail(`${JSON.stringify(entry)} is not a host name or an IP address`);
    names.add(name);
  }
  if (names.size > MAX_CERTIFICATE_NAMES) fail(`at most ${MAX_CERTIFICATE_NAMES} names`);
  return [...names];
}

function validateDiskNicknames(raw: Raw | null | undefined, where = 'diskNicknames'): Map<string, string> {
  const out = new Map<string, string>();
  if (raw === undefined || raw === null) return out;
  if (typeof raw !== 'object' || Array.isArray(raw)) fail(`${where} must be an object`);
  for (const [key, value] of Object.entries(raw)) {
    const nickname = validateNickname(value, `${where}["${key}"]`);
    if (nickname) out.set(validateKey(key), nickname);
  }
  return out;
}

function validateDiskSymbols(raw: Raw | null | undefined, where = 'diskSymbols'): Map<string, string> {
  const out = new Map<string, string>();
  if (raw === undefined || raw === null) return out;
  if (typeof raw !== 'object' || Array.isArray(raw)) fail(`${where} must be an object`);
  for (const [key, value] of Object.entries(raw)) {
    const symbol = validateDiskSymbol(value, `${where}["${key}"]`);
    if (symbol) out.set(validateKey(key), symbol);
  }
  return out;
}

function validateDiskSymbol(value: unknown, where: string): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !Object.hasOwn(DISK_SYMBOLS, value)) fail(`${where} must be one of: ${Object.keys(DISK_SYMBOLS).join(', ')}`);
  return value;
}

function validateKey(key: unknown): string {
  if (typeof key !== 'string' || !key.trim() || key.length > 200) fail('the drive key must be 1 to 200 characters');
  return key;
}

function normalize(raw: Raw, baseDir = ROOT): Config {
  if (!raw || typeof raw !== 'object') fail('top level must be an object');
  const server = raw.server || {};
  const tls = server.tls || {};
  const port = server.port === undefined ? 8443 : server.port;
  if (!isPort(port)) fail('server.port must be 1-65535');
  const killScope = server.killScope === undefined ? 'any' : server.killScope;
  if (!KILL_SCOPES.includes(killScope)) fail(`server.killScope must be one of ${KILL_SCOPES.join(', ')}`);
  if (!Array.isArray(raw.apps)) fail('"apps" must be an array');

  const resolve = (p: string) => path.resolve(baseDir, p);
  const resolveOptional = (p: string | undefined) => (p ? resolve(p) : null);
  const seen = new Set<string>();
  return {
    server: {
      host: server.host || '0.0.0.0',
      port,
      sessionHours: Number.isFinite(server.sessionHours) ? server.sessionHours : 12,
      dataDir: resolve(server.dataDir || 'data'),
      // "any": quit any of your processes; "apps": only processes of configured apps; "off": never.
      killScope,
      allowConfigEdit: server.allowConfigEdit !== false,
      // false: the dashboard and the iOS app can look for updates but not install them
      allowUpdate: server.allowUpdate !== false,
      tls: {
        certFile: resolveOptional(tls.cert),
        keyFile: resolveOptional(tls.key),
        altNames: Array.isArray(tls.altNames) ? tls.altNames.map(String) : [],
      },
    },
    apps: raw.apps.map((app: Raw, i: number) => validateApp(app, `apps[${i}]`, seen)),
    polling: validatePolling(raw.polling),
    diskLimits: validateDiskLimits(raw.diskLimits),
    trackedDisks: validateTrackedDisks(raw.trackedDisks),
    stormyIfDisconnected: validateTrackedDisks(raw.stormyIfDisconnected, 'stormyIfDisconnected'),
    diskNicknames: validateDiskNicknames(raw.diskNicknames),
    diskSymbols: validateDiskSymbols(raw.diskSymbols),
  };
}

function readRaw(file: string): Raw {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    throw new Error(`config: cannot read ${file}: ${(err as Error).message}`);
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`config: ${file} is not valid JSON: ${(err as Error).message}`);
  }
}

function loadConfig(file = path.join(ROOT, 'config.json')) {
  return normalize(readRaw(file), path.dirname(file));
}

const DEFAULT_RAW: Raw = { server: { host: '0.0.0.0', port: 8443 }, apps: [] };

// Holds the live config and persists app edits made from the web UI back to config.json.
class ConfigStore {
  file: string;
  raw: Raw;
  config: Config;

  constructor(file: string = path.join(ROOT, 'config.json')) {
    this.file = file;
    if (!fs.existsSync(file)) {
      fs.writeFileSync(file, `${JSON.stringify(DEFAULT_RAW, null, 2)}\n`);
      console.log(`Created ${file}`);
    }
    this.raw = readRaw(file);
    this.config = normalize(this.raw, path.dirname(file));
  }

  get apps(): App[] {
    return this.config.apps;
  }

  // Raw (as-stored) app definitions, for pre-filling the editor.
  rawApps(): StoredApp[] {
    return this.config.apps.map(serializeApp);
  }

  get polling(): Polling {
    return this.config.polling;
  }

  diskLimits(key: string): DiskLimits | null {
    return this.config.diskLimits.get(key) ?? null;
  }

  isTracked(key: string): boolean {
    return this.config.trackedDisks.has(key);
  }

  // Whether the drive is set to stay listed (and be stormy) when it is unplugged. That only counts while it is tracked.
  isStormyIfDisconnected(key: string): boolean {
    return this.config.stormyIfDisconnected.has(key);
  }

  // The drives to keep listed, as they were last read, when they are unplugged: tracked, and set to be stormy then.
  keptWhenDisconnected(): Set<string> {
    return new Set([...this.config.stormyIfDisconnected].filter((key) => this.config.trackedDisks.has(key)));
  }

  // The nickname chosen for a drive, or null if none was (see defaultNickname).
  diskNickname(key: string): string | null {
    return this.config.diskNicknames.get(key) ?? null;
  }

  // The symbol chosen for a drive, or null if none was (see autoDiskSymbol).
  diskSymbol(key: string): string | null {
    return this.config.diskSymbols.get(key) ?? null;
  }

  // Sets what is kept for one drive, in one write: its limits (`null`: back to the defaults), whether it is tracked in
  // the menu bar, whether it is stormy when unplugged, and its nickname and symbol (`undefined`: leave it as it is; blank
  // or `null`: back to the default). `driveBytes`: see validateLimits().
  setDisk(
    key: unknown,
    { limits: input, tracked, stormyIfDisconnected: stormyInput, nickname: nicknameInput, symbol: symbolInput }: { limits: Raw | null; tracked: unknown; stormyIfDisconnected?: unknown; nickname?: unknown; symbol?: unknown },
    driveBytes: number | null = null,
  ): { limits: DiskLimits | null; tracked: boolean; stormyIfDisconnected: boolean; nickname: string | null; symbol: string | null } {
    const name = validateKey(key);
    if (typeof tracked !== 'boolean') fail('"tracked" must be true or false');
    if (stormyInput !== undefined && typeof stormyInput !== 'boolean') fail('"stormyIfDisconnected" must be true or false');
    const stormyIfDisconnected = stormyInput ?? this.isStormyIfDisconnected(name);
    const limits = input === null ? null : validateLimits(input, 'limits', driveBytes);
    const nickname = nicknameInput === undefined ? this.diskNickname(name) : validateNickname(nicknameInput, 'nickname');
    const symbol = symbolInput === undefined ? this.diskSymbol(name) : validateDiskSymbol(symbolInput, 'symbol');
    const allLimits = new Map(this.config.diskLimits);
    if (limits) allLimits.set(name, limits);
    else allLimits.delete(name);
    const allTracked = new Set(this.config.trackedDisks);
    if (tracked) allTracked.add(name);
    else allTracked.delete(name);
    const allStormy = new Set(this.config.stormyIfDisconnected);
    if (stormyIfDisconnected) allStormy.add(name);
    else allStormy.delete(name);
    const allNicknames = new Map(this.config.diskNicknames);
    if (nickname) allNicknames.set(name, nickname);
    else allNicknames.delete(name);
    const allSymbols = new Map(this.config.diskSymbols);
    if (symbol) allSymbols.set(name, symbol);
    else allSymbols.delete(name);
    const { diskLimits: _limits, trackedDisks: _tracked, stormyIfDisconnected: _stormy, diskNicknames: _nicknames, diskSymbols: _symbols, ...rest } = this.raw;
    this.write({
      ...rest,
      ...(allLimits.size ? { diskLimits: Object.fromEntries(allLimits) } : {}),
      ...(allTracked.size ? { trackedDisks: [...allTracked] } : {}),
      ...(allStormy.size ? { stormyIfDisconnected: [...allStormy] } : {}),
      ...(allNicknames.size ? { diskNicknames: Object.fromEntries(allNicknames) } : {}),
      ...(allSymbols.size ? { diskSymbols: Object.fromEntries(allSymbols) } : {}),
    });
    return { limits, tracked, stormyIfDisconnected, nickname, symbol };
  }

  // Validates the full candidate config first; nothing changes on disk or in memory if it is invalid.
  write(candidate: Raw): void {
    const config = normalize(candidate, path.dirname(this.file));
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(candidate, null, 2)}\n`);
    fs.renameSync(tmp, this.file);
    this.raw = candidate;
    this.config = config;
  }

  commit(apps: StoredApp[]): void {
    this.write({ ...this.raw, apps });
  }

  setPolling(input: Raw): Polling {
    const polling = validatePolling(input, 'polling');
    this.write({ ...this.raw, polling });
    return polling;
  }

  // The extra names the generated certificate is made for (`server.tls.altNames`). Takes effect when the server restarts.
  setCertificateNames(input: unknown): string[] {
    const altNames = validateCertificateNames(input);
    const server: Raw = { ...this.raw.server };
    const tls: Raw = { ...server.tls };
    if (altNames.length) tls.altNames = altNames;
    else delete tls.altNames;
    if (Object.keys(tls).length) server.tls = tls;
    else delete server.tls;
    this.write({ ...this.raw, server });
    return altNames;
  }

  upsert(id: string, appInput: Raw): StoredApp {
    if (!appInput || typeof appInput !== 'object') fail('app must be an object');
    if (appInput.id !== id) fail('app.id does not match the URL');
    const candidate = validateApp(appInput, 'app', new Set());
    const apps = this.rawApps();
    const i = apps.findIndex((a) => a.id === id);
    const serialized = serializeApp(candidate);
    if (i >= 0) apps[i] = serialized;
    else apps.push(serialized);
    this.commit(apps);
    return serialized;
  }

  remove(id: string): boolean {
    const apps = this.rawApps();
    const next = apps.filter((a) => a.id !== id);
    if (next.length === apps.length) return false;
    this.commit(next);
    return true;
  }
}

export { loadConfig, normalize, serializeApp, ConfigStore };
