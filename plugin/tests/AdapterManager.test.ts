// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as obsidian from './__mocks__/obsidian';
import { createAdapterManagerHarness as harness, TFile, cleanup } from './helpers/adapterManager';
import { deferred } from './helpers/deferred';
import { fileStat, makeWatchRpc } from './helpers/watchRpc';
import { OfflineQueue } from '../src/offline/OfflineQueue';

describe('AdapterManager fs.changed lifetime', () => {
  it('makes one best-effort watch attempt when patch installation races recovery', async () => {
    const h = harness({}, false);
    const run = {};
    const rpc = makeWatchRpc();
    rpc.call.mockRejectedValueOnce(new Error('watch setup failed'));
    h.conn.rpcConnection = rpc.connection;
    h.mgr.pauseForReconnect(run);
    const patch = h.mgr.patch();
    const handoff = h.mgr.handoffReconnect(run, h.conn.getAdapterTransport());
    expect(await patch).toBe(true);
    await handoff;
    expect(rpc.call).toHaveBeenCalledExactlyOnceWith('fs.watch', { path: '', recursive: true });
    expect(rpc.notifications.size).toBe(0);
  });

  it.each(['before', 'during'])('recovery waits for a patch started %s handoff', async (timing) => {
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
    const earlyPatch = timing === 'before' ? h.mgr.patch() : undefined;
    if (earlyPatch) await entered.promise;
    const run = {};
    h.mgr.pauseForReconnect(run);
    const rpc = makeWatchRpc();
    const watch = deferred<{ subscriptionId: string }>();
    rpc.call.mockReturnValueOnce(watch.promise);
    h.conn.rpcConnection = rpc.connection;
    const recovered = vi.fn();
    const handoff = h.mgr.handoffReconnect(run, h.conn.getAdapterTransport()).then(recovered);
    const patch = earlyPatch ?? h.mgr.patch();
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

  it('suppresses the RPC echo received while a replayed write is being reflected', async () => {
    const h = harness({}, false);
    const rpc = makeWatchRpc();
    h.conn.rpcConnection = rpc.connection;
    expect(await h.mgr.patch()).toBe(true);
    const run = {};
    h.mgr.pauseForReconnect(run);
    await h.mgr.dataAdapter!.write('queued.md', 'offline edit');
    expect(h.remote.writeBinary).not.toHaveBeenCalled();
    expect(h.vault.trigger).not.toHaveBeenCalled();
    await h.mgr.handoffReconnect(run, h.conn.getAdapterTransport());
    expect(h.mgr.finishReconnect(run)).toBe(true);

    h.vault.trigger.mockImplementationOnce(() => {
      rpc.notify({ subscriptionId: 'sub-1', path: 'queued.md', event: 'modified' });
    });
    await h.mgr.replayOfflineQueue('after-reconnect');
    rpc.notify({ subscriptionId: 'sub-1', path: 'external.md', event: 'created' });
    await vi.waitFor(() => expect(h.vault.fileMap['external.md']).toBeInstanceOf(TFile));

    expect(h.vault.trigger.mock.calls).toEqual([
      ['create', h.vault.fileMap['queued.md']],
      ['create', h.vault.fileMap['external.md']],
    ]);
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
  it('shares one legacy append and writer event between overlapping replay requests', async () => {
    const h = harness({}, false);
    obsidian.clearNotices();
    const queueDir = path.join(h.root, '.custom', 'plugins', 'remote-ssh', 'queue');
    const queue = await OfflineQueue.open(queueDir);
    await queue.enqueue({ kind: 'append', path: 'note.md', contentBase64: Buffer.from('!').toString('base64') });
    let content = Buffer.from('warm');
    const started = deferred<void>();
    const ack = deferred<void>();
    h.remote.readBinary.mockImplementation(async () => content);
    h.remote.stat.mockImplementation(async () => ({ ...fileStat, size: content.length }));
    h.remote.writeBinary.mockImplementation(async (_remote, data) => {
      content = data;
      started.resolve();
      await ack.promise;
    });

    expect(await h.mgr.patch()).toBe(true);
    const connect = h.mgr.replayOfflineQueue('after-connect');
    await started.promise;
    const recovery = h.mgr.replayOfflineQueue('after-reconnect');
    ack.resolve();
    await Promise.all([connect, recovery]);

    expect(content.toString()).toBe('warm!');
    expect(h.remote.writeBinary).toHaveBeenCalledOnce();
    expect(h.vault.trigger.mock.calls).toEqual([['modify', h.vault.fileMap['note.md']]]);
    expect(obsidian.recordedNotices()).toEqual(['Remote SSH: replayed 1 offline edit']);
    expect((await OfflineQueue.open(queueDir)).pending()).toEqual([]);
  });

  it('waits for a confirmed append and its journal acknowledgement across two recoveries', async () => {
    const journalStarted = deferred<void>();
    const journalAck = deferred<void>();
    const queueDisk = { ...fs.promises, appendFile: async (...args: Parameters<typeof fs.promises.appendFile>) => {
      if (typeof args[1] === 'string' && args[1].includes('"type":"completed","id":1')) {
        journalStarted.resolve();
        await journalAck.promise;
      }
      await fs.promises.appendFile(...args);
    } };
    const h = harness({}, false, true, queueDisk);
    const queueDir = path.join(h.root, '.custom', 'plugins', 'remote-ssh', 'queue');
    const queue = await OfflineQueue.open(queueDir);
    await queue.enqueue({ kind: 'append', path: 'note.md', contentBase64: 'IQ==' });
    await queue.enqueue({ kind: 'write', path: 'second.md', contentBase64: 'dHdv' });
    const remoteStarted = deferred<void>();
    const remoteAck = deferred<void>();
    let content = 'warm';
    h.remote.writeBinary.mockImplementationOnce(async (_path, bytes) => {
      content = bytes.toString();
      remoteStarted.resolve();
      await remoteAck.promise;
    });
    expect(await h.mgr.patch()).toBe(true);
    const initial = h.mgr.replayOfflineQueue('after-connect');
    await remoteStarted.promise;

    const recover = async (remoteBasePath: string, writeBinary: typeof h.remote.writeBinary) => {
      const run = {};
      h.mgr.pauseForReconnect(run);
      await h.mgr.handoffReconnect(run, {
        ...h.conn.getAdapterTransport(), remoteBasePath, client: { ...h.conn.getAdapterTransport().client, writeBinary },
      });
      expect(h.mgr.finishReconnect(run)).toBe(true);
      return { replay: h.mgr.replayOfflineQueue('after-reconnect') };
    };
    const obsoleteWrite = vi.fn(async (_path: string, _bytes: Buffer) => {});
    const latestWrite = vi.fn(async (_path: string, _bytes: Buffer) => {});
    const obsolete = await recover('/obsolete', obsoleteWrite);
    const latest = await recover('/latest', latestWrite);
    try {
      expect(obsoleteWrite).not.toHaveBeenCalled();
      expect(latestWrite).not.toHaveBeenCalled();
      remoteAck.resolve();
      await journalStarted.promise;
      expect(latestWrite).not.toHaveBeenCalled();
      expect((await OfflineQueue.open(queueDir)).pending()).toHaveLength(2);
    } finally {
      remoteAck.resolve();
      journalAck.resolve();
      await Promise.all([initial, obsolete.replay, latest.replay]);
    }

    expect(content).toBe('warm!');
    expect(h.remote.writeBinary).toHaveBeenCalledOnce();
    expect(obsoleteWrite).not.toHaveBeenCalled();
    expect(latestWrite.mock.calls.map(([p, bytes]) => [p, bytes.toString()])).toEqual([['/latest/second.md', 'two']]);
    expect(h.vault.trigger.mock.calls).toEqual([['create', h.vault.fileMap['second.md']]]);
    expect((await OfflineQueue.open(queueDir)).pending()).toEqual([]);
  });

  it('retries a failed append completion after restore without applying the append again', async () => {
    let failed = false;
    const queueDisk = { ...fs.promises, appendFile: async (...args: Parameters<typeof fs.promises.appendFile>) => {
      if (!failed && typeof args[1] === 'string' && args[1].includes('"type":"completed"')) {
        failed = true;
        throw new Error('journal write failed');
      }
      await fs.promises.appendFile(...args);
    } };
    const h = harness({}, false, true, queueDisk);
    const queueDir = path.join(h.root, '.custom', 'plugins', 'remote-ssh', 'queue');
    const queue = await OfflineQueue.open(queueDir);
    await queue.enqueue({ kind: 'appendBinary', path: 'note.md', contentBase64: '/w==' });
    await queue.enqueue({ kind: 'write', path: 'second.md', contentBase64: 'dHdv' });
    let content = Buffer.from([0, 128]);
    h.remote.readBinary.mockImplementation(async () => content);
    h.remote.writeBinary.mockImplementation(async (p, bytes) => {
      if (p === '/remote/note.md') content = bytes;
    });

    expect(await h.mgr.patch()).toBe(true);
    await h.mgr.replayOfflineQueue('after-connect');
    expect(h.remote.writeBinary).toHaveBeenCalledOnce();
    expect((await OfflineQueue.open(queueDir)).pending()).toHaveLength(2);
    h.mgr.restore();
    expect(await h.mgr.patch()).toBe(true);
    await h.mgr.replayOfflineQueue('after-connect');

    expect(content).toEqual(Buffer.from([0, 128, 255]));
    expect(h.remote.writeBinary.mock.calls.map(([p]) => p)).toEqual(['/remote/note.md', '/remote/second.md']);
    expect((await OfflineQueue.open(queueDir)).pending()).toEqual([]);
  });

  it('preserves FIFO when an offline enqueue overlaps replay compaction', async () => {
    const compacting = deferred<void>();
    const replaceLog = deferred<void>();
    const appendFile = vi.fn(fs.promises.appendFile);
    const queueDisk = { ...fs.promises, appendFile, rename: async (...args: Parameters<typeof fs.promises.rename>) => {
      compacting.resolve();
      await replaceLog.promise;
      await fs.promises.rename(...args);
    } };
    const h = harness({}, false, true, queueDisk);
    const queueDir = path.join(h.root, '.custom', 'plugins', 'remote-ssh', 'queue');
    const queue = await OfflineQueue.open(queueDir);
    await queue.enqueue({ kind: 'write', path: 'large.md', contentBase64: Buffer.alloc(5000).toString('base64') });
    await queue.enqueue({ kind: 'write', path: 'next.md', contentBase64: 'dHdv' });
    expect(await h.mgr.patch()).toBe(true);
    const initial = h.mgr.replayOfflineQueue('after-connect');
    await compacting.promise;

    const run = {};
    h.mgr.pauseForReconnect(run);
    appendFile.mockClear();
    const enqueue = h.mgr.dataAdapter!.write('latest.md', 'three');
    try {
      expect(appendFile).not.toHaveBeenCalled();
    } finally {
      replaceLog.resolve();
      await Promise.all([enqueue, initial]);
    }
    expect((await OfflineQueue.open(queueDir)).pending().map(e => e.op)).toEqual([
      { kind: 'write', path: 'next.md', contentBase64: 'dHdv' },
      { kind: 'write', path: 'latest.md', contentBase64: 'dGhyZWU=' },
    ]);

    await h.mgr.handoffReconnect(run, h.conn.getAdapterTransport());
    expect(h.mgr.finishReconnect(run)).toBe(true);
    await h.mgr.replayOfflineQueue('after-reconnect');
    expect(h.remote.writeBinary.mock.calls.map(([p]) => p)).toEqual(['/remote/large.md', '/remote/next.md', '/remote/latest.md']);
    expect((await OfflineQueue.open(queueDir)).pending()).toEqual([]);
  });

  it('leaves undispatched entries on disk when restoring during a confirmed write', async () => {
    const h = harness({}, false);
    const queueDir = path.join(h.root, '.custom', 'plugins', 'remote-ssh', 'queue');
    const queue = await OfflineQueue.open(queueDir);
    await queue.enqueue({ kind: 'write', path: 'first.md', contentBase64: 'b25l' });
    await queue.enqueue({ kind: 'write', path: 'second.md', contentBase64: 'dHdv' });
    const started = deferred<void>();
    const ack = deferred<void>();
    h.remote.writeBinary.mockImplementationOnce(async () => { started.resolve(); await ack.promise; });
    expect(await h.mgr.patch()).toBe(true);
    const initial = h.mgr.replayOfflineQueue('after-connect');
    await started.promise;
    h.mgr.restore();
    ack.resolve();
    await initial;

    expect(h.remote.writeBinary).toHaveBeenCalledOnce();
    expect(h.remote.stat).not.toHaveBeenCalled();
    expect(h.vault.trigger).not.toHaveBeenCalled();
    expect((await OfflineQueue.open(queueDir)).pending().map(e => e.op)).toEqual([
      { kind: 'write', path: 'second.md', contentBase64: 'dHdv' },
    ]);
    expect(await h.mgr.patch()).toBe(true);
    await h.mgr.replayOfflineQueue('after-connect');
    expect(h.remote.writeBinary.mock.calls.map(([p]) => p)).toEqual(['/remote/first.md', '/remote/second.md']);
    expect((await OfflineQueue.open(queueDir)).pending()).toEqual([]);
  });

  it('acknowledges a replayed config write without publishing through a retired stat', async () => {
    const h = harness({}, false);
    const queueDir = path.join(h.root, '.custom', 'plugins', 'remote-ssh', 'queue');
    const queue = await OfflineQueue.open(queueDir);
    const setting = '.custom/example.json';
    const content = Buffer.from('{"example":true}');
    await queue.enqueue({ kind: 'write', path: setting, contentBase64: content.toString('base64') });
    const statStarted = deferred<void>();
    const stat = deferred<typeof fileStat>();
    h.remote.stat.mockImplementationOnce(() => { statStarted.resolve(); return stat.promise; });
    expect(await h.mgr.patch()).toBe(true);
    const replay = h.mgr.replayOfflineQueue('after-connect');
    await statStarted.promise;
    h.mgr.restore();
    stat.resolve(fileStat);
    await replay;

    expect(h.remote.writeBinary.mock.calls.map(([, bytes]) => bytes)).toEqual([content]);
    expect(fs.existsSync(path.join(h.root, setting))).toBe(false);
    expect(h.vault.trigger).not.toHaveBeenCalled();
    expect((await OfflineQueue.open(queueDir)).pending()).toEqual([]);
  });

  it('publishes persisted text and binary writes in the SFTP shadow vault', async () => {
    const h = harness({}, false);
    const files = new Map([['/remote/note.md', Buffer.from('warm')]]);
    h.remote.writeBinary.mockImplementation(async (remote, bytes) => { files.set(remote, Buffer.from(bytes)); });
    const queue = await OfflineQueue.open(path.join(h.root, '.custom', 'plugins', 'remote-ssh', 'queue'));
    const text = Buffer.from('queued note');
    const binary = Buffer.from([0, 128, 255]);
    await queue.enqueue({ kind: 'write', path: 'note.md', contentBase64: text.toString('base64'), expectedMtime: 1000 });
    await queue.enqueue({ kind: 'writeBinary', path: 'blob.bin', contentBase64: binary.toString('base64') });

    expect(await h.mgr.patch()).toBe(true);
    const run = {};
    h.mgr.pauseForReconnect(run);
    await h.mgr.handoffReconnect(run, h.conn.getAdapterTransport());
    expect(h.mgr.finishReconnect(run)).toBe(true);
    await h.mgr.replayOfflineQueue('after-reconnect');

    expect(files.get('/remote/note.md')).toEqual(text);
    expect(files.get('/remote/blob.bin')).toEqual(binary);
    expect(h.vault.fileMap['blob.bin']).toBeInstanceOf(TFile);
    expect(h.vault.trigger.mock.calls).toEqual([
      ['modify', h.vault.fileMap['note.md']],
      ['create', h.vault.fileMap['blob.bin']],
    ]);
    await h.mgr.replayOfflineQueue('after-reconnect');
    expect(h.remote.writeBinary).toHaveBeenCalledTimes(2);
    expect(h.vault.trigger).toHaveBeenCalledTimes(2);
  });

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

it('reopens with the confirmed append durably completed after a partial tombstone write', async () => {
  let injected = false;
  const queueDisk = {
    ...fs.promises,
    appendFile: async (...args: Parameters<typeof fs.promises.appendFile>) => {
      const line = args[1];
      if (!injected && typeof line === 'string' && line.includes('"type":"completed","id":1')) {
        injected = true;
        await fs.promises.appendFile(args[0], line.slice(0, 18), 'utf8');
        throw Object.assign(new Error('disk full after short write'), { code: 'ENOSPC' });
      }
      await fs.promises.appendFile(...args);
    },
  };
  const h = harness({}, false, true, queueDisk);
  const queueDir = path.join(h.root, '.custom', 'plugins', 'remote-ssh', 'queue');
  const queue = await OfflineQueue.open(queueDir);
  await queue.enqueue({ kind: 'append', path: 'note.md', contentBase64: 'IQ==' });
  const second = await queue.enqueue({ kind: 'write', path: 'second.md', contentBase64: 'dHdv' });
  let content = Buffer.from('warm');
  h.remote.readBinary.mockImplementation(async () => content);
  h.remote.writeBinary.mockImplementation(async (p, data) => {
    if (p.endsWith('/second.md')) throw new Error('retry next time');
    content = data;
  });

  expect(await h.mgr.patch()).toBe(true);
  await h.mgr.replayOfflineQueue('after-connect');
  expect(injected).toBe(true);
  expect(h.remote.writeBinary.mock.calls.map(([p]) => p)).toEqual(['/remote/note.md']);

  const run = {};
  h.mgr.pauseForReconnect(run);
  await h.mgr.handoffReconnect(run, h.conn.getAdapterTransport());
  expect(h.mgr.finishReconnect(run)).toBe(true);
  await h.mgr.replayOfflineQueue('after-reconnect');

  expect(content.toString()).toBe('warm!');
  expect(h.remote.writeBinary.mock.calls.map(([p]) => p)).toEqual(['/remote/note.md', '/remote/second.md']);
  expect((await OfflineQueue.open(queueDir)).pending().map(entry => entry.id)).toEqual([second]);
});

it('keeps a confirmed append completed if the local materialized-note stat fails', async () => {
  const h = harness();
  const target = path.join(h.root, 'note.md');
  let failLocalStat = false;
  const physicalStat = h.surface.statSync;
  h.surface.statSync = ((...args: Parameters<typeof fs.statSync>) => {
    if (failLocalStat && args[0] === target) {
      throw Object.assign(new Error('local note stat failed'), { code: 'EIO' });
    }
    return physicalStat(...args);
  }) as typeof fs.statSync;
  const queueDir = path.join(h.root, '.custom', 'plugins', 'remote-ssh', 'queue');
  const queue = await OfflineQueue.open(queueDir);
  await queue.enqueue({ kind: 'append', path: 'note.md', contentBase64: 'IQ==' });
  let content = Buffer.from('warm');
  h.remote.readBinary.mockImplementation(async () => content);
  h.remote.writeBinary.mockImplementation(async (_p, data) => {
    content = data;
    failLocalStat = true;
  });

  expect(await h.mgr.patch()).toBe(true);
  expect(await h.mgr.dataAdapter!.materializeAsync('note.md')).toBe(true);
  try {
    await h.mgr.replayOfflineQueue('after-connect');
  } finally {
    failLocalStat = false;
  }

  expect(content.toString()).toBe('warm!');
  expect(h.remote.writeBinary).toHaveBeenCalledOnce();
  expect((await OfflineQueue.open(queueDir)).pending()).toEqual([]);
  expect(await h.surface.promises.readFile(target, 'utf8')).toBe('warm!');
});

function captureConflictModal() {
  const buttons = new Map<string, () => void>();
  let editor: { value: string } | undefined;
  function makeElement(tag?: string, options?: { text?: string }) {
    const element = {
      appendChild() {}, appendText() {}, empty() {}, setText() {}, addClass() {},
      createDiv: makeElement, createEl: makeElement, createSpan: makeElement,
      value: '', onclick: undefined as (() => void) | undefined,
      addEventListener(_event: string, handler: () => void) { this.onclick = handler; },
    };
    if (tag === 'button') buttons.set(options!.text!, () => element.onclick!());
    if (tag === 'textarea') editor = element;
    return element;
  }
  vi.stubGlobal('document', { createElement: makeElement });
  const opened = deferred<obsidian.Modal>();
  const open = vi.spyOn(obsidian.Modal.prototype, 'open').mockImplementation(function (this: obsidian.Modal) {
    this.onOpen();
    opened.resolve(this);
  });
  cleanup.push(() => open.mockRestore());
  function click(label: string) {
    const button = buttons.get(label);
    expect(button).toBeDefined();
    button!();
  }
  return { opened, click, open, get editor() { return editor; } };
}

async function openNoteConflict(source: 'live' | 'replay', h = harness(), materialize = true) {
  expect(await h.mgr.patch()).toBe(true);
  const adapter = h.mgr.dataAdapter!;
  const target = path.join(h.root, 'note.md');
  expect(await adapter.read('note.md')).toBe('warm');
  expect(fs.existsSync(target)).toBe(false);
  if (materialize) expect(h.surface.readFileSync(target, 'utf8')).toBe('warm');
  if (source === 'replay') {
    const run = {};
    h.mgr.pauseForReconnect(run);
    await adapter.write('note.md', 'mine');
    await h.mgr.handoffReconnect(run, h.conn.getAdapterTransport());
    expect(h.mgr.finishReconnect(run)).toBe(true);
  }
  h.remote.stat.mockResolvedValue({ ...fileStat, size: 6, mtime: 2000 });
  h.remote.readBinary.mockResolvedValue(Buffer.from('remote'));
  const error = Object.assign(new Error('remote changed'), { code: -32020 });
  h.remote.writeBinary.mockRejectedValueOnce(error);
  const prompt = captureConflictModal();
  const done = source === 'live'
    ? expect(adapter.write('note.md', 'mine')).rejects.toBe(error)
    : h.mgr.replayOfflineQueue('after-reconnect');
  const modal = await Promise.race([prompt.opened.promise, done]);
  if (!modal) throw new Error('Expected a text conflict');
  const dir = path.join(h.root, '.custom', 'plugins', 'remote-ssh', 'queue');
  return { ...h, adapter, target, done, modal, dir, ...prompt };
}

it.each([
  ['live', 'sync'], ['live', 'async'], ['replay', 'sync'], ['replay', 'async'],
] as const)('Keep theirs refreshes %s direct reads (%s first)', async (source, first) => {
  const h = await openNoteConflict(source);
  h.click('Keep theirs');
  await h.done;
  expect(fs.existsSync(h.target)).toBe(false);
  const sync = () => h.surface.readFileSync(h.target, 'utf8');
  const asyncRead = () => h.surface.promises.readFile(h.target, 'utf8');
  const reads = first === 'sync' ? [sync(), await asyncRead()] : [await asyncRead(), sync()];
  expect(reads).toEqual(['remote', 'remote']);
  expect(await h.adapter.read('note.md')).toBe('remote');
  expect(h.remote.readBinary).toHaveBeenCalledTimes(2);
  expect(h.remote.writeBinary).toHaveBeenCalledOnce();
  expect(h.vault.trigger).not.toHaveBeenCalled();
  if (source === 'replay') {
    expect((await OfflineQueue.open(h.dir)).pending()).toEqual([]);
    await h.mgr.replayOfflineQueue('after-reconnect');
    expect(h.open).toHaveBeenCalledOnce();
    expect(h.remote.writeBinary).toHaveBeenCalledOnce();
  }
});

it('leaves a note virtual after an ordinary read and Keep theirs', async () => {
  const h = await openNoteConflict('live', harness(), false);
  h.click('Keep theirs');
  await h.done;
  expect(fs.existsSync(h.target)).toBe(false);
  expect(h.surface.readFileSync(h.target, 'utf8')).toBe('remote');
});

it.each(['Cancel', 'dismiss'] as const)('%s leaves the prior materialized note intact', async action => {
  const h = await openNoteConflict('live');
  if (action === 'dismiss') h.modal.close();
  else h.click(action);
  await h.done;
  expect(fs.readFileSync(h.target, 'utf8')).toBe('warm');
  expect(h.surface.readFileSync(h.target, 'utf8')).toBe('warm');
});

it('Keep theirs preserves independent disk edits', async () => {
  const h = await openNoteConflict('live');
  fs.writeFileSync(h.target, 'independent edit');
  h.click('Keep theirs');
  await h.done;
  expect(h.surface.readFileSync(h.target, 'utf8')).toBe('independent edit');
  expect(await h.adapter.read('note.md')).toBe('remote');
});

it.each(['sync', 'async'])('retries a failed eviction on the next %s read', async first => {
  const disk = harness();
  let blocked = true;
  disk.surface.rmSync = (file, options) => {
    if (blocked && file === path.join(disk.root, 'note.md')) throw new Error('busy');
    fs.rmSync(file, options);
  };
  const h = await openNoteConflict('live', disk);
  h.click('Keep theirs');
  await h.done;
  expect(fs.readFileSync(h.target, 'utf8')).toBe('warm');
  blocked = false;
  const bytes = first === 'sync'
    ? h.surface.readFileSync(h.target, 'utf8')
    : await h.surface.promises.readFile(h.target, 'utf8');
  expect(bytes).toBe('remote');
});

it('leaves the original note available if the paired reread fails', async () => {
  const disk = harness();
  disk.remote.stat.mockResolvedValueOnce(fileStat).mockRejectedValueOnce(new Error('missing pane generation'));
  const h = await openNoteConflict('live', disk);
  h.remote.readBinary.mockRejectedValueOnce(new Error('reread failed'));
  h.click('Keep theirs');
  await h.done;
  expect(h.remote.readBinary).toHaveBeenCalledTimes(3);
  expect(fs.readFileSync(h.target, 'utf8')).toBe('warm');
  h.mgr.pauseForReconnect({});
  expect(await h.adapter.read('note.md')).toBe('warm');
});

it.each(['before', 'after'])('recovery %s Keep theirs preserves the prior disk copy', async timing => {
  const h = await openNoteConflict('replay');
  if (timing === 'after') h.click('Keep theirs');
  h.mgr.pauseForReconnect({});
  await h.done;
  if (timing === 'before') h.click('Keep theirs');
  const pending = (await OfflineQueue.open(h.dir)).pending();
  expect(pending).toHaveLength(timing === 'before' ? 1 : 0);
  expect(fs.readFileSync(h.target, 'utf8')).toBe('warm');
  expect(await h.adapter.read('note.md')).toBe('mine');
  expect(h.remote.writeBinary).toHaveBeenCalledOnce();
});

it('blocks a live overwrite from a prompt opened on the previous transport', async () => {
  const h = harness({}, false);
  expect(await h.mgr.patch()).toBe(true);
  const adapter = h.mgr.dataAdapter!;
  await adapter.readBinary('note.md');
  h.remote.writeBinary.mockRejectedValueOnce(Object.assign(new Error('remote changed'), { code: -32020 }));
  const { opened, click } = captureConflictModal();
  const save = adapter.writeBinary('note.md', new ArrayBuffer(5));
  const rejected = expect(save).rejects.toThrow('reconnecting');
  await opened.promise;
  const run = {};
  h.mgr.pauseForReconnect(run);
  await h.mgr.handoffReconnect(run, h.conn.getAdapterTransport());
  expect(h.mgr.finishReconnect(run)).toBe(true);
  click('Overwrite remote');
  await rejected;
  expect(h.remote.writeBinary).toHaveBeenCalledOnce();
  expect(h.vault.trigger).not.toHaveBeenCalled();
});

async function openConflict(kind: 'write' | 'writeBinary', queueNext = false) {
  const h = harness({}, false);
  const dir = path.join(h.root, '.custom', 'plugins', 'remote-ssh', 'queue');
  const queue = await OfflineQueue.open(dir);
  const op = { kind, path: 'note.md', contentBase64: Buffer.from('offline').toString('base64'), expectedMtime: 1 };
  await queue.enqueue(op);
  if (queueNext) await queue.enqueue({ ...op, path: 'second.md' });
  expect(await h.mgr.patch()).toBe(true);
  if (kind === 'write') await h.mgr.dataAdapter!.read(op.path);
  h.remote.readBinary.mockResolvedValue(Buffer.from('remote'));
  h.remote.writeBinary.mockRejectedValueOnce(Object.assign(new Error('remote changed'), { code: -32020 }));
  const prompt = captureConflictModal();
  const replay = h.mgr.replayOfflineQueue('after-connect');
  const modal = await Promise.race([prompt.opened.promise, replay]);
  if (!modal) throw new Error('Replay finished without opening the expected conflict');
  return { ...h, dir, op, replay, modal, ...prompt };
}

it.each([
  ['write', 'Cancel'],
  ['write', 'Keep theirs'],
  ['write', 'dismiss'],
  ['writeBinary', 'Cancel'],
  ['writeBinary', 'dismiss'],
] as const)('acknowledges %s %s exactly once when recovery immediately follows', async (kind, action) => {
  const h = await openConflict(kind);
  const run = {};
  if (action === 'dismiss') h.modal.close();
  else h.click(action);
  h.mgr.pauseForReconnect(run);
  await h.replay;
  expect((await OfflineQueue.open(h.dir)).pending()).toEqual([]);
  await h.mgr.handoffReconnect(run, h.conn.getAdapterTransport());
  expect(h.mgr.finishReconnect(run)).toBe(true);
  await h.mgr.replayOfflineQueue('after-reconnect');
  expect(h.open).toHaveBeenCalledOnce();
  expect(h.remote.writeBinary).toHaveBeenCalledOnce();
  expect(h.vault.trigger).not.toHaveBeenCalled();
});

it.each([
  ['write', 'Keep mine'],
  ['writeBinary', 'Overwrite remote'],
] as const)('recovery dismisses %s before a late %s and retains FIFO order', async (kind, late) => {
  const h = await openConflict(kind, true);
  h.mgr.pauseForReconnect({});
  await h.replay;
  h.click(late);
  await Promise.resolve();
  expect((await OfflineQueue.open(h.dir)).pending().map(e => e.op)).toEqual([
    h.op, { ...h.op, path: 'second.md' },
  ]);
  expect(h.remote.writeBinary).toHaveBeenCalledOnce();
  expect(h.vault.trigger).not.toHaveBeenCalled();
});

const approvalCases = [
  ['write', 'Keep mine'],
  ['write', 'Save merged'],
  ['writeBinary', 'Overwrite remote'],
] as const;

it.each(approvalCases)('an interrupted %s approval for %s cannot start a retry', async (kind, action) => {
  const h = await openConflict(kind);
  h.click(action);
  h.mgr.pauseForReconnect({});
  await h.replay;
  expect(h.remote.writeBinary).toHaveBeenCalledOnce();
  expect(h.vault.trigger).not.toHaveBeenCalled();
  expect((await OfflineQueue.open(h.dir)).pending().map(entry => entry.op)).toEqual([h.op]);
});

it.each(approvalCases)('retains the failed %s retry for %s', async (kind, action) => {
  const h = await openConflict(kind);
  h.remote.writeBinary.mockRejectedValueOnce(new Error('upload failed'));
  h.click(action);
  await h.replay;
  expect(h.remote.writeBinary).toHaveBeenCalledTimes(2);
  expect(h.vault.trigger).not.toHaveBeenCalled();
  expect((await OfflineQueue.open(h.dir)).pending().map(e => e.op)).toEqual([h.op]);
});

it('counts a confirmed conflict write when recovery starts during stat', async () => {
  const h = await openConflict('writeBinary');
  h.remote.stat.mockImplementationOnce(async () => {
    h.mgr.pauseForReconnect({});
    return fileStat;
  });
  h.click('Overwrite remote');
  await h.replay;
  expect(h.mgr.dataAdapter!.isReconnecting()).toBe(true);
  expect(h.remote.writeBinary).toHaveBeenCalledTimes(2);
  expect((await OfflineQueue.open(h.dir)).pending()).toEqual([]);
  expect(h.vault.trigger).not.toHaveBeenCalled();
});

it('uses the installed merge result for subsequent reads', async () => {
  const h = await openConflict('write');
  h.remote.stat.mockResolvedValue({ ...fileStat, size: 8 });
  h.editor!.value = 'combined';
  h.click('Save merged');
  await h.replay;
  expect(h.remote.writeBinary.mock.calls[1][1].toString()).toBe('combined');
  expect(await h.mgr.dataAdapter!.read('note.md')).toBe('combined');
  expect((await OfflineQueue.open(h.dir)).pending()).toEqual([]);
});

it('persists an acknowledgement retried after a partial journal append', async () => {
  let failCompletion = true;
  const queueDisk = { ...fs.promises, appendFile: async (...args: Parameters<typeof fs.promises.appendFile>) => {
    const [file, data, options] = args;
    if (failCompletion && typeof data === 'string' && data.includes('"type":"completed"')) {
      failCompletion = false;
      await fs.promises.appendFile(file, data.slice(0, 10), options);
      throw Object.assign(new Error('disk filled during append'), { code: 'ENOSPC' });
    }
    await fs.promises.appendFile(...args);
  } };
  const h = harness({}, false, true, queueDisk);
  const queueDir = path.join(h.root, '.custom', 'plugins', 'remote-ssh', 'queue');
  const queue = await OfflineQueue.open(queueDir);
  await queue.enqueue({ kind: 'append', path: 'note.md', contentBase64: 'IQ==' });
  expect(await h.mgr.patch()).toBe(true);
  await h.mgr.replayOfflineQueue('after-connect');
  h.mgr.restore();
  expect(await h.mgr.patch()).toBe(true);
  await h.mgr.replayOfflineQueue('after-connect');
  expect(h.remote.writeBinary).toHaveBeenCalledOnce();
  expect((await OfflineQueue.open(queueDir)).pending()).toEqual([]);
});

it('refreshes the on-demand local copy after a transient eviction stat error', async () => {
  const h = harness();
  const target = path.join(h.root, 'note.md');
  let failNextLocalStat = false;
  const physicalStat = h.surface.statSync;
  h.surface.statSync = ((...args: Parameters<typeof fs.statSync>) => {
    if (failNextLocalStat && args[0] === target) {
      failNextLocalStat = false;
      throw Object.assign(new Error('local note stat failed'), { code: 'EIO' });
    }
    return physicalStat(...args);
  }) as typeof fs.statSync;

  const queueDir = path.join(h.root, '.custom', 'plugins', 'remote-ssh', 'queue');
  const queue = await OfflineQueue.open(queueDir);
  await queue.enqueue({ kind: 'append', path: 'note.md', contentBase64: 'IQ==' });
  let content = Buffer.from('warm');
  h.remote.readBinary.mockImplementation(async () => content);
  h.remote.stat.mockImplementation(async () => ({ ...fileStat, size: content.length }));
  h.remote.writeBinary.mockImplementation(async (_p, data) => {
    content = data;
    failNextLocalStat = true;
  });

  expect(await h.mgr.patch()).toBe(true);
  expect(await h.surface.promises.readFile(target, 'utf8')).toBe('warm');
  await h.mgr.replayOfflineQueue('after-connect');

  expect(failNextLocalStat).toBe(false);
  expect(content.toString()).toBe('warm!');
  expect((await OfflineQueue.open(queueDir)).pending()).toEqual([]);
  expect(await h.surface.promises.readFile(target, 'utf8')).toBe('warm!');
});

it('closes a replay conflict prompt on retirement and leaves the edit pending', async () => {
  const h = harness({}, false);
  const queueDir = path.join(h.root, '.custom', 'plugins', 'remote-ssh', 'queue');
  const queue = await OfflineQueue.open(queueDir);
  const op = { kind: 'write', path: 'note.md', contentBase64: 'b2ZmbGluZQ==', expectedMtime: 1 } as const;
  await queue.enqueue(op);
  vi.stubGlobal('document', { createElement: () => ({ appendChild() {} }) });
  const open = vi.spyOn(obsidian.Modal.prototype, 'open').mockImplementation(() => {});
  const close = vi.spyOn(obsidian.Modal.prototype, 'close').mockImplementation(() => {});
  try {
    h.remote.writeBinary.mockRejectedValueOnce(Object.assign(new Error('Remote changed'), { code: -32020 }));
    expect(await h.mgr.patch()).toBe(true);
    const replay = h.mgr.replayOfflineQueue('after-connect');
    await vi.waitFor(() => expect(open).toHaveBeenCalledOnce());
    h.mgr.restore();
    await replay;

    expect(close).toHaveBeenCalledOnce();
    expect(h.remote.writeBinary).toHaveBeenCalledOnce();
    expect(h.vault.trigger).not.toHaveBeenCalled();
    expect((await OfflineQueue.open(queueDir)).pending().map(e => e.op)).toEqual([op]);
  } finally {
    open.mockRestore();
    close.mockRestore();
  }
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
