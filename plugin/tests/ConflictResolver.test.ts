import { describe, it, expect, vi } from 'vitest';
import { ConflictResolver, type TextConflictDecision } from '../src/conflict/ConflictResolver';
import type { RemoteFsClient } from '../src/adapter/RemoteFsClient';
import type { RemoteStat } from '../src/types';
import { answering } from './helpers/conflictPrompt';
import { deferred } from './helpers/deferred';

// ─── minimal fake client ─────────────────────────────────────────────────────

function makeClient(overrides: Partial<RemoteFsClient> = {}): RemoteFsClient {
  return {
    isAlive:    () => true,
    onClose:    () => () => {},
    stat:       async () => ({ isFile: true, isDirectory: false, isSymbolicLink: false, mtime: 1000, size: 10, mode: 0o644 } as RemoteStat),
    exists:     async () => true,
    list:       async () => [],
    readBinary: async () => Buffer.from('remote content'),
    writeBinary:async () => {},
    mkdirp:     async () => {},
    remove:     async () => {},
    rmdir:      async () => {},
    rename:     async () => {},
    copy:       async () => {},
    ...overrides,
  };
}

const ORIGINAL_ERROR = new Error('PreconditionFailed');
const MINE           = Buffer.from('my edit');
const REMOTE_PATH    = 'vault/note.md';
const NORM_PATH      = 'note.md';
const ANCESTOR       = { content: 'base', mtime: 1 };

function connectedAttempt() {
  const controller = new AbortController();
  const { signal } = controller;
  const request = {
    signal,
    isCurrent: () => !signal.aborted,
    checkConnected: () => signal.throwIfAborted(),
  };
  return { controller, request };
}

it('records the first current Cancel even if recovery starts before the promise answers', async () => {
  const { controller, request } = connectedAttempt();
  const answer = deferred<boolean>();
  const writeBinary = vi.fn(async () => {});
  const resolver = new ConflictResolver(makeClient({ writeBinary }), null,
    () => ({
      prompt(choose) {
        choose(false);
        choose(true);
        controller.abort();
        return answer.promise;
      },
      close() {},
    }));
  const result = resolver.resolve(NORM_PATH, REMOTE_PATH, MINE, null, ORIGINAL_ERROR, request);
  answer.resolve(true);
  await expect(result).resolves.toEqual({ status: 'declined', error: ORIGINAL_ERROR });
  expect(writeBinary).not.toHaveBeenCalled();
});

it.each([true, false])('aborts an unanswered prompt before close can cancel it (text: %s)', async isText => {
  const { controller, request } = connectedAttempt();
  const opened = deferred<void>();
  const writeBinary = vi.fn(async () => {});
  let lateClick!: () => void;
  let lateAnswer!: () => void;
  let closed = false;
  function prompt<T>(cancel: T, overwrite: T) {
    const answer = deferred<T>();
    let dismiss!: () => void;
    return {
      prompt(choose: (value: T) => void) {
        dismiss = () => choose(cancel);
        lateClick = () => choose(overwrite);
        lateAnswer = () => answer.resolve(overwrite);
        opened.resolve();
        return answer.promise;
      },
      close() {
        closed = true;
        if (isText) dismiss();
      },
    };
  }
  const resolver = new ConflictResolver(makeClient({ writeBinary }),
    () => prompt<TextConflictDecision>({ decision: 'cancel' }, { decision: 'keep-theirs' }),
    () => prompt(false, true));
  const result = resolver.resolve(NORM_PATH, REMOTE_PATH, MINE, isText ? ANCESTOR : null, ORIGINAL_ERROR, request);
  await opened.promise;
  controller.abort(new Error('retired'));
  await expect(result).rejects.toThrow('retired');
  expect(closed).toBe(true);
  lateClick();
  lateAnswer();
  await Promise.resolve();
  expect(writeBinary).not.toHaveBeenCalled();
});

