import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
vi.mock('../src/ui/RemoteTerminalView', () => ({
  RemoteTerminalView: class {}, VIEW_TYPE_REMOTE_TERMINAL: 'remote-terminal',
}));
import { App, clearNotices, recordedNotices, type ListedFiles } from 'obsidian';
import type { SftpDataAdapter } from '../src/adapter/SftpDataAdapter';
import type { AdapterTransport, ConnectionManager } from '../src/ConnectionManager';
import RemoteSshPlugin from '../src/main';
import { ShadowStartupCoordinator } from '../src/shadow/ShadowStartupCoordinator';
import { ShadowVaultBootstrap } from '../src/shadow/ShadowVaultBootstrap';
import { SftpClient } from '../src/ssh/SftpClient';
import { SyncState, type SshProfile } from '../src/types';
import { deferred } from './helpers/deferred';

type ReconnectOptions = Parameters<ConnectionManager['startReconnect']>[0];

function harness() {
  const plugin = new RemoteSshPlugin(new App() as never);
  const restore = vi.fn();
  const stop = vi.fn();
  const pause = vi.fn();
  const resume = vi.fn();
  const settingsLifetime = { stop: vi.fn(), pause: vi.fn(), resume: vi.fn() };
  const list = vi.fn();
  const replayOfflineQueue = vi.fn();
  const startReconnect = vi.fn<(opts: ReconnectOptions) => Promise<void>>().mockResolvedValue(undefined);
  // Terminal wiring is intentionally tested with the lifetime owner substituted;
  // physical ownership is covered by AdapterManager.test.ts.
  const p = plugin as unknown as {
    settings: unknown; conn: unknown; adapterMgr: unknown; statusBar: unknown;
    population: unknown; deviceSettings: unknown;
    state: SyncState; setState: (s: SyncState) => void;
    cancelReconnect(): void; startReconnect(): Promise<void>;
    onReconnectStateChange(s: unknown): void; debugRestoreAdapter(): void;
    runAutoConnect(tag: 'layout-ready' | 'reconnect'): Promise<void>;
    runShadowStartup(): Promise<void>;
  };
  const profile = { id: 'p', name: 'Test', walkIgnoreDirs: [] };
  const settings = { profiles: [profile], autoConnectProfileId: 'p', activeProfileId: null, reconnectMaxRetries: 0 };
  p.settings = settings;
  const conn = { activeProfile: profile, reconnectManager: { isActive: () => true },
    activeRemoteBasePath: '/vault', rpcConnection: null,
    cancelReconnect: vi.fn(), startReconnect, disconnectTransport: vi.fn(async () => {}),
    isAlive: () => false };
  p.conn = conn;
  const adapterMgr = {
    restore, isPatched: () => true, replayOfflineQueue,
    dataAdapter: { list, isReconnecting: () => false } as Partial<SftpDataAdapter> | null,
    pauseForReconnect: vi.fn(),
    handoffReconnect: vi.fn(async (_run: object, _transport: AdapterTransport) => {}),
    finishReconnect: vi.fn(),
  };
  p.adapterMgr = adapterMgr;
  p.statusBar = { remove: vi.fn(), update: vi.fn() };
  p.population = { stop, pause, resume };
  p.deviceSettings = settingsLifetime;
  p.state = SyncState.IDLE;
  p.setState = vi.fn((state) => { p.state = state; });
  plugin.app.workspace.detachLeavesOfType = vi.fn();
  return { plugin, p, settings, conn, adapterMgr, restore, stop, pause, resume, startReconnect, list, replayOfflineQueue, settingsLifetime };
}

afterEach(() => { vi.restoreAllMocks(); clearNotices(); });

