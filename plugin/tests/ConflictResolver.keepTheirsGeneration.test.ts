import { describe, expect, it } from 'vitest';
import { ConflictResolver } from '../src/conflict/ConflictResolver';
import { AncestorTracker } from '../src/conflict/AncestorTracker';
import { ReadCache } from '../src/cache/ReadCache';
import { DirCache } from '../src/cache/DirCache';
import { SftpDataAdapter } from '../src/adapter/SftpDataAdapter';
import { ErrorCode } from '../src/proto/types';
import type { RemoteFsClient } from '../src/adapter/RemoteFsClient';
import type { RemoteStat } from '../src/types';

// Keep theirs must not publish mtime 0 when a later stat still has a real
// generation. writeBuffer forwards that cached mtime as expectedMtime, and
// the daemon treats 0 as an unconditional overwrite (atomicWriteFile).

const REMOTE = '/v/note.md';

function statOf(mtime: number, size: number): RemoteStat {
  return {
    isFile: true,
    isDirectory: false,
    isSymbolicLink: false,
    mtime,
    size,
    mode: 0o100644,
  };
}

function precondition(): Error & { code: number } {
  return Object.assign(new Error('precondition failed'), { code: ErrorCode.PreconditionFailed });
}

function keepTheirsPrompt(onAnswer: () => void) {
  return () => ({
    prompt(choose: (value: { decision: 'keep-theirs' }) => void) {
      onAnswer();
      const decision = { decision: 'keep-theirs' as const };
      choose(decision);
      return Promise.resolve(decision);
    },
    close() {},
  });
}

describe('Keep theirs must not drop the next save\'s precondition', () => {
  it('does not overwrite a newer edit after a generation-less conflict snapshot', async () => {
    let file = { data: Buffer.from('base'), mtime: 1000 };
    let snapshotReads = 0;
    const accepted: string[] = [];
    const client = {
      isAlive: () => true,
      onClose: () => () => {},
      stat: async () => statOf(file.mtime, file.data.length),
      exists: async () => true,
      list: async () => [],
      readBinary: async () => Buffer.from(file.data),
      // First conflict snapshot reports no usable generation. A later read
      // (the file now has a normal mtime) must not be cached as 0.
      readBinaryWithMtime: async () => {
        snapshotReads += 1;
        if (snapshotReads === 1) return { data: Buffer.from(file.data), mtime: 0 };
        return { data: Buffer.from(file.data), mtime: file.mtime };
      },
      writeBinary: async (_path: string, data: Buffer, expectedMtime?: number) => {
        if (expectedMtime !== undefined && expectedMtime !== 0 && expectedMtime !== file.mtime) {
          throw precondition();
        }
        accepted.push(data.toString('utf8'));
        file = { data: Buffer.from(data), mtime: file.mtime + 1000 };
      },
      mkdirp: async () => {},
      remove: async () => {},
      rmdir: async () => {},
      rename: async () => {},
      copy: async () => {},
    } as RemoteFsClient;

    const readCache = new ReadCache();
    const tracker = new AncestorTracker();
    const resolver = new ConflictResolver(
      client, readCache, tracker, keepTheirsPrompt(() => {}), null,
    );
    const adapter = new SftpDataAdapter(
      client, '/v', readCache, new DirCache(), 'v', null, null, resolver, tracker,
    );

    await adapter.read('note.md');
    file = { data: Buffer.from('remote-v1'), mtime: 2000 };
    await expect(adapter.write('note.md', 'mine')).rejects.toMatchObject({ code: ErrorCode.PreconditionFailed });

    const cachedMtime = readCache.peek(REMOTE)?.mtime;
    file = { data: Buffer.from('remote-v2'), mtime: 4000 };
    await adapter.write('note.md', 'mine-again').catch(() => {});

    expect({ cachedMtime, accepted, remote: file.data.toString('utf8') }).toEqual({
      cachedMtime: 2000,
      accepted: [],
      remote: 'remote-v2',
    });
  });

  it('does not overwrite a newer edit when the conflict reread stat fails open', async () => {
    let file = { data: Buffer.from('base'), mtime: 1000 };
    let failStat = false;
    const accepted: string[] = [];
    const client = {
      isAlive: () => true,
      onClose: () => () => {},
      stat: async () => {
        if (failStat) throw new Error('transient stat');
        return statOf(file.mtime, file.data.length);
      },
      exists: async () => true,
      list: async () => [],
      readBinary: async () => Buffer.from(file.data),
      writeBinary: async (_path: string, data: Buffer, expectedMtime?: number) => {
        if (expectedMtime !== undefined && expectedMtime !== 0 && expectedMtime !== file.mtime) {
          throw precondition();
        }
        accepted.push(data.toString('utf8'));
        file = { data: Buffer.from(data), mtime: file.mtime + 1000 };
      },
      mkdirp: async () => {},
      remove: async () => {},
      rmdir: async () => {},
      rename: async () => {},
      copy: async () => {},
    } as RemoteFsClient;

    const readCache = new ReadCache();
    const tracker = new AncestorTracker();
    const resolver = new ConflictResolver(
      client, readCache, tracker, keepTheirsPrompt(() => { failStat = false; }), null,
    );
    const adapter = new SftpDataAdapter(
      client, '/v', readCache, new DirCache(), 'v', null, null, resolver, tracker,
    );

    await adapter.read('note.md');
    file = { data: Buffer.from('remote-v1'), mtime: 2000 };
    failStat = true;
    await expect(adapter.write('note.md', 'mine')).rejects.toMatchObject({ code: ErrorCode.PreconditionFailed });

    const cachedMtime = readCache.peek(REMOTE)?.mtime;
    file = { data: Buffer.from('remote-v2'), mtime: 4000 };
    await adapter.write('note.md', 'mine-again').catch(() => {});

    expect({ cachedMtime, accepted, remote: file.data.toString('utf8') }).toEqual({
      cachedMtime: 2000,
      accepted: [],
      remote: 'remote-v2',
    });
  });
});
