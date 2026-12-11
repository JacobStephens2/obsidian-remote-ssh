import { afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { createRequire } from 'node:module';
import { buildSync } from 'esbuild';
import * as obsidian from '../__mocks__/obsidian';
import { DEFAULT_SETTINGS } from '../../src/constants';
import type { AdapterManager } from '../../src/adapter/AdapterManager';
import type { AdapterTransport, RpcConnectionHandle } from '../../src/ConnectionManager';
import { fileStat } from './watchRpc';

export class TFile {
  name: string;
  stat = { size: 4, mtime: 1000, ctime: 1000 };
  constructor(public vault: unknown, public path: string) { this.name = path.split('/').pop()!; }
}
class TFolder {
  name: string;
  children: (TFile | TFolder)[] = [];
  constructor(public vault: unknown, public path: string) { this.name = path.split('/').pop()!; }
  isRoot() { return this.path === ''; }
}

// Use production's CommonJS live-property imports: native ESM fs snapshots
// would hide self-interception by the compatibility patch.
const bundle = buildSync({
  entryPoints: ['src/adapter/AdapterManager.ts'], bundle: true, write: false,
  format: 'cjs', platform: 'node', target: 'node18', external: ['obsidian', 'ssh2'],
}).outputFiles[0].text;
const nodeRequire = createRequire(import.meta.url);
export const cleanup: (() => void)[] = [];
afterEach(() => { cleanup.splice(0).reverse().forEach(f => f()); vi.useRealTimers(); });

export function createAdapterManagerHarness(settings = {}, eligible = true, filesystemBacked = true, queueDisk = fs.promises) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'adapter-lifetime-'));
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const events: ((event: string, filename: string | null) => void)[] = [];
  const close = vi.fn();
  const surface = { ...fs, promises: { ...fs.promises }, watch: vi.fn((_root, _opts, cb) => {
    events.push(cb); return { close };
  }) };
  const module = { exports: {} as { AdapterManager: typeof AdapterManager } };
  new Function('require', 'module', 'exports', bundle)((id: string) => {
    if (id === 'fs') return surface;
    if (id === 'fs/promises') return surface.promises;
    if (id === 'node:fs/promises') return queueDisk;
    if (id === 'obsidian') return { ...obsidian, TFile, TFolder };
    return nodeRequire(id);
  }, module, module.exports);
  const adapter = new obsidian.FileSystemAdapter();
  adapter.setBasePath(root);
  const folder = new TFolder(null, '');
  const note = new TFile(null, 'note.md');
  folder.children.push(note);
  const fileMap: Record<string, TFile | TFolder> = { '': folder, 'note.md': note };
  const vault = { adapter: filesystemBacked ? adapter : {}, configDir: '.custom', fileMap,
    getName: () => 'shadow', getRoot: () => folder,
    getAbstractFileByPath: (p: string) => fileMap[p] ?? null, trigger: vi.fn() };
  const remote = {
    stat: vi.fn(async (_path: string) => fileStat),
    readBinary: vi.fn(async () => Buffer.from('warm')),
    writeBinary: vi.fn(async (_path: string, _data: Buffer) => {}), mkdirp: vi.fn(async () => {}),
    remove: vi.fn(async () => {}), exists: vi.fn(async () => true),
  };
  const conn = {
    activeRemoteBasePath: '/remote', activeProfile: { id: 'p' },
    rpcConnection: null as RpcConnectionHandle | null,
    fsClient: remote,
    getAdapterTransport(): AdapterTransport {
      return {
        client: this.fsClient as unknown as AdapterTransport['client'],
        remoteBasePath: this.rpcConnection ? '' : this.activeRemoteBasePath,
        rpcConnection: this.rpcConnection,
      };
    },
  };
  const mgr = new module.exports.AdapterManager(
    { vault } as never, { id: 'remote-ssh' } as never, conn as never,
    { startPolling: vi.fn() } as never,
    () => ({ ...DEFAULT_SETTINGS, autoConnectProfileId: eligible ? 'p' : null, ...settings }),
  );
  vi.stubGlobal('window', { require: (id: string) => id === 'fs' ? surface : nodeRequire(id),
    setTimeout: (cb, ms) => setTimeout(cb, ms), clearTimeout: h => clearTimeout(h) });
  cleanup.push(() => vi.unstubAllGlobals());
  cleanup.push(() => mgr.restore());
  return { mgr, root, surface, remote, adapter, vault, events, close, conn };
}