describe('plugin terminal adapter lifetimes', () => {
  it('restores when reconnect is cancelled', () => {
    const h = harness(); h.p.cancelReconnect(); expect(h.restore).toHaveBeenCalledOnce();
    expect(h.stop).toHaveBeenCalledBefore(h.restore);
    expect(h.settingsLifetime.stop).toHaveBeenCalledBefore(h.restore);
  });
  it('restores when retries are disabled', async () => {
    const h = harness(); await h.p.startReconnect(); expect(h.restore).toHaveBeenCalledOnce();
    expect(h.stop).toHaveBeenCalledBefore(h.restore);
    expect(h.settingsLifetime.stop).toHaveBeenCalledBefore(h.restore);
    expect(h.startReconnect).not.toHaveBeenCalled();
  });
  it('restores when reconnect fails', () => {
    const h = harness(); h.p.onReconnectStateChange({ kind: 'failed', reason: 'connection lost' });
    expect(h.restore).toHaveBeenCalledOnce();
    expect(h.stop).toHaveBeenCalledBefore(h.restore);
    expect(h.settingsLifetime.stop).toHaveBeenCalledBefore(h.restore);
  });
  it('restores on disconnect', async () => {
    const h = harness(); await h.plugin.disconnect(); expect(h.restore).toHaveBeenCalledOnce();
    expect(h.stop).toHaveBeenCalledBefore(h.restore);
    expect(h.settingsLifetime.stop).toHaveBeenCalledBefore(h.restore);
    expect(h.restore).toHaveBeenCalledBefore(h.conn.disconnectTransport);
  });
  it('restores synchronously on unload', async () => {
    const h = harness(); h.plugin.onunload(); expect(h.restore).toHaveBeenCalled();
    expect(h.stop).toHaveBeenCalledBefore(h.restore);
    expect(h.settingsLifetime.stop).toHaveBeenCalledBefore(h.restore);
    await Promise.resolve(); await Promise.resolve();
  });
  it('restores through the manual command', () => {
    const h = harness(); h.p.debugRestoreAdapter();
    expect(h.stop).toHaveBeenCalledBefore(h.restore);
    expect(h.settingsLifetime.stop).toHaveBeenCalledBefore(h.restore);
    expect(h.restore).toHaveBeenCalledOnce();
  });

  it('invalidates layout startup while the initial plugin preparation is pending', async () => {
    const h = harness();
    h.p.population = null;
    let prepared!: () => void;
    const pending = new Promise<void>(resolve => { prepared = resolve; });
    const prepare = vi.spyOn(ShadowStartupCoordinator.prototype, 'prepareForAutoConnect').mockReturnValue(pending);
    const connect = vi.spyOn(h.plugin, 'connectProfile').mockResolvedValue(undefined);
    const startup = h.p.runShadowStartup();
    expect(h.settingsLifetime.stop).toHaveBeenCalledBefore(prepare);
    await h.plugin.disconnect();
    prepared();
    await startup;
    expect(connect).not.toHaveBeenCalled();
  });

  it('discards the post-config continuation when the adapter is restored during the pull', async () => {
    const h = harness();
    h.p.population = null;
    h.conn.reconnectManager.isActive = () => false;
    vi.spyOn(h.plugin, 'connectProfile').mockImplementation(() => {
      h.p.setState(SyncState.CONNECTED);
      return Promise.resolve();
    });
    const { promise, reject } = deferred<string | null>();
    const readDeviceSetting = vi.fn((_file: string, _signal: AbortSignal) => promise);
    Object.assign(h.adapterMgr.dataAdapter!, { readDeviceSetting });
    const community = vi.spyOn(ShadowVaultBootstrap, 'pullCommunityPlugins');

    const startup = h.p.runAutoConnect('reconnect');
    await vi.waitFor(() => expect(readDeviceSetting).toHaveBeenCalledOnce());
    h.p.debugRestoreAdapter();
    expect(readDeviceSetting.mock.calls[0][1].aborted).toBe(true);
    await startup;
    reject(new Error('transport ended'));
    await Promise.resolve();
    expect(readDeviceSetting).toHaveBeenCalledOnce();
    expect(community).not.toHaveBeenCalled();
    expect(h.list).not.toHaveBeenCalled();
    expect(recordedNotices()).toEqual(['Remote SSH: adapter restored']);
  });

  it('suppresses Ready when the initial listing settles after a terminal restore', async () => {
    const h = harness();
    h.conn.reconnectManager.isActive = () => false;
    Object.assign(h.plugin.app.vault, { adapter: {} });
    let settle!: (files: ListedFiles) => void;
    h.list.mockReturnValue(new Promise<ListedFiles>(resolve => { settle = resolve; }));
    Object.assign(h.adapterMgr.dataAdapter!, { isReconnecting: () => false });
    vi.spyOn(h.plugin, 'connectProfile').mockImplementation(() => {
      h.p.setState(SyncState.CONNECTED);
      return Promise.resolve();
    });

    const startup = h.p.runAutoConnect('reconnect');
    await vi.waitFor(() => expect(h.list).toHaveBeenCalledOnce());
    h.p.debugRestoreAdapter();
    await startup;
    settle({ files: [], folders: [] });
    expect(recordedNotices()).toEqual(['Remote SSH: adapter restored']);
  });

  it('resumes population on the same adapter while settings wait for offline replay', async () => {
    const h = harness();
    h.settings.reconnectMaxRetries = 3;
    const rpc = { rpc: { call: vi.fn() }, info: { capabilities: ['fs.walk'] } };
    const replay = deferred<void>();
    h.replayOfflineQueue.mockReturnValue(replay.promise);
    await h.p.startReconnect();
    expect(h.pause).toHaveBeenCalledBefore(h.startReconnect);
    expect(h.settingsLifetime.pause).toHaveBeenCalledBefore(h.startReconnect);
    expect(h.adapterMgr.pauseForReconnect).toHaveBeenCalledBefore(h.startReconnect);
    const [{ onState }] = h.startReconnect.mock.calls[0];
    Object.assign(h.conn, { rpcConnection: rpc });
    onState({ kind: 'recovered' });
    const [run] = h.adapterMgr.pauseForReconnect.mock.calls[0];
    expect(h.adapterMgr.finishReconnect).toHaveBeenCalledExactlyOnceWith(run);
    expect(h.adapterMgr.finishReconnect).toHaveBeenCalledBefore(h.resume);
    expect(h.resume).toHaveBeenCalledWith({ adapter: { list: expect.any(Function) }, rpcConnection: rpc, ignoreDirs: [] });
    expect(h.replayOfflineQueue).toHaveBeenCalledWith('after-reconnect');
    expect(h.settingsLifetime.resume).not.toHaveBeenCalled();
    replay.resolve();
    await replay.promise;
    expect(h.settingsLifetime.resume).toHaveBeenCalledOnce();
  });

  it('lets recovery own offline replay when initial patching overlaps reconnect', async () => {
    const h = harness();
    h.settings.reconnectMaxRetries = 3;
    const installed = deferred<boolean>();
    const patch = vi.fn(() => installed.promise);
    Object.assign(h.adapterMgr, { patch });
    Object.assign(h.conn, { connectSsh: vi.fn().mockResolvedValue(undefined) });
    vi.spyOn(h.plugin, 'saveSettings').mockResolvedValue(undefined);

    const connecting = h.plugin.connectProfile(h.conn.activeProfile as SshProfile);
    await vi.waitFor(() => expect(patch).toHaveBeenCalledOnce());
    await h.p.startReconnect();
    installed.resolve(true);
    await connecting;
    expect(h.replayOfflineQueue).not.toHaveBeenCalled();

    h.startReconnect.mock.calls[0][0].onState({ kind: 'recovered' });
    expect(h.replayOfflineQueue).toHaveBeenCalledExactlyOnceWith('after-reconnect');
  });

  it('ignores replay completion after another reconnect has started', async () => {
    const h = harness();
    h.settings.reconnectMaxRetries = 3;
    const replay = deferred<void>();
    h.replayOfflineQueue.mockReturnValue(replay.promise);
    await h.p.startReconnect();
    h.startReconnect.mock.calls[0][0].onState({ kind: 'recovered' });
    await h.p.startReconnect();
    replay.resolve();
    await replay.promise;
    expect(h.settingsLifetime.pause).toHaveBeenCalledTimes(2);
    expect(h.settingsLifetime.resume).not.toHaveBeenCalled();
  });

  it('ignores late reconnect callbacks after cancellation', async () => {
    const h = harness();
    h.settings.reconnectMaxRetries = 3;
    await h.p.startReconnect();
    const [{ onState }] = h.startReconnect.mock.calls[0];
    h.p.cancelReconnect();
    onState({ kind: 'recovered' });
    expect(h.p.state).toBe(SyncState.ERROR);
    expect(h.resume).not.toHaveBeenCalled();
    expect(h.replayOfflineQueue).not.toHaveBeenCalled();
    expect(recordedNotices()).toEqual(['Remote SSH: reconnect cancelled']);
  });

  it('uses the same reconnect run for pause and the awaited transport handoff', async () => {
    const h = harness();
    h.settings.reconnectMaxRetries = 3;
    const watch = deferred<void>();
    h.adapterMgr.handoffReconnect.mockReturnValue(watch.promise);
    await h.p.startReconnect();
    const [{ handoff }] = h.startReconnect.mock.calls[0];
    const transport = { client: {} as AdapterTransport['client'], remoteBasePath: '', rpcConnection: null };
    const settled = vi.fn();
    const pending = handoff(transport).then(settled);
    const [run] = h.adapterMgr.pauseForReconnect.mock.calls[0];
    expect(h.adapterMgr.handoffReconnect).toHaveBeenCalledExactlyOnceWith(run, transport);
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();
    expect(h.replayOfflineQueue).not.toHaveBeenCalled();
    watch.resolve();
    await pending;
    expect(settled).toHaveBeenCalledOnce();
  });

  it('resumes an adapter installed during an automatic retry', async () => {
    const h = harness();
    h.settings.reconnectMaxRetries = 3;
    const adapter = { list: vi.fn(), isReconnecting: () => false };
    h.adapterMgr.dataAdapter = null;
    await h.p.startReconnect();
    const [retry] = h.startReconnect.mock.calls[0];
    h.adapterMgr.dataAdapter = adapter;
    retry.onState({ kind: 'recovered' });

    expect(h.adapterMgr.finishReconnect).toHaveBeenCalledBefore(h.resume);
    expect(h.p.state).toBe(SyncState.CONNECTED);
  });

  it('surfaces exhausted retries after the adapter is manually restored', async () => {
    const h = harness();
    h.settings.reconnectMaxRetries = 3;
    h.restore.mockImplementation(() => { h.adapterMgr.dataAdapter = null; });
    await h.p.startReconnect();
    const [retry] = h.startReconnect.mock.calls[0];
    h.p.debugRestoreAdapter();
    retry.onState({ kind: 'failed', reason: 'connection lost' });

    expect(h.p.state).toBe(SyncState.ERROR);
    expect(h.resume).not.toHaveBeenCalled();
  });
});

