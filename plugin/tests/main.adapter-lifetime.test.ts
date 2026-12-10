// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import * as obsidian from './__mocks__/obsidian';
import type { ConnectionManager } from '../src/ConnectionManager';
import RemoteSshPlugin from '../src/main';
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
