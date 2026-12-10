import { once } from 'node:events';
import { Duplex } from 'node:stream';
import { setImmediate } from 'node:timers';
import { describe, expect, it, vi } from 'vitest';
import { LocalOpRegistry } from '../src/adapter/LocalOpRegistry';
import { RpcRemoteFsClient } from '../src/adapter/RpcRemoteFsClient';
import { SftpDataAdapter } from '../src/adapter/SftpDataAdapter';
import { DirCache } from '../src/cache/DirCache';
import { ReadCache } from '../src/cache/ReadCache';
import { PathMapper } from '../src/path/PathMapper';
import { FramedDuplex } from '../src/transport/framing';
import { RpcClient } from '../src/transport/RpcClient';
import type { RemoteStat } from '../src/types';
import { FsChangeListener } from '../src/vault/FsChangeListener';
import { deferred } from './helpers/deferred';
import { fileStat, makeWatchRpc } from './helpers/watchRpc';
import { HarnessVault, HarnessTFile, HarnessTFolder, makeWriterReflector } from './integration/helpers/harnessVault';

function harness() {
  const vault = new HarnessVault();
  const trigger = vi.spyOn(vault, 'trigger');
  const mapper = new PathMapper('mine', '.custom');
  const registry = new LocalOpRegistry();
  const client = { stat: vi.fn(async (_path: string) => fileStat) };
  const cache = new ReadCache();
  const dirs = new DirCache();
  const adapter = new SftpDataAdapter(client as never, '', cache, dirs, 'shadow', mapper);
  const listener = new FsChangeListener(adapter, mapper, registry, makeWriterReflector(vault));
  return { listener, client, files: vault.fileMap, trigger, cache, dirs, registry };
}