it('checks the connection again between an overwrite click and the retry', async () => {
  const { controller, request } = connectedAttempt();
  const writeBinary = vi.fn(async () => {});
  const resolver = new ConflictResolver(makeClient({ writeBinary }), null,
    () => ({
      async prompt(choose) {
        choose(true);
        controller.abort(new Error('retired'));
        return false;
      },
      close() {},
    }));
  await expect(resolver.resolve(NORM_PATH, REMOTE_PATH, MINE, null, ORIGINAL_ERROR, request))
    .rejects.toThrow('retired');
  expect(writeBinary).not.toHaveBeenCalled();
});

it('keeps concurrent attempts independent when the merge answers out of order', async () => {
  const writeBinary = vi.fn(async () => {});
  const opened = deferred<(decision: TextConflictDecision) => void>();
  const answer = deferred<TextConflictDecision>();
  const resolver = new ConflictResolver(makeClient({ writeBinary }),
    () => ({
      prompt(choose) { opened.resolve(choose); return answer.promise; },
      close() {},
    }),
    () => answering(false));
  const text = resolver.resolve(NORM_PATH, REMOTE_PATH, MINE, ANCESTOR, ORIGINAL_ERROR);
  const click = await opened.promise;
  const binary = resolver.resolve('photo.png', 'vault/photo.png', MINE, null, ORIGINAL_ERROR);
  click({ decision: 'merged', content: 'both edits' });
  click({ decision: 'cancel' });
  answer.resolve({ decision: 'keep-mine' });
  await expect(binary).resolves.toEqual({ status: 'declined', error: ORIGINAL_ERROR });
  await expect(text).resolves.toEqual({ status: 'written', data: Buffer.from('both edits') });
  expect(writeBinary).toHaveBeenCalledOnce();
});

// ─── swapClient ──────────────────────────────────────────────────────────────

describe('ConflictResolver.swapClient', () => {
  it('switches the client used for subsequent resolves', async () => {
    const firstWrite  = vi.fn(async () => {});
    const secondWrite = vi.fn(async () => {});

    const first  = makeClient({ writeBinary: firstWrite });
    const second = makeClient({ writeBinary: secondWrite });

    const resolver = new ConflictResolver(
      first,
      () => answering({ decision: 'keep-mine' }),
      null,
    );

    resolver.swapClient(second);
    await resolver.resolve(NORM_PATH, REMOTE_PATH, MINE, ANCESTOR, ORIGINAL_ERROR);

    expect(firstWrite).not.toHaveBeenCalled();
    expect(secondWrite).toHaveBeenCalledWith(REMOTE_PATH, MINE, undefined, undefined);
  });
});

// ─── 3-way text conflict ─────────────────────────────────────────────────────

