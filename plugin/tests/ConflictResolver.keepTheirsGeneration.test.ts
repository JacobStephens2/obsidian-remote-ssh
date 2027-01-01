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
  it.each(['RPC', 'SFTP'])('keeps the precondition after a missing %s snapshot version', async transport => {
    let file = { data: Buffer.from('base'), mtime: 1000 };
    let missingVersion = false;
    const preconditions: (number | undefined)[] = [];
    const client = {
      isAlive: () => true,
      onClose: () => () => {},
      stat: async () => {
        if (missingVersion) throw new Error('transient stat');
        return statOf(file.mtime, file.data.length);
      },
      exists: async () => true,
      list: async () => [],
      readBinary: async () => Buffer.from(file.data),
      readBinaryWithMtime: transport === 'RPC' ? async () => ({
        data: Buffer.from(file.data), mtime: missingVersion ? 0 : file.mtime,
      }) : undefined,
      writeBinary: async (_path: string, data: Buffer, expectedMtime?: number) => {
        preconditions.push(expectedMtime);
        if (expectedMtime !== undefined && expectedMtime !== 0 && expectedMtime !== file.mtime) {
          throw precondition();
        }
        file = { data: Buffer.from(data), mtime: file.mtime + 1000 };
      },
      mkdirp: async () => {},
      remove: async () => {},
      rmdir: async () => {},
      rename: async () => {},
      copy: async () => {},
    } as RemoteFsClient;

    const resolver = new ConflictResolver(client, keepTheirsPrompt(() => { missingVersion = false; }), null);
    const adapter = new SftpDataAdapter(
      client, '/v', new ReadCache(), new DirCache(), 'v', null, null, resolver, new AncestorTracker(),
    );

    await adapter.read('note.md');
    file = { data: Buffer.from('remote-v1'), mtime: 2000 };
    // RPC returns zero in the pane. With SFTP the pane stat fails.
    // Both recover a usable version after the choice.
    missingVersion = true;
    await expect(adapter.write('note.md', 'mine')).rejects.toMatchObject({ code: ErrorCode.PreconditionFailed });

    file = { data: Buffer.from('remote-v2'), mtime: 4000 };
    await expect(adapter.write('note.md', 'mine-again')).rejects.toMatchObject({ code: ErrorCode.PreconditionFailed });
    expect(preconditions).toEqual([1000, 2000]);
    expect(file.data.toString('utf8')).toBe('remote-v2');
  });
});