describe('FsChangeListener lifecycle', () => {
  it('retires the watch on explicit RPC close before a pending stat can publish', async () => {
    const writes: Buffer[] = [];
    const stream = new Duplex({
      read() {},
      write(chunk: Buffer, _encoding, done) {
        writes.push(chunk);
        done();
      },
    });
    const send = (message: object) => {
      const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...message }));
      stream.push(Buffer.concat([
        Buffer.from(`Content-Length: ${body.length}\r\n\r\n`),
        body,
      ]));
    };
    const rpc = new RpcClient(new FramedDuplex(stream));
    const vault = new HarnessVault();
    const listener = new FsChangeListener(
      { invalidateRemotePath: vi.fn(), toRemote: (path) => path },
      new PathMapper('mine', '.custom'),
      new LocalOpRegistry(),
      makeWriterReflector(vault),
    );
    const ready = listener.bind(rpc, new RpcRemoteFsClient(rpc));
    await vi.waitFor(() => expect(Buffer.concat(writes).toString()).toContain('"method":"fs.watch"'));
    send({ id: 1, result: { subscriptionId: 'sub-1' } });
    await ready;

    send({
      method: 'fs.changed',
      params: { subscriptionId: 'sub-1', path: 'retired.md', event: 'created' },
    });
    await vi.waitFor(() => expect(Buffer.concat(writes).toString()).toContain('"method":"fs.stat"'));
    const peerEnded = once(stream, 'end');
    rpc.close();
    send({ id: 2, result: { type: 'file', mtime: 1000, size: 4, mode: 0o644 } });
    stream.push(null);
    await peerEnded;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(vault.fileMap['retired.md']).toBeUndefined();
  });

  it('shares one watch request while acquisition is pending', async () => {
    const { listener, client } = harness();
    const rpc = makeWatchRpc();
    const watch = deferred<{ subscriptionId: string }>();
    rpc.call.mockReturnValueOnce(watch.promise);

    const first = listener.bind(rpc.connection.rpc, client);
    const second = listener.bind(rpc.connection.rpc, client);
    watch.resolve({ subscriptionId: 'sub-1' });
    await Promise.all([first, second]);
    await listener.bind(rpc.connection.rpc, client);

    expect(rpc.onNotification).toHaveBeenCalledOnce();
    expect(rpc.call).toHaveBeenCalledExactlyOnceWith('fs.watch', { path: '', recursive: true });
    listener.unbind();
    expect(rpc.call).toHaveBeenLastCalledWith('fs.unwatch', { subscriptionId: 'sub-1' });
    expect(rpc.notifications.size).toBe(0);
    expect(rpc.closeHandlers.size).toBe(0);
  });

  it('admits matching early frames in receipt order after the watch acknowledgement', async () => {
    const { listener, client, cache, trigger } = harness();
    const rpc = makeWatchRpc();
    const watch = deferred<{ subscriptionId: string }>();
    cache.put('first.md', Buffer.from('cached'), 1);
    rpc.call.mockImplementationOnce(() => {
      rpc.notify({ subscriptionId: 'sub-1', event: 'created', path: 'first.md' });
      rpc.notify({ subscriptionId: 'unrelated', event: 'created', path: 'wrong.md' });
      rpc.notify({ subscriptionId: 'sub-1', event: 'created', path: 'second.md' });
      return watch.promise;
    });

    const ready = listener.bind(rpc.connection.rpc, client);
    await Promise.resolve();
    expect(rpc.call).toHaveBeenCalledOnce();
    expect(cache.has('first.md')).toBe(true);
    expect(client.stat).not.toHaveBeenCalled();
    expect(trigger).not.toHaveBeenCalled();
    watch.resolve({ subscriptionId: 'sub-1' });
    await ready;
    rpc.notify({ subscriptionId: 'unrelated', event: 'created', path: 'also-wrong.md' });

    await vi.waitFor(() => expect(trigger).toHaveBeenCalledTimes(2));
    expect(cache.has('first.md')).toBe(false);
    expect(client.stat.mock.calls).toEqual([['first.md'], ['second.md']]);
    expect(trigger.mock.calls).toEqual([
      ['create', expect.objectContaining({ path: 'first.md' })],
      ['create', expect.objectContaining({ path: 'second.md' })],
    ]);
  });

  it('reflects a buffered modify before its buffered delete', async () => {
    const { listener, client, files, trigger } = harness();
    const initial = makeWatchRpc('initial');
    await listener.bind(initial.connection.rpc, client);
    initial.notify({ subscriptionId: 'initial', event: 'created', path: 'note.md' });
    await vi.waitFor(() => expect(files['note.md']).toBeDefined());
    listener.unbind();
    trigger.mockClear();

    const recovered = makeWatchRpc('recovered');
    const watch = deferred<{ subscriptionId: string }>();
    const stat = deferred<RemoteStat>();
    client.stat.mockReturnValueOnce(stat.promise);
    recovered.call.mockReturnValueOnce(watch.promise);
    const ready = listener.bind(recovered.connection.rpc, client);
    await Promise.resolve();
    recovered.notify({ subscriptionId: 'recovered', path: 'note.md', event: 'modified' });
    recovered.notify({ subscriptionId: 'recovered', path: 'note.md', event: 'deleted' });
    watch.resolve({ subscriptionId: 'recovered' });
    await vi.waitFor(() => expect(client.stat).toHaveBeenCalledTimes(2));
    stat.reject(new Error('file already gone'));
    await ready;
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(trigger.mock.calls.map(([event]) => event)).toEqual(['modify', 'delete']);
    expect(files['note.md']).toBeUndefined();
  });

  it('invalidates acknowledged live paths while an early stat is pending', async () => {
    const { listener, client, cache, dirs } = harness();
    const rpc = makeWatchRpc();
    const watch = deferred<{ subscriptionId: string }>();
    const slowStat = deferred<RemoteStat>();
    rpc.call.mockReturnValueOnce(watch.promise);
    client.stat.mockReturnValueOnce(slowStat.promise);
    const ready = listener.bind(rpc.connection.rpc, client);
    await Promise.resolve();
    rpc.notify({ subscriptionId: 'sub-1', event: 'created', path: 'slow.md' });
    watch.resolve({ subscriptionId: 'sub-1' });
    await ready;
    expect(client.stat).toHaveBeenCalledExactlyOnceWith('slow.md');

    cache.put('notes/deleted.md', Buffer.from('stale'), 1);
    dirs.put('notes', []);
    try {
      rpc.notify({ subscriptionId: 'sub-1', event: 'deleted', path: 'notes/deleted.md' });
      expect(cache.has('notes/deleted.md')).toBe(false);
      expect(dirs.get('notes')).toBeNull();
    } finally {
      listener.unbind();
      slowStat.resolve(fileStat);
    }
  });

  it('reflects an unrelated live delete while buffered metadata is pending', async () => {
    const { listener, client, files } = harness();
    const initial = makeWatchRpc('initial');
    await listener.bind(initial.connection.rpc, client);
    initial.notify({ subscriptionId: 'initial', event: 'created', path: 'remove.md' });
    await vi.waitFor(() => expect(files['remove.md']).toBeDefined());
    listener.unbind();

    const replacement = makeWatchRpc('replacement');
    const watch = deferred<{ subscriptionId: string }>();
    const stat = deferred<RemoteStat>();
    replacement.call.mockReturnValueOnce(watch.promise);
    client.stat.mockReturnValueOnce(stat.promise);
    try {
      const ready = listener.bind(replacement.connection.rpc, client);
      await Promise.resolve();
      replacement.notify({ subscriptionId: 'replacement', event: 'created', path: 'pending.md' });
      watch.resolve({ subscriptionId: 'replacement' });
      await ready;
      await vi.waitFor(() => expect(client.stat).toHaveBeenCalledWith('pending.md'));

      replacement.notify({ subscriptionId: 'replacement', event: 'deleted', path: 'remove.md' });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(files['remove.md']).toBeUndefined();
    } finally {
      listener.unbind();
      stat.resolve(fileStat);
    }
  });

  it.each(['success', 'failure'])('keeps the replacement binding after a late %s', async (outcome) => {
    const { listener, client, files, cache } = harness();
    const first = makeWatchRpc();
    const replacement = makeWatchRpc('sub-2');
    const watch = deferred<{ subscriptionId: string }>();
    first.call.mockReturnValueOnce(watch.promise);
    const pending = listener.bind(first.connection.rpc, client);
    await Promise.resolve();
    const oldHandler = first.onNotification.mock.calls[0][1];
    first.notify({ subscriptionId: 'sub-1', event: 'created', path: 'buffered.md' });
    listener.unbind();
    expect(first.notifications.size).toBe(0);
    await listener.bind(replacement.connection.rpc, client);

    if (outcome === 'success') watch.resolve({ subscriptionId: 'sub-1' });
    else watch.reject(new Error('first connection lost'));
    await pending;
    cache.put('retired.md', Buffer.from('cached'), 1);
    oldHandler({ subscriptionId: 'sub-1', event: 'created', path: 'retired.md' });
    replacement.notify({ subscriptionId: 'sub-2', event: 'created', path: 'live.md' });
    await vi.waitFor(() => expect(files['live.md']).toBeDefined());

    expect(cache.has('retired.md')).toBe(true);
    expect(client.stat.mock.calls).toEqual([['live.md']]);
    expect(replacement.call).toHaveBeenCalledExactlyOnceWith('fs.watch', { path: '', recursive: true });
    const releaseCalls = first.call.mock.calls.filter(([method]) => method === 'fs.unwatch');
    expect(releaseCalls).toEqual(outcome === 'success' ? [['fs.unwatch', { subscriptionId: 'sub-1' }]] : []);
  });

  it('discards early frames on failure and allows an explicit retry', async () => {
    const { listener, client, files } = harness();
    const rpc = makeWatchRpc();
    rpc.call.mockImplementationOnce(async () => {
      rpc.notify({ subscriptionId: 'sub-1', event: 'created', path: 'failed.md' });
      throw new Error('watch rejected');
    });
    await listener.bind(rpc.connection.rpc, client);
    expect(rpc.notifications.size).toBe(0);
    expect(rpc.closeHandlers.size).toBe(0);

    await listener.bind(rpc.connection.rpc, client);
    rpc.notify({ subscriptionId: 'sub-1', event: 'created', path: 'retried.md' });
    await vi.waitFor(() => expect(files['retried.md']).toBeDefined());
    expect(client.stat.mock.calls).toEqual([['retried.md']]);
  });

  it.each(['created', 'modified'] as const)('drops an in-flight %s after RPC transport loss', async (event) => {
    const { listener, client, trigger, files } = harness();
    const rpc = makeWatchRpc();
    await listener.bind(rpc.connection.rpc, client);
    rpc.notify({ subscriptionId: 'sub-1', event: 'created', path: 'present.md' });
    await vi.waitFor(() => expect(files['present.md']).toBeDefined());
    trigger.mockClear();
    const stat = deferred<RemoteStat>();
    client.stat.mockReturnValueOnce(stat.promise);
    rpc.notify({ subscriptionId: 'sub-1', event, path: event === 'created' ? 'late.md' : 'present.md' });
    expect(client.stat).toHaveBeenCalledTimes(2);

    rpc.connection.close();
    if (event === 'created') stat.resolve(fileStat);
    else stat.reject(new Error('transport lost'));
    await stat.promise.catch(() => null);
    await Promise.resolve();
    expect(trigger).not.toHaveBeenCalled();
    expect(files['late.md']).toBeUndefined();
  });
});