describe('ConflictResolver.resolve — 3-way text path', () => {
  it.each([true, false])('does not open either prompt after an interrupted reread (success: %s)', async success => {
    const { controller, request } = connectedAttempt();
    const started = deferred<void>();
    const read = deferred<Buffer>();
    const client = makeClient({ readBinary: () => { started.resolve(); return read.promise; } });
    const merge = vi.fn(() => answering({ decision: 'cancel' }));
    const overwrite = vi.fn(() => answering(false));
    const resolver = new ConflictResolver(client, merge, overwrite);
    const result = resolver.resolve(NORM_PATH, REMOTE_PATH, MINE, ANCESTOR, ORIGINAL_ERROR, request);
    await started.promise;
    controller.abort(new Error('retired'));
    if (success) read.resolve(Buffer.from('remote'));
    else read.reject(new Error('read failed'));
    await expect(result).rejects.toThrow('retired');
    expect(merge).not.toHaveBeenCalled();
    expect(overwrite).not.toHaveBeenCalled();
  });

  it.each([true, false])('waits for the remote retry through recovery (confirmed: %s)', async confirmed => {
    const { controller, request } = connectedAttempt();
    const started = deferred<void>();
    const upload = deferred<void>();
    const resolver = makeText3Way(async () => ({ decision: 'keep-mine' }), {
      writeBinary: () => { started.resolve(); return upload.promise; },
    });
    const result = resolver.resolve(NORM_PATH, REMOTE_PATH, MINE, ANCESTOR, ORIGINAL_ERROR, request);
    await started.promise;
    controller.abort(new Error('retired'));
    if (confirmed) {
      upload.resolve();
      await expect(result).resolves.toEqual({ status: 'written', data: MINE });
    } else {
      const error = new Error('upload failed');
      upload.reject(error);
      await expect(result).rejects.toBe(error);
    }
  });

  function makeText3Way(
    decision: () => Promise<TextConflictDecision>,
    clientOverrides?: Partial<RemoteFsClient>,
  ) {
    return new ConflictResolver(
      makeClient(clientOverrides),
      () => ({ prompt: decision, close() {} }),
      null,
    );
  }

  it('keep-mine: writes mine to remote and returns mine', async () => {
    const writeSpy = vi.fn(async () => {});
    const resolver = makeText3Way(
      async () => ({ decision: 'keep-mine' }),
      { writeBinary: writeSpy },
    );
    const result = await resolver.resolve(NORM_PATH, REMOTE_PATH, MINE, ANCESTOR, ORIGINAL_ERROR);
    expect(result).toEqual({ status: 'written', data: MINE });
    expect(writeSpy).toHaveBeenCalledWith(REMOTE_PATH, MINE, undefined, undefined);
  });

  it('refuses to overwrite a newer edit made while the merge pane was open', async () => {
    let mtime = 2;
    let remote = 'their first edit';
    const resolver = makeText3Way(
      async () => {
        remote = 'their second edit';
        mtime = 3;
        return { decision: 'merged', content: 'merge based on first edit' };
      },
      {
        readBinary: async () => Buffer.from(remote),
        stat: async () => ({ mtime } as RemoteStat),
        async writeBinary(_path, bytes, expected) {
          if (expected !== undefined && expected !== mtime) throw Error('file changed');
          remote = bytes.toString();
        },
      },
    );
    const result = resolver.resolve(NORM_PATH, REMOTE_PATH, MINE, ANCESTOR, ORIGINAL_ERROR);
    await expect(result).rejects.toThrow('file changed');
    expect(remote).toBe('their second edit');
  });

  it('does not submit a hand merge with the daemon’s unchecked mtime zero', async () => {
    const writeBinary = vi.fn(async () => {});
    const resolver = makeText3Way(
      async () => ({ decision: 'merged', content: 'manual edit' }),
      { writeBinary, stat: async () => ({ mtime: 0 } as RemoteStat) },
    );
    await expect(resolver.resolve(NORM_PATH, REMOTE_PATH, MINE, ANCESTOR, ORIGINAL_ERROR))
      .rejects.toBe(ORIGINAL_ERROR);
    expect(writeBinary).not.toHaveBeenCalled();
  });

  it('merged: writes merged content and returns the merged buffer', async () => {
    const writeSpy = vi.fn(async () => {});
    const resolver = makeText3Way(
      async () => ({ decision: 'merged', content: 'hand-merged result' }),
      { writeBinary: writeSpy },
    );
    const result = await resolver.resolve(NORM_PATH, REMOTE_PATH, MINE, ANCESTOR, ORIGINAL_ERROR);
    expect(result).toEqual({ status: 'written', data: Buffer.from('hand-merged result') });
    expect(writeSpy).toHaveBeenCalledWith(
      REMOTE_PATH,
      Buffer.from('hand-merged result', 'utf8'),
      1000,
      undefined,
    );
  });

  it('keep-theirs: returns the remote version alongside the original error', async () => {
    const remoteBuf = Buffer.from('their version');
    const statSpy   = vi.fn(async (): Promise<RemoteStat> => ({ isFile: true, isDirectory: false, isSymbolicLink: false, mtime: 9999, size: 13, mode: 0o644 }));
    const resolver = makeText3Way(
      async () => ({ decision: 'keep-theirs' }),
      { readBinary: async () => remoteBuf, stat: statSpy },
    );
    await expect(resolver.resolve(NORM_PATH, REMOTE_PATH, MINE, ANCESTOR, ORIGINAL_ERROR))
      .resolves.toEqual({
        status: 'declined', error: ORIGINAL_ERROR, adopt: { data: remoteBuf, mtime: 9999 },
      });
  });

  it('keep-theirs: returns the displayed bytes with mtime 0 if stat fails', async () => {
    const remoteBuf = Buffer.from('their version');
    const resolver = makeText3Way(
      async () => ({ decision: 'keep-theirs' }),
      {
        readBinary: async () => remoteBuf,
        stat: async () => { throw new Error('stat failed'); },
      },
    );
    await expect(resolver.resolve(NORM_PATH, REMOTE_PATH, MINE, ANCESTOR, ORIGINAL_ERROR))
      .resolves.toEqual({
        status: 'declined', error: ORIGINAL_ERROR, adopt: { data: remoteBuf, mtime: 0 },
      });
  });

  it.each([
    [0, 0],
    [200, 100],
  ])('Keep theirs pairs the displayed bytes with the right version after stat returns %i', async (mtime, expected) => {
    const data = Buffer.from('displayed');
    const resolver = makeText3Way(async () => ({ decision: 'keep-theirs' }), {
      readBinaryWithMtime: async () => ({ data, mtime: 100 }),
      stat: async () => ({ mtime } as RemoteStat),
    });
    await expect(resolver.resolve(NORM_PATH, REMOTE_PATH, MINE, ANCESTOR, ORIGINAL_ERROR))
      .resolves.toEqual({
        status: 'declined', error: ORIGINAL_ERROR, adopt: { data, mtime: expected },
      });
  });

  it.each([
    ['stable', 200, 200],
    ['failed', 200, 200],
    ['zero', 0, 0],
    ['changed', 200, 300],
  ] as const)('recovers a missing pane version only from a stable SFTP pair (%s)', async (scenario, before, after) => {
    const stat = vi.fn<RemoteFsClient['stat']>()
      .mockRejectedValueOnce(new Error('missing pane version'))
      .mockResolvedValueOnce({ mtime: 200 } as RemoteStat)
      .mockResolvedValueOnce({ mtime: before } as RemoteStat)
      .mockResolvedValueOnce({ mtime: after } as RemoteStat);
    const data = Buffer.from('fresh');
    const readBinary = vi.fn<RemoteFsClient['readBinary']>().mockResolvedValueOnce(Buffer.from('pane'));
    if (scenario === 'failed') readBinary.mockRejectedValueOnce(new Error('reread failed'));
    else readBinary.mockResolvedValueOnce(data);
    const resolver = makeText3Way(async () => ({ decision: 'keep-theirs' }), { stat, readBinary });
    const result = await resolver.resolve(NORM_PATH, REMOTE_PATH, MINE, ANCESTOR, ORIGINAL_ERROR);
    const declined = { status: 'declined', error: ORIGINAL_ERROR };
    expect(result).toEqual(scenario === 'stable' ? { ...declined, adopt: { data, mtime: 200 } } : declined);
    expect(readBinary).toHaveBeenCalledTimes(2);
  });

  it('cancel: returns the original error', async () => {
    const resolver = makeText3Way(async () => ({ decision: 'cancel' }));
    await expect(resolver.resolve(NORM_PATH, REMOTE_PATH, MINE, ANCESTOR, ORIGINAL_ERROR))
      .resolves.toEqual({ status: 'declined', error: ORIGINAL_ERROR });
  });

  it('textPrompt rejection is treated as cancel — returns the original error', async () => {
    const resolver = makeText3Way(async () => { throw new Error('modal closed'); });
    await expect(resolver.resolve(NORM_PATH, REMOTE_PATH, MINE, ANCESTOR, ORIGINAL_ERROR))
      .resolves.toEqual({ status: 'declined', error: ORIGINAL_ERROR });
  });

  it('readBinary failure falls back to two-choice modal (no writePrompt → declines)', async () => {
    const resolver = new ConflictResolver(
      makeClient({ readBinary: async () => { throw new Error('SFTP fail'); } }),
      () => answering({ decision: 'keep-mine' }),
      null, // no writePrompt
    );
    await expect(resolver.resolve(NORM_PATH, REMOTE_PATH, MINE, ANCESTOR, ORIGINAL_ERROR))
      .resolves.toEqual({ status: 'declined', error: ORIGINAL_ERROR });
  });

  it('readBinary failure falls back to two-choice modal (writePrompt true → returns mine)', async () => {
    const writeSpy = vi.fn(async () => {});
    const resolver = new ConflictResolver(
      makeClient({ readBinary: async () => { throw new Error('SFTP fail'); }, writeBinary: writeSpy }),
      () => answering({ decision: 'keep-mine' }),
      () => answering(true),
    );
    const result = await resolver.resolve(NORM_PATH, REMOTE_PATH, MINE, ANCESTOR, ORIGINAL_ERROR);
    expect(result).toEqual({ status: 'written', data: MINE });
    expect(writeSpy).toHaveBeenCalledWith(REMOTE_PATH, MINE, undefined, undefined);
  });

  it('ancestor === null falls through to two-choice modal', async () => {
    const resolver = new ConflictResolver(
      makeClient(),
      () => answering({ decision: 'keep-mine' }),
      () => answering(false),        // user cancels
    );
    await expect(resolver.resolve(NORM_PATH, REMOTE_PATH, MINE, null, ORIGINAL_ERROR))
      .resolves.toEqual({ status: 'declined', error: ORIGINAL_ERROR });
  });
});

