import type { AncestorEntry } from './AncestorTracker';
import type { RemoteFsClient } from '../adapter/RemoteFsClient';
import { logger } from '../util/logger';
import { asError, errorMessage } from '../util/errorMessage';

export interface ThreeWayPanes {
  ancestor: string;
  mine: string;
  theirs: string;
}

export type TextConflictDecision =
  | { decision: 'keep-mine' }
  | { decision: 'keep-theirs' }
  | { decision: 'merged'; content: string }
  | { decision: 'cancel' };

export interface ConflictPrompt<T> {
  prompt(onChoice: (choice: T) => void): Promise<T>;
  close(): void;
}

export type WriteConflictPrompt = (vaultPath: string) => ConflictPrompt<boolean>;
export type TextConflictPrompt = (vaultPath: string, panes: ThreeWayPanes) => ConflictPrompt<TextConflictDecision>;

interface RemoteVersion {
  data: Buffer;
  mtime: number;
}

export type WriteResult =
  | { status: 'written'; data: Buffer }
  | { status: 'declined'; error: unknown; adopt?: RemoteVersion };

export interface ConnectedWriteRequest {
  signal: AbortSignal;
  isCurrent: () => boolean;
  checkConnected: () => void;
  validateMerge?: (content: string) => void;
}

// A click can precede recovery by less than a microtask. Accept the first
// delivery synchronously, even when the prompt also returns that choice.
async function ask<T>(modal: ConflictPrompt<T>, cancel: T, request?: ConnectedWriteRequest): Promise<T> {
  request?.checkConnected();
  const signal = request?.signal;
  let abort!: () => void;
  try {
    return await new Promise<T>((resolve, reject) => {
      let settled = false;
      const choose = (choice: T) => {
        if (settled) return;
        settled = true;
        try {
          request?.checkConnected();
          resolve(choice);
        } catch (error) {
          reject(asError(error));
        }
      };
      abort = () => {
        if (settled) return;
        // Both modal close handlers report Cancel, even during recovery.
        settled = true;
        reject(asError(signal?.reason));
        modal.close();
      };
      signal?.addEventListener('abort', abort, { once: true });
      modal.prompt(choose).then(choose, () => choose(cancel));
    });
  } finally {
    signal?.removeEventListener('abort', abort);
  }
}

/** Resolve a failed expected-mtime write against the transport that received it. */
export class ConflictResolver {
  constructor(
    private client: RemoteFsClient,
    private readonly textPrompt: TextConflictPrompt | null,
    private readonly writePrompt: WriteConflictPrompt | null,
  ) {}

  swapClient(newClient: RemoteFsClient): void {
    this.client = newClient;
  }

  async resolve(
    normalizedPath: string,
    remote: string,
    mine: Buffer,
    ancestor: AncestorEntry | null,
    originalError: unknown,
    request?: ConnectedWriteRequest,
  ): Promise<WriteResult> {
    const { client } = this;
    const declined = { status: 'declined' as const, error: originalError };
    request?.checkConnected();
    const snapshot = ancestor && this.textPrompt ? await this.reread(client, remote, request) : null;
    request?.checkConnected();

    let data = mine;
    let expectedMtime: number | undefined;
    if (ancestor && snapshot && this.textPrompt) {
      const theirs = snapshot.data;
      const modal = this.textPrompt(normalizedPath, {
        ancestor: ancestor.content,
        mine: mine.toString('utf8'),
        theirs: theirs.toString('utf8'),
      });
      const choice = await ask<TextConflictDecision>(modal, { decision: 'cancel' }, request);
      if (choice.decision === 'keep-theirs') {
        // Recovery after the choice still completes replay, even if we
        // cannot supply a version for the adapter to adopt.
        if (request && !request.isCurrent()) return declined;
        let current = 0;
        try {
          current = (await client.stat(remote)).mtime;
        } catch { /* best effort */ }
        if (request && !request.isCurrent()) return declined;
        if (!current) return { ...declined, adopt: { data: theirs, mtime: 0 } };
        if (!snapshot.mtime) {
          // A zero precondition would let the next save overwrite a real
          // generation. Recover both bytes and version or adopt neither.
          const fresh = await this.readPaired(client, remote).catch(() => null);
          if (!fresh || (request && !request.isCurrent())) return declined;
          return { ...declined, adopt: fresh };
        }
        // Never stamp the displayed bytes with a newer edit's mtime.
        // A version mismatch forces the next read to fetch fresh bytes.
        return { ...declined, adopt: { data: theirs, mtime: snapshot.mtime } };
      }
      if (choice.decision === 'cancel') return declined;
      if (choice.decision === 'merged') {
        request?.checkConnected();
        request?.validateMerge?.(choice.content);
        // Bind a hand merge to the pane's version. The daemon treats
        // zero as an unconditional overwrite.
        if (!snapshot.mtime) throw originalError;
        expectedMtime = snapshot.mtime;
        data = Buffer.from(choice.content, 'utf8');
      }
    } else if (!this.writePrompt || !await ask(this.writePrompt(normalizedPath), false, request)) {
      return declined;
    }

    request?.checkConnected();
    await client.writeBinary(remote, data, expectedMtime, request?.checkConnected);
    return { status: 'written', data };
  }

  /** Bytes and a non-zero mtime from one generation. Null when they cannot be paired. */
  private async readPaired(
    client: RemoteFsClient, remote: string,
  ): Promise<RemoteVersion | null> {
    if (client.readBinaryWithMtime) {
      const fresh = await client.readBinaryWithMtime(remote);
      return fresh.mtime ? { data: fresh.data, mtime: fresh.mtime } : null;
    }
    const before = await client.stat(remote).then(s => s.mtime, () => 0);
    const data = await client.readBinary(remote);
    const after = await client.stat(remote).then(s => s.mtime, () => 0);
    if (!before || before !== after) return null;
    return { data, mtime: after };
  }

  private async reread(
    client: RemoteFsClient, remote: string, request?: ConnectedWriteRequest,
  ): Promise<{ data: Buffer; mtime?: number } | null> {
    try {
      if (client.readBinaryWithMtime) return await client.readBinaryWithMtime(remote);
      // With separate requests, taking the timestamp first errs on the
      // side of rejecting a merge if the file changes during the read.
      const mtime = await client.stat(remote).then(s => s.mtime, () => undefined);
      request?.checkConnected();
      return { data: await client.readBinary(remote), mtime };
    } catch (e) {
      request?.checkConnected();
      logger.warn(
        `ConflictResolver: re-read of "${remote}" failed (${errorMessage(e)}); ` +
        'falling back to the two-choice modal',
      );
      return null;
    }
  }
}