it('stages the remote directory used by the destination shadow window', async () => {
  const vaultDir = mkdtempSync(join(tmpdir(), 'shadow-settings-'));
  try {
    const app = new App();
    app.vault.configDir = '.obsidian-source';
    const plugin = new RemoteSshPlugin(app as never);
    const stage = plugin as unknown as {
      preSpawnPull(profile: object, result: object): Promise<void>;
    };
    vi.spyOn(SftpClient.prototype, 'connect').mockResolvedValue(undefined);
    vi.spyOn(SftpClient.prototype, 'disconnect').mockResolvedValue(undefined);
    vi.spyOn(SftpClient.prototype, 'exists').mockResolvedValue(false);
    const remoteRead = vi.spyOn(SftpClient.prototype, 'readText').mockImplementation(async (file) => {
      if (file === '/vault/.obsidian/user/shadow-client/app.json') return '{ "remote": true }\n';
      throw Object.assign(new Error('missing'), { code: 2 });
    });
    const configDir = join(vaultDir, '.obsidian');
    const pluginDir = join(configDir, 'plugins', 'remote-ssh');
    const layout = { vaultDir, configDir, pluginDir, pluginDataFile: join(pluginDir, 'data.json') };
    const file = join(configDir, 'app.json');
    mkdirSync(configDir);
    writeFileSync(file, '{}\n');
    await stage.preSpawnPull({ id: 'p', name: 'Shadow', remotePath: '/vault' }, {
      layout, clientId: 'shadow-client', registryId: 'shadow', registryCreated: true,
      migrated: false, pluginInstallMethod: 'copy',
    });
    expect(remoteRead).toHaveBeenCalledWith('/vault/.obsidian/user/shadow-client/app.json');
    expect(readFileSync(file, 'utf8')).toBe('{ "remote": true }\n');
  } finally {
    rmSync(vaultDir, { recursive: true, force: true });
  }
});

it('starts one offline replay when reconnect recovers before initial patch returns', async () => {
  const h = harness();
  h.settings.reconnectMaxRetries = 3;
  h.adapterMgr.dataAdapter = null;
  const patched = deferred<boolean>();
  const patch = vi.fn(() => patched.promise);
  Object.assign(h.adapterMgr, { patch });
  Object.assign(h.conn, { connectSsh: vi.fn().mockResolvedValue(undefined) });
  vi.spyOn(h.plugin, 'saveSettings').mockResolvedValue(undefined);

  const connecting = h.plugin.connectProfile(h.conn.activeProfile as SshProfile);
  await vi.waitFor(() => expect(patch).toHaveBeenCalledOnce());
  await h.p.startReconnect();
  h.adapterMgr.dataAdapter = { list: h.list, isReconnecting: () => false };
  const recover = h.startReconnect.mock.calls[0][0];
  await recover.handoff({
    client: {} as AdapterTransport['client'],
    remoteBasePath: '/vault',
    rpcConnection: null,
  });
  recover.onState({ kind: 'recovered' });
  patched.resolve(true);
  await connecting;

  expect(h.replayOfflineQueue).toHaveBeenCalledOnce();
});