describe('FsChangeListener reflection', () => {
  it('preserves writer echo filtering when watch acknowledgement is delayed', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      const { listener, client, files, registry, trigger } = harness();
      const initial = makeWatchRpc('initial');
      await listener.bind(initial.connection.rpc, client);
      initial.notify({ subscriptionId: 'initial', event: 'created', path: 'note.md' });
      await vi.waitFor(() => expect(files['note.md']).toBeDefined());
      listener.unbind();
      client.stat.mockClear();
      trigger.mockClear();
      registry.record(['note.md']);
      const rpc = makeWatchRpc('replacement');
      const watch = deferred<{ subscriptionId: string }>();
      rpc.call.mockImplementationOnce(() => {
        rpc.notify({ subscriptionId: 'replacement', event: 'modified', path: 'note.md' });
        return watch.promise;
      });
      const ready = listener.bind(rpc.connection.rpc, client);
      await Promise.resolve();
      expect(rpc.call).toHaveBeenCalledExactlyOnceWith('fs.watch', { path: '', recursive: true });
      clock.mockReturnValue(6_001);
      watch.resolve({ subscriptionId: 'replacement' });
      await ready;
      expect(client.stat).not.toHaveBeenCalled();
      expect(trigger).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  });

  it('reflects create, modify, rename and delete with metadata and cache invalidation', async () => {
    const { listener, client, files, trigger, cache, dirs } = harness();
    const rpc = makeWatchRpc();
    await listener.bind(rpc.connection.rpc, client);
    const notify = (event: 'created' | 'modified' | 'renamed' | 'deleted', path: string, newPath?: string) => {
      rpc.notify({ subscriptionId: 'sub-1', event, path, newPath });
    };
    client.stat.mockResolvedValueOnce({ ...fileStat, isFile: false, isDirectory: true });
    notify('created', 'notes');
    await vi.waitFor(() => expect(files.notes).toBeInstanceOf(HarnessTFolder));
    notify('created', 'notes/old.md');
    await vi.waitFor(() => expect(files['notes/old.md']).toBeInstanceOf(HarnessTFile));
    const file = files['notes/old.md'];
    expect(file).toMatchObject({ stat: { ctime: 1000, mtime: 1000, size: 4 } });

    client.stat.mockResolvedValueOnce({ ...fileStat, mtime: 2000, size: 7 });
    notify('modified', 'notes/old.md');
    await vi.waitFor(() => expect(file).toMatchObject({ stat: { ctime: 2000, mtime: 2000, size: 7 } }));
    client.stat.mockRejectedValueOnce(new Error('missing during stat'));
    notify('modified', 'notes/old.md');
    await vi.waitFor(() => expect(trigger).toHaveBeenNthCalledWith(4, 'modify', file));
    client.stat.mockRejectedValueOnce(new Error('missing during stat'));
    notify('created', 'gone.md');
    await Promise.resolve();
    await Promise.resolve();
    expect(files['gone.md']).toBeUndefined();

    notify('renamed', 'notes/old.md');
    expect(files['notes/old.md']).toBe(file);
    expect(trigger).toHaveBeenCalledTimes(4);
    cache.put('notes/old.md', Buffer.from('old'), 1);
    cache.put('new.md', Buffer.from('new'), 1);
    dirs.put('notes', []);
    dirs.put('', []);
    notify('renamed', 'notes/old.md', 'new.md');
    expect(files['new.md']).toBe(file);
    expect(files['notes/old.md']).toBeUndefined();
    expect(cache.has('notes/old.md')).toBe(false);
    expect(cache.has('new.md')).toBe(false);
    expect(dirs.get('notes')).toBeNull();
    expect(dirs.get('')).toBeNull();
    notify('deleted', 'new.md');
    expect(files['new.md']).toBeUndefined();
    expect(trigger.mock.calls.map(([event]) => event)).toEqual(['create', 'create', 'modify', 'modify', 'rename', 'delete']);
  });

  it('applies Client ID mapping and filters foreign, temporary and writer echo paths', async () => {
    const { listener, client, files, registry, cache } = harness();
    const rpc = makeWatchRpc();
    await listener.bind(rpc.connection.rpc, client);
    registry.record(['self.md']);
    for (const path of ['.custom/user/other/workspace.json', '.rsh-write-123.tmp', 'self.md']) {
      cache.put(path, Buffer.from('cached'), 1);
      rpc.notify({ subscriptionId: 'sub-1', event: 'created', path });
      expect(cache.has(path)).toBe(true);
    }
    const privatePath = '.custom/user/mine/workspace.json';
    cache.put(privatePath, Buffer.from('cached'), 1);
    rpc.notify({ subscriptionId: 'sub-1', event: 'created', path: privatePath });
    await vi.waitFor(() => expect(files['.custom/workspace.json']).toBeInstanceOf(HarnessTFile));

    expect(client.stat.mock.calls).toEqual([[privatePath]]);
    expect(cache.has(privatePath)).toBe(false);
  });
});