// ─── two-choice fallback ─────────────────────────────────────────────────────

describe('ConflictResolver.resolve — two-choice fallback (binary / no ancestor)', () => {
  it('no writePrompt → returns the original error', async () => {
    const resolver = new ConflictResolver(
      makeClient(), null, null,
    );
    await expect(resolver.resolve(NORM_PATH, REMOTE_PATH, MINE, null, ORIGINAL_ERROR))
      .resolves.toEqual({ status: 'declined', error: ORIGINAL_ERROR });
  });

  it('writePrompt returns false → returns the original error', async () => {
    const resolver = new ConflictResolver(
      makeClient(), null, () => answering(false),
    );
    await expect(resolver.resolve(NORM_PATH, REMOTE_PATH, MINE, null, ORIGINAL_ERROR))
      .resolves.toEqual({ status: 'declined', error: ORIGINAL_ERROR });
  });

  it('writePrompt rejects → treated as false → returns the original error', async () => {
    const resolver = new ConflictResolver(
      makeClient(), null,
      () => answering<boolean>(Promise.reject(new Error('modal error'))),
    );
    await expect(resolver.resolve(NORM_PATH, REMOTE_PATH, MINE, null, ORIGINAL_ERROR))
      .resolves.toEqual({ status: 'declined', error: ORIGINAL_ERROR });
  });

  it('writePrompt returns true → writes mine and returns mine', async () => {
    const writeSpy = vi.fn(async () => {});
    const resolver = new ConflictResolver(
      makeClient({ writeBinary: writeSpy }),
      null, () => answering(true),
    );
    const result = await resolver.resolve(NORM_PATH, REMOTE_PATH, MINE, null, ORIGINAL_ERROR);
    expect(result).toEqual({ status: 'written', data: MINE });
    expect(writeSpy).toHaveBeenCalledWith(REMOTE_PATH, MINE, undefined, undefined);
  });

  it('skips the text prompt when the caller supplies no ancestor', async () => {
    const textPrompt = vi.fn(() => answering<TextConflictDecision>({ decision: 'keep-mine' }));
    const resolver = new ConflictResolver(
      makeClient(), textPrompt, () => answering(false),
    );
    await expect(resolver.resolve(NORM_PATH, REMOTE_PATH, MINE, null, ORIGINAL_ERROR))
      .resolves.toEqual({ status: 'declined', error: ORIGINAL_ERROR });
    expect(textPrompt).not.toHaveBeenCalled();
  });

  it('uses the two-choice path without a text prompt even when an ancestor exists', async () => {
    const resolver = new ConflictResolver(
      makeClient(), null, () => answering(false),
    );
    await expect(resolver.resolve(NORM_PATH, REMOTE_PATH, MINE, ANCESTOR, ORIGINAL_ERROR))
      .resolves.toEqual({ status: 'declined', error: ORIGINAL_ERROR });
  });
});
