// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { createRequire } from 'node:module';
import { buildSync } from 'esbuild';
import * as obsidian from './__mocks__/obsidian';
import { DEFAULT_SETTINGS } from '../src/constants';
import type { AdapterManager } from '../src/adapter/AdapterManager';
import type { AdapterTransport, RpcConnectionHandle } from '../src/ConnectionManager';
import { deferred } from './helpers/deferred';
import { fileStat, makeWatchRpc } from './helpers/watchRpc';

vi.mock('../src/ui/RemoteTerminalView', () => ({
  RemoteTerminalView: class {},
  VIEW_TYPE_REMOTE_TERMINAL: 'remote-terminal',
}));

class TFile {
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
const cleanup: (() => void)[] = [];
afterEach(() => { cleanup.splice(0).reverse().forEach(f => f()); vi.useRealTimers(); });

function harness(settings = {}, eligible = true, filesystemBacked = true, queueDisk = fs.promises) {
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
    writeBinary: vi.fn(async () => {}), mkdirp: vi.fn(async () => {}),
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

describe('AdapterManager fs.changed lifetime', () => {
  it('recovery waits for a patch started during its handoff', async () => {
    const entered = deferred<void>();
    const resume = deferred<void>();
    const queueDisk = {
      ...fs.promises,
      readFile: async (...args: Parameters<typeof fs.promises.readFile>) => {
        entered.resolve();
        await resume.promise;
        return fs.promises.readFile(...args);
      },
    };
    const h = harness({}, false, true, queueDisk as typeof fs.promises);
    const run = {};
    h.mgr.pauseForReconnect(run);
    const rpc = makeWatchRpc();
    const watch = deferred<{ subscriptionId: string }>();
    rpc.call.mockReturnValueOnce(watch.promise);
    h.conn.rpcConnection = rpc.connection;
    const recovered = vi.fn();
    const handoff = h.mgr.handoffReconnect(run, h.conn.getAdapterTransport()).then(recovered);
    const patch = h.mgr.patch();
    await entered.promise;
    try {
      resume.resolve();
      await vi.waitFor(() => expect(rpc.call).toHaveBeenCalledExactlyOnceWith('fs.watch', { path: '', recursive: true }));
      expect(recovered).not.toHaveBeenCalled();
    } finally {
      watch.resolve({ subscriptionId: 'sub-1' });
      await Promise.all([patch, handoff]);
    }
  });

  it('keeps the recovered watch when an older daemon restart settles', async () => {
    type ReconnectOptions = Parameters<import('../src/ConnectionManager').ConnectionManager['startReconnect']>[0];
    const { default: RemoteSshPlugin } = await import('../src/main');
    const h = harness({}, false);
    const initial = makeWatchRpc('initial');
    const recovered = makeWatchRpc('recovered');
    const stale = makeWatchRpc('stale');
    const stopped = deferred<void>();
    h.conn.rpcConnection = initial.connection;
    const conn = Object.assign(h.conn, {
      daemonDeployer: { stop: () => stopped.promise },
      isAlive: () => true,
      startRpcSession: async () => { h.conn.rpcConnection = stale.connection; },
      startReconnect: async ({ handoff, onState }: ReconnectOptions) => {
        h.conn.rpcConnection?.close();
        h.conn.rpcConnection = recovered.connection;
        await handoff(h.conn.getAdapterTransport());
        onState({ kind: 'recovered' });
      },
    });
    expect(await h.mgr.patch()).toBe(true);
    const plugin = new RemoteSshPlugin(new obsidian.App() as never);
    const dependencies = plugin as unknown as {
      conn: typeof conn;
      adapterMgr: typeof h.mgr;
      settings: { reconnectMaxRetries: number };
      startReconnect(): Promise<void>;
    };
    dependencies.conn = conn;
    dependencies.adapterMgr = h.mgr;
    dependencies.settings = { reconnectMaxRetries: 1 };
    const restarting = plugin.restartDaemon();
    try {
      await dependencies.startReconnect();
      expect(recovered.notifications.size).toBe(1);
    } finally {
      stopped.resolve();
      await restarting.catch(() => undefined);
    }
    recovered.notify({ subscriptionId: 'recovered', path: 'live.md', event: 'created' });
    await vi.waitFor(() => expect(h.vault.fileMap['live.md']).toBeInstanceOf(TFile));
  });

  it('flushes edits acknowledged during daemon restart', async () => {
    const { default: RemoteSshPlugin } = await import('../src/main');
    const h = harness({}, false);
    const replay = vi.spyOn(h.mgr, 'replayOfflineQueue');
    const first = makeWatchRpc('old');
    const replacement = makeWatchRpc('new');
    const watch = deferred<{ subscriptionId: string }>();
    replacement.call.mockReturnValueOnce(watch.promise);
    h.conn.rpcConnection = first.connection;
    const conn = Object.assign(h.conn, {
      daemonDeployer: null,
      isAlive: () => true,
      startRpcSession: async () => { h.conn.rpcConnection = replacement.connection; },
    });
    expect(await h.mgr.patch()).toBe(true);
    const plugin = new RemoteSshPlugin(new obsidian.App() as never);
    const dependencies = plugin as unknown as { conn: typeof conn; adapterMgr: typeof h.mgr };
    dependencies.conn = conn;
    dependencies.adapterMgr = h.mgr;
    const restarting = plugin.restartDaemon();
    try {
      await vi.waitFor(() => expect(replacement.call).toHaveBeenCalledExactlyOnceWith(
        'fs.watch', { path: '', recursive: true },
      ));
      await h.mgr.dataAdapter!.write('note.md', 'saved during restart');
      expect(h.remote.writeBinary).not.toHaveBeenCalled();
    } finally {
      watch.resolve({ subscriptionId: 'new' });
      await restarting;
    }
    await vi.waitFor(() => expect(h.remote.writeBinary).toHaveBeenCalledOnce());
    await replay.mock.results[0].value;
  });

  it('replays edits accepted while a manual daemon restart is in progress', async () => {
    const { default: RemoteSshPlugin } = await import('../src/main');
    const h = harness({}, false);
    const replay = vi.spyOn(h.mgr, 'replayOfflineQueue');
    const first = makeWatchRpc('old');
    const replacement = makeWatchRpc('new');
    const deploymentStarted = deferred<void>();
    const completeDeployment = deferred<void>();
    h.conn.rpcConnection = first.connection;
    const conn = Object.assign(h.conn, {
      daemonDeployer: null,
      isAlive: () => true,
      startRpcSession: async () => {
        deploymentStarted.resolve();
        await completeDeployment.promise;
        h.conn.rpcConnection = replacement.connection;
      },
    });
    expect(await h.mgr.patch()).toBe(true);
    const plugin = new RemoteSshPlugin(new obsidian.App() as never);
    const dependencies = plugin as unknown as { conn: typeof conn; adapterMgr: typeof h.mgr };
    dependencies.conn = conn;
    dependencies.adapterMgr = h.mgr;

    const restarting = plugin.restartDaemon();
    await deploymentStarted.promise;
    try {
      await h.mgr.dataAdapter!.write('during-restart.md', 'queued edit');
      expect(h.remote.writeBinary).not.toHaveBeenCalled();
    } finally {
      completeDeployment.resolve();
      await restarting;
    }

    await vi.waitFor(() => expect(h.remote.writeBinary).toHaveBeenCalledOnce());
    expect(h.remote.writeBinary.mock.calls[0].slice(0, 2)).toEqual([
      'during-restart.md', Buffer.from('queued edit'),
    ]);
    await replay.mock.results[0].value;
  });

  it('reacquires the patched adapter watch after a manual daemon restart', async () => {
    const { default: RemoteSshPlugin } = await import('../src/main');
    const h = harness({}, false);
    const first = makeWatchRpc('old');
    const replacement = makeWatchRpc('new');
    h.conn.rpcConnection = first.connection;
    const conn = Object.assign(h.conn, {
      daemonDeployer: null,
      isAlive: () => true,
      startRpcSession: async () => { h.conn.rpcConnection = replacement.connection; },
    });

    expect(await h.mgr.patch()).toBe(true);
    await vi.waitFor(() => expect(first.call).toHaveBeenCalledWith(
      'fs.watch', { path: '', recursive: true },
    ));
    const plugin = new RemoteSshPlugin(new obsidian.App() as never);
    const dependencies = plugin as unknown as { conn: typeof conn; adapterMgr: typeof h.mgr };
    dependencies.conn = conn;
    dependencies.adapterMgr = h.mgr;

    await plugin.restartDaemon();

    await vi.waitFor(() => expect(replacement.call).toHaveBeenCalledExactlyOnceWith(
      'fs.watch', { path: '', recursive: true },
    ));
    replacement.notify({ subscriptionId: 'new', path: 'after-restart.md', event: 'created' });
    await vi.waitFor(() => expect(h.vault.fileMap['after-restart.md']).toBeInstanceOf(TFile));
  });

  it('recovery waits for watch when handoff arrives during patch installation', async () => {
    const entered = deferred<void>();
    const resume = deferred<void>();
    const queueDisk = {
      ...fs.promises,
      readFile: async (...args: Parameters<typeof fs.promises.readFile>) => {
        entered.resolve();
        await resume.promise;
        return fs.promises.readFile(...args);
      },
    };
    const h = harness({}, false, true, queueDisk as typeof fs.promises);
    const patch = h.mgr.patch();
    await entered.promise;
    const run = {};
    h.mgr.pauseForReconnect(run);
    const rpc = makeWatchRpc();
    const watch = deferred<{ subscriptionId: string }>();
    rpc.call.mockReturnValueOnce(watch.promise);
    h.conn.rpcConnection = rpc.connection;
    const recovered = vi.fn();
    const handoff = h.mgr.handoffReconnect(run, h.conn.getAdapterTransport()).then(recovered);
    try {
      resume.resolve();
      await vi.waitFor(() => expect(rpc.call).toHaveBeenCalledExactlyOnceWith('fs.watch', { path: '', recursive: true }));
      expect(recovered).not.toHaveBeenCalled();
    } finally {
      watch.resolve({ subscriptionId: 'sub-1' });
      await Promise.all([patch, handoff]);
    }
  });

  it('releases a late subscription and its deferred stat across restores and repatches on the same RPC', async () => {
    const h = harness({}, false);
    const rpc = makeWatchRpc('live');
    h.conn.rpcConnection = rpc.connection;
    const watch = deferred<{ subscriptionId: string }>();
    rpc.call.mockReturnValueOnce(watch.promise);
    expect(await h.mgr.patch()).toBe(true);
    const retired = rpc.onNotification.mock.calls[0][1];
    rpc.notify({ subscriptionId: 'old', path: 'old.md', event: 'created' });
    h.mgr.restore();
    expect(rpc.notifications.size).toBe(0);

    expect(await h.mgr.patch()).toBe(true);
    const stat = deferred<typeof fileStat>();
    h.remote.stat.mockReturnValueOnce(stat.promise);
    rpc.notify({ subscriptionId: 'live', path: 'deferred.md', event: 'created' });
    expect(h.remote.stat).toHaveBeenCalledExactlyOnceWith('deferred.md');
    h.mgr.restore();
    expect(await h.mgr.patch()).toBe(true);

    watch.resolve({ subscriptionId: 'old' });
    stat.resolve(fileStat);
    await watch.promise;
    await stat.promise;
    retired({ subscriptionId: 'old', path: 'retired.md', event: 'created' });
    rpc.notify({ subscriptionId: 'old', path: 'retired.md', event: 'created' });
    rpc.notify({ subscriptionId: 'live', path: 'replacement.md', event: 'created' });
    await vi.waitFor(() => expect(h.vault.fileMap['replacement.md']).toBeInstanceOf(TFile));

    expect(h.remote.stat.mock.calls).toEqual([['deferred.md'], ['replacement.md']]);
    expect(h.vault.trigger).toHaveBeenCalledExactlyOnceWith('create', h.vault.fileMap['replacement.md']);
    expect(rpc.call).toHaveBeenCalledWith('fs.unwatch', { subscriptionId: 'old' });
    expect(rpc.call).toHaveBeenCalledWith('fs.unwatch', { subscriptionId: 'live' });
  });

  it('preserves Client ID mapping and writer echo suppression from initial SFTP through RPC and back', async () => {
    const h = harness({ clientId: 'my-client' }, false);
    await h.mgr.patch();
    const adapter = h.mgr.dataAdapter!;
    await adapter.write('own.md', 'writer edit');
    expect(h.remote.writeBinary.mock.calls[0][0]).toBe('/remote/own.md');
    h.vault.trigger.mockClear();

    const rpc = makeWatchRpc();
    const watch = deferred<{ subscriptionId: string }>();
    const rebound = { ...h.remote, stat: vi.fn(async (_path: string) => ({ ...fileStat, mtime: 5000 })) };
    const privatePath = '.custom/user/my-client/workspace.json';
    rpc.call.mockImplementationOnce(() => {
      rpc.notify({ subscriptionId: 'sub-1', path: 'own.md', event: 'modified' });
      rpc.notify({ subscriptionId: 'sub-1', path: privatePath, event: 'created' });
      return watch.promise;
    });
    const recover = {};
    h.mgr.pauseForReconnect(recover);
    h.conn.rpcConnection = rpc.connection;
    h.conn.fsClient = rebound;
    const handoff = vi.fn();
    const recovering = h.mgr.handoffReconnect(recover, h.conn.getAdapterTransport()).then(handoff);
    await Promise.resolve();
    expect(handoff).not.toHaveBeenCalled();
    await expect(adapter.stat('note.md')).rejects.toThrow(/reconnect/i);
    watch.resolve({ subscriptionId: 'sub-1' });
    await recovering;
    expect(adapter.isReconnecting()).toBe(true);
    expect(h.mgr.dataAdapter).toBe(adapter);
    expect(rebound.stat).toHaveBeenCalledExactlyOnceWith(privatePath);
    expect(h.vault.fileMap['.custom/workspace.json']).toMatchObject({ stat: { mtime: 5000, ctime: 5000 } });
    expect(h.vault.trigger.mock.calls.map(([event]) => event)).toEqual(['create', 'create']);

    const toSftp = {};
    h.mgr.pauseForReconnect(toSftp);
    expect(rpc.notifications.size).toBe(0);
    expect(rpc.call).toHaveBeenLastCalledWith('fs.unwatch', { subscriptionId: 'sub-1' });
    h.conn.rpcConnection = null;
    h.conn.fsClient = h.remote;
    await h.mgr.handoffReconnect(toSftp, h.conn.getAdapterTransport());
    h.mgr.finishReconnect(toSftp);
    await adapter.stat('note.md');
    expect(h.remote.stat).toHaveBeenLastCalledWith('/remote/note.md');
    expect(rpc.call.mock.calls.map(([method]) => method)).toEqual(['fs.watch', 'fs.unwatch']);
  });

  it.each(['before', 'after'])('uses only the recovered RPC when installation finishes %s handoff', async (install) => {
    const entered = deferred<void>();
    const resume = deferred<void>();
    const queueDisk = { ...fs.promises, readFile: async (...args: Parameters<typeof fs.promises.readFile>) => {
      entered.resolve();
      await resume.promise;
      return fs.promises.readFile(...args);
    }};
    const h = harness({}, false, true, queueDisk as typeof fs.promises);
    const oldRpc = makeWatchRpc('old');
    const newRpc = makeWatchRpc('new');
    h.conn.rpcConnection = oldRpc.connection;
    const patch = h.mgr.patch();
    await entered.promise;
    const run = {};
    h.mgr.pauseForReconnect(run);
    const completePatch = async () => {
      resume.resolve();
      expect(await patch).toBe(true);
    };
    if (install === 'before') {
      await completePatch();
      expect(oldRpc.call).not.toHaveBeenCalled();
      expect(h.mgr.dataAdapter!.isReconnecting()).toBe(true);
    }
    h.conn.rpcConnection = newRpc.connection;
    h.conn.fsClient = { ...h.remote, stat: vi.fn(async () => ({ ...fileStat, mtime: 9000 })) };
    const handoff = h.mgr.handoffReconnect(run, h.conn.getAdapterTransport());
    if (install === 'after') await completePatch();
    await handoff;

    expect(oldRpc.call).not.toHaveBeenCalled();
    expect(newRpc.call).toHaveBeenCalledExactlyOnceWith('fs.watch', { path: '', recursive: true });
    newRpc.notify({ subscriptionId: 'new', path: 'fresh.md', event: 'created' });
    await vi.waitFor(() => expect(h.vault.fileMap['fresh.md']).toMatchObject({ stat: { mtime: 9000 } }));
  });

  it('ignores a retired reconnect handoff after restoring and patching again', async () => {
    const h = harness({}, false);
    await h.mgr.patch();
    const stale = {};
    h.mgr.pauseForReconnect(stale);
    h.mgr.restore();
    await h.mgr.patch();
    const rpc = makeWatchRpc();
    await h.mgr.handoffReconnect(stale, { ...h.conn.getAdapterTransport(), rpcConnection: rpc.connection, remoteBasePath: '' });
    expect(rpc.call).not.toHaveBeenCalled();
    await h.mgr.dataAdapter!.stat('note.md');
    expect(h.remote.stat).toHaveBeenCalledExactlyOnceWith('/remote/note.md');
  });
});

describe('AdapterManager filesystem lifetime', () => {
  it('does not let an interrupted queue open replace the live queue', async () => {
    let release!: () => void;
    let entered!: () => void;
    const began = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    let first = true;
    const queueDisk = { ...fs.promises, readFile: async (...args: Parameters<typeof fs.promises.readFile>) => {
      if (!first) return fs.promises.readFile(...args);
      first = false;
      let value: Awaited<ReturnType<typeof fs.promises.readFile>> | undefined;
      let failure: unknown;
      try { value = await fs.promises.readFile(...args); } catch (e) { failure = e; }
      entered();
      await gate;
      if (failure) throw failure;
      return value!;
    }};
    const h = harness({}, true, true, queueDisk as typeof fs.promises);
    const old = h.mgr.patch();
    await began;
    h.mgr.restore();
    expect(await h.mgr.patch()).toBe(true);
    const da = h.mgr.dataAdapter!;
    da.setReconnecting(true);
    await da.write('queued.md', 'offline edit');
    da.setReconnecting(false);
    release();
    expect(await old).toBe(false);
    await h.mgr.replayOfflineQueue('after-reconnect');
    expect(h.remote.writeBinary).toHaveBeenCalledOnce();
    expect(h.remote.writeBinary.mock.calls[0].slice(0, 2)).toEqual(['/remote/queued.md', Buffer.from('offline edit')]);
  });

  it.each([[false, true], [true, false]])('keeps ordinary adapters when eligible=%s filesystem=%s', async (eligible, disk) => {
    const h = harness({}, eligible, disk);
    expect(await h.mgr.patch()).toBe(true);
    expect(h.surface.watch).not.toHaveBeenCalled();
    expect(h.surface.existsSync(path.join(h.root, 'note.md'))).toBe(false);
    expect(await h.mgr.dataAdapter!.read('note.md')).toBe('warm');
    expect(fs.existsSync(path.join(h.root, 'note.md'))).toBe(false);
  });

  it.each([
    [false, true], [true, false], [false, false],
  ])('keeps switches independent: write-back=%s Node patch=%s', async (localWriteBack, fsModulePatch) => {
    const h = harness({ localWriteBack, fsModulePatch });
    expect(await h.mgr.patch()).toBe(true);
    expect(h.surface.watch).toHaveBeenCalledTimes(localWriteBack ? 1 : 0);
    expect(h.surface.existsSync(path.join(h.root, 'note.md'))).toBe(fsModulePatch);
  });

  it('scans physical files, suppresses mirrored echoes, reflects raw writes and preserves edits', async () => {
    const h = harness();
    await h.mgr.patch();
    vi.useFakeTimers();
    h.events[0]('change', null);
    await vi.advanceTimersByTimeAsync(800);
    expect(h.remote.writeBinary).not.toHaveBeenCalled();
    expect(h.remote.readBinary).not.toHaveBeenCalled();
    await h.surface.promises.readFile(path.join(h.root, 'note.md'), 'utf8');
    h.events[0]('change', 'note.md');
    await vi.advanceTimersByTimeAsync(800);
    expect(h.remote.writeBinary).not.toHaveBeenCalled();
    fs.writeFileSync(path.join(h.root, 'note.md'), 'user edit');
    fs.writeFileSync(path.join(h.root, 'new.md'), 'new note');
    fs.mkdirSync(path.join(h.root, '.custom'), { recursive: true });
    fs.writeFileSync(path.join(h.root, '.custom', 'app.json'), '{}');
    fs.writeFileSync(path.join(h.root, 'ignored.tmp'), 'temp');
    h.events[0]('change', null);
    await vi.advanceTimersByTimeAsync(400);
    expect(h.remote.writeBinary).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(400);
    expect(h.remote.writeBinary).toHaveBeenCalledTimes(2);
    expect(h.remote.writeBinary.mock.calls[0].slice(0, 2)).toEqual(['/remote/new.md', Buffer.from('new note')]);
    expect(h.vault.fileMap['new.md']).toBeInstanceOf(TFile);
    fs.rmSync(path.join(h.root, 'new.md'));
    h.events[0]('rename', 'new.md');
    await vi.advanceTimersByTimeAsync(400);
    expect(h.remote.remove).toHaveBeenCalledWith('/remote/new.md');
    h.mgr.restore();
    expect(fs.readFileSync(path.join(h.root, 'note.md'), 'utf8')).toBe('user edit');
    h.events[0]('change', 'note.md');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not materialise late reads into a restored or replacement lifetime', async () => {
    const h = harness();
    await h.mgr.patch();
    let finish!: (data: Buffer) => void;
    h.remote.readBinary.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const old = h.surface.promises.readFile(path.join(h.root, 'note.md')).catch(e => e.code);
    h.mgr.restore();
    await h.mgr.patch();
    finish(Buffer.from('late'));
    expect(await old).toBe('ENOENT');
    expect(fs.existsSync(path.join(h.root, 'note.md'))).toBe(false);
    h.mgr.restore();
  });

  it.each([{ fsCacheMB: 0 }, { fsCacheMaxFileMB: 0 }])('refuses oversized async reads before fetching: %j', async limits => {
    const h = harness(limits);
    await h.mgr.patch();
    await expect(h.surface.promises.readFile(path.join(h.root, 'note.md'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(h.remote.readBinary).not.toHaveBeenCalled();
    expect(() => h.surface.readFileSync(path.join(h.root, 'note.md'))).toThrow();
    expect(h.remote.readBinary).not.toHaveBeenCalled();
  });

  it('unwinds a failed core installation and can patch again', async () => {
    const h = harness();
    const getName = h.vault.getName;
    h.vault.getName = () => { throw new Error('core failure'); };
    expect(await h.mgr.patch()).toBe(false);
    expect(h.mgr.dataAdapter).toBeNull();
    expect(h.surface.watch).not.toHaveBeenCalled();
    h.vault.getName = getName;
    expect(await h.mgr.patch()).toBe(true);
  });

  it('degrades independently when watching or Node patch activation fails', async () => {
    const h = harness();
    h.surface.watch.mockImplementation(() => { throw new Error('watch unavailable'); });
    const original = h.surface.readFileSync;
    Object.defineProperty(h.surface, 'statSync', { value: h.surface.statSync, writable: false });
    expect(await h.mgr.patch()).toBe(true);
    expect(h.surface.readFileSync).toBe(original);
    expect(obsidian.recordedNotices().some(s => s.includes('local writes cannot be watched'))).toBe(true);
    expect(await h.mgr.dataAdapter!.read('note.md')).toBe('warm');
    h.mgr.restore();
    expect(fs.existsSync(path.join(h.root, 'note.md'))).toBe(false);
  });

  it('continues restoring after an unwatch failure', async () => {
    const h = harness();
    const rpc = makeWatchRpc();
    h.conn.rpcConnection = rpc.connection;
    await h.mgr.patch();
    await h.mgr.dataAdapter!.read('note.md');
    rpc.call.mockRejectedValueOnce(new Error('unwatch failure'));
    h.mgr.restore();
    expect(rpc.call).toHaveBeenLastCalledWith('fs.unwatch', { subscriptionId: 'sub-1' });
    expect(h.mgr.isPatched()).toBe(false);
    expect(h.mgr.dataAdapter).toBeNull();
    expect(h.close).toHaveBeenCalled();
    expect(h.surface.existsSync(path.join(h.root, 'note.md'))).toBe(false);
  });

  it('keeps compatibility across transient client replacement and stops queued pushes on restore', async () => {
    const h = harness();
    await h.mgr.patch();
    const da = h.mgr.dataAdapter!;
    const replacement = { ...h.remote, writeBinary: vi.fn(async () => {}) };
    da.setReconnecting(true);
    da.swapClient(replacement as never);
    da.setReconnecting(false);
    expect(h.mgr.dataAdapter).toBe(da);
    expect(h.surface.watch).toHaveBeenCalledTimes(1);
    vi.useFakeTimers();
    let finish!: () => void;
    replacement.writeBinary.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    for (const name of ['a.md', 'b.md']) {
      fs.writeFileSync(path.join(h.root, name), name);
      h.events[0]('change', name);
    }
    await vi.advanceTimersByTimeAsync(800);
    expect(replacement.writeBinary).toHaveBeenCalledTimes(1);
    h.mgr.restore();
    finish();
    await vi.advanceTimersByTimeAsync(2000);
    expect(replacement.writeBinary).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps a materialised cache write inside the shadow vault when the path resolves outside it', async () => {
    const h = harness();
    await h.mgr.patch();
    const outsideName = `escaped-${path.basename(h.root)}.txt`;
    const victim = path.resolve(h.root, '..', outsideName);
    cleanup.push(() => fs.rmSync(victim, { force: true }));
    const absoluteVictim = path.join(os.tmpdir(), `abs-${outsideName}`);
    cleanup.push(() => fs.rmSync(absoluteVictim, { force: true }));

    await h.mgr.dataAdapter!.materializeAsync(`../${outsideName}`);
    await h.mgr.dataAdapter!.materializeAsync(`notes/../../${outsideName}`);
    await h.mgr.dataAdapter!.materializeAsync(absoluteVictim);

    expect(fs.existsSync(victim), 'a .. path was materialised outside the shadow vault').toBe(false);
    expect(fs.existsSync(absoluteVictim), 'an absolute path was materialised outside the shadow vault').toBe(false);
    await h.mgr.dataAdapter!.materializeAsync('notes/nested.md');
    expect(fs.readFileSync(path.join(h.root, 'notes', 'nested.md'), 'utf8')).toBe('warm');
    // `..` that never leaves the vault is still this vault.
    await h.mgr.dataAdapter!.materializeAsync('notes/../inside.md');
    expect(fs.readFileSync(path.join(h.root, 'inside.md'), 'utf8')).toBe('warm');
  });

  it('does not follow a symlink out of the shadow vault when materialising', async () => {
    const h = harness();
    await h.mgr.patch();
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'outside-cache-'));
    cleanup.push(() => fs.rmSync(outside, { recursive: true, force: true }));
    const outsideFile = path.join(outside, 'target.txt');
    fs.writeFileSync(outsideFile, 'keep');
    fs.symlinkSync(outsideFile, path.join(h.root, 'escape-link.md'));
    fs.symlinkSync(outside, path.join(h.root, 'linked'));

    await h.mgr.dataAdapter!.materializeAsync('escape-link.md');
    await h.mgr.dataAdapter!.materializeAsync('linked/pwned.md');

    expect(fs.readFileSync(outsideFile, 'utf8'), 'writeFile followed a symlink out of the vault').toBe('keep');
    expect(fs.lstatSync(path.join(h.root, 'escape-link.md')).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(path.join(outside, 'pwned.md')), 'mkdir followed a symlinked parent out of the vault').toBe(false);
  });

  it('owns virtual visibility and physical materialisation across two lifetimes', async () => {
    const h = harness();
    const syncRead = h.surface.readFileSync;
    const promiseRead = h.surface.promises.readFile;
    h.mgr.restore();
    expect(await h.mgr.patch()).toBe(true);
    expect(h.surface.existsSync(path.join(h.root, 'note.md'))).toBe(true);
    expect(fs.existsSync(path.join(h.root, 'note.md'))).toBe(false);
    expect(h.remote.readBinary).not.toHaveBeenCalled();
    await h.mgr.dataAdapter!.read('note.md');
    expect(fs.existsSync(path.join(h.root, 'note.md'))).toBe(false);
    await h.mgr.dataAdapter!.readBinary('note.md');
    expect(fs.existsSync(path.join(h.root, 'note.md'))).toBe(false);
    expect(h.surface.readFileSync(path.join(h.root, 'note.md'), 'utf8')).toBe('warm');
    expect(fs.readFileSync(path.join(h.root, 'note.md'), 'utf8')).toBe('warm');
    h.mgr.restore();
    h.mgr.restore();
    expect(h.surface.readFileSync).toBe(syncRead);
    expect(h.surface.promises.readFile).toBe(promiseRead);
    expect(h.close).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(path.join(h.root, 'note.md'))).toBe(false);
    expect(h.surface.existsSync(path.join(h.root, 'note.md'))).toBe(false);
    expect(await h.mgr.patch()).toBe(true);
    expect(await h.surface.promises.readFile(path.join(h.root, 'note.md'), 'utf8')).toBe('warm');
    h.mgr.restore();
    expect(h.close).toHaveBeenCalledTimes(2);
  });

  it('keeps a materialized note current after an adapter read', async () => {
    const h = harness();
    const abs = path.join(h.root, 'note.md');
    expect(await h.mgr.patch()).toBe(true);
    expect(await h.surface.promises.readFile(abs, 'utf8')).toBe('warm');

    h.remote.stat.mockResolvedValue({ size: 5, mtime: 2000, isFile: true, isDirectory: false });
    h.remote.readBinary.mockResolvedValue(Buffer.from('fresh'));
    expect(await h.mgr.dataAdapter!.read('note.md')).toBe('fresh');
    expect(await h.surface.promises.readFile(abs, 'utf8')).toBe('fresh');
  });
});

it.each([true, false])('dismisses an obsolete settings conflict modal on transport abort (ancestor: %s)', async (hasAncestor) => {
  const h = harness({}, false, false);
  vi.stubGlobal('document', { createElement: () => ({ appendChild() {} }) });
  const open = vi.spyOn(obsidian.Modal.prototype, 'open').mockImplementation(() => {});
  const close = vi.spyOn(obsidian.Modal.prototype, 'close').mockImplementation(() => {});
  try {
    expect(await h.mgr.patch()).toBe(true);
    const adapter = h.mgr.dataAdapter!;
    const controller = new AbortController();
    const setting = '.custom/app.json';
    h.remote.readBinary.mockResolvedValue(Buffer.from('{"remote":true}'));
    if (hasAncestor) await adapter.readDeviceSetting(setting, controller.signal);
    else await adapter.readBinary(setting);
    h.remote.writeBinary.mockRejectedValueOnce(
      Object.assign(new Error('Remote changed'), { code: -32020 }),
    );
    const write = adapter.writeDeviceSetting(setting, '{"local":true}', controller.signal);
    const rejection = expect(write).rejects.toThrow('transport ended');
    await vi.waitFor(() => expect(open).toHaveBeenCalledOnce());
    controller.abort(new Error('transport ended'));
    await rejection;
    expect(close).toHaveBeenCalledOnce();
  } finally {
    open.mockRestore();
    close.mockRestore();
  }
});
