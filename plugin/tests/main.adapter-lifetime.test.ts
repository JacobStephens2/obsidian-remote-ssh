// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import * as path from 'node:path';
import * as obsidian from './__mocks__/obsidian';
import type { ConnectionManager } from '../src/ConnectionManager';
import RemoteSshPlugin from '../src/main';
import { OfflineQueue } from '../src/offline/OfflineQueue';
import { createAdapterManagerHarness as harness, TFile } from './helpers/adapterManager';
import { deferred } from './helpers/deferred';
import { makeWatchRpc } from './helpers/watchRpc';

vi.mock('../src/ui/RemoteTerminalView', () => ({
  RemoteTerminalView: class {},
  VIEW_TYPE_REMOTE_TERMINAL: 'remote-terminal',
}));

describe('Shadow window daemon restart', () => {
  it('keeps the recovered watch when an older daemon restart settles', async () => {
    type ReconnectOptions = Parameters<ConnectionManager['startReconnect']>[0];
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
    const h = harness({}, false);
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
    const queueDir = path.join(h.root, '.custom', 'plugins', 'remote-ssh', 'queue');
    await vi.waitFor(async () => expect((await OfflineQueue.open(queueDir)).pending()).toEqual([]));
    expect(h.remote.writeBinary.mock.calls.map(([p, bytes]) => [p, bytes.toString()]))
      .toEqual([['note.md', 'saved during restart']]);
  });

  it('resumes population before a restart replay settles and settings afterwards', async () => {
    const h = harness({}, false);
    const first = makeWatchRpc('old');
    const replacement = makeWatchRpc('new');
    const deploymentStarted = deferred<void>();
    const completeDeployment = deferred<void>();
    const confirmed = deferred<void>();
    h.remote.writeBinary.mockReturnValueOnce(confirmed.promise);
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
    const population = { pause: vi.fn(), resume: vi.fn() };
    const settings = { pause: vi.fn(), resume: vi.fn() };
    const dependencies = plugin as unknown as {
      conn: typeof conn; adapterMgr: typeof h.mgr; population: typeof population; deviceSettings: typeof settings;
    };
    dependencies.conn = conn;
    dependencies.adapterMgr = h.mgr;
    dependencies.population = population;
    dependencies.deviceSettings = settings;

    const restarting = plugin.restartDaemon();
    await deploymentStarted.promise;
    try {
      await h.mgr.dataAdapter!.write('during-restart.md', 'queued edit');
      expect(h.remote.writeBinary).not.toHaveBeenCalled();
    } finally {
      completeDeployment.resolve();
      await restarting;
    }

    try {
      await vi.waitFor(() => expect(h.remote.writeBinary).toHaveBeenCalledOnce());
      expect(population.pause).toHaveBeenCalledOnce();
      expect(population.resume).toHaveBeenCalledOnce();
      expect(settings.pause).toHaveBeenCalledOnce();
      expect(settings.resume).not.toHaveBeenCalled();
    } finally {
      confirmed.resolve();
      await vi.waitFor(() => expect(settings.resume).toHaveBeenCalledOnce());
    }
    expect(h.remote.writeBinary.mock.calls[0].slice(0, 2)).toEqual([
      'during-restart.md', Buffer.from('queued edit'),
    ]);
  });

  it('reacquires the patched adapter watch after a manual daemon restart', async () => {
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
});
