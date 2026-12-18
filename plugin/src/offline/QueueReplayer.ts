import type { OfflineQueue, QueueEntry, QueuedOp } from './OfflineQueue';
import { logger } from '../util/logger';
import { errorMessage } from '../util/errorMessage';

/**
 * Slim adapter surface the replayer drives. Matches
 * `SftpDataAdapter.replayQueuedOp` so a fake adapter (test fixture)
 * can satisfy the same contract.
 */
export type ReplayOutcome =
  | { result: 'ok' }
  | { result: 'conflict' }
  | { result: 'error'; message: string };

export interface ReplayTarget {
  replayQueuedOp(op: QueuedOp, signal: AbortSignal): Promise<ReplayOutcome>;
}

export interface ReplayReport {
  /** Ops that landed cleanly (or whose conflict modal returned a definitive resolution). */
  drained: number;
  /** Ops the user resolved by picking `keep-theirs` / cancelling — counted as user-decided. */
  conflicts: number;
  /** Ops that errored; queue entry stays pending for the next reconnect to retry. */
  errors: Array<{ id: number; message: string }>;
}

interface ReplayBinding {
  target: ReplayTarget;
  controller: AbortController;
  drain?: Promise<ReplayReport>;
}

function emptyReport(): ReplayReport {
  return { drained: 0, conflicts: 0, errors: [] };
}

/** Owns the FIFO and its in-flight acknowledgement across transport bindings. */
export class QueueReplayer {
  private binding: ReplayBinding | undefined;
  private previousDrain: Promise<unknown> = Promise.resolve();
  private completion?: { id: number; result: 'ok' | 'conflict' };

  constructor(private readonly queue: OfflineQueue) {}

  bind(target: ReplayTarget): void {
    this.retire();
    this.binding = { target, controller: new AbortController() };
  }

  retire(): void {
    const binding = this.binding;
    this.binding = undefined;
    binding?.controller.abort();
  }

  run(publish?: (report: ReplayReport) => void): Promise<ReplayReport> {
    const binding = this.binding;
    if (!binding) return Promise.resolve(emptyReport());
    if (binding.drain) return binding.drain;
    const { target, controller: { signal } } = binding;
    binding.drain = this.previousDrain.then(async () => {
      const report = await this.drain(target, signal);
      if (!signal.aborted) publish?.(report);
      return report;
    });
    this.previousDrain = binding.drain.catch(() => {});
    return binding.drain;
  }

  private async drain(target: ReplayTarget, signal: AbortSignal): Promise<ReplayReport> {
    const report = emptyReport();
    while (!signal.aborted) {
      const completed = await this.queue.withHead(entry => {
        if (signal.aborted) return false;
        // A discard may have removed the entry after its remote effect.
        if (this.completion?.id !== entry?.id) this.completion = undefined;
        return entry ? this.replayEntry(entry, target, signal, report) : false;
      });
      if (!completed) break;
    }
    return report;
  }

  private async replayEntry(
    entry: QueueEntry, target: ReplayTarget, signal: AbortSignal, report: ReplayReport,
  ): Promise<boolean> {
    try {
      if (!this.completion) {
        const outcome = await target.replayQueuedOp(entry.op, signal);
        if (outcome.result === 'error') throw new Error(outcome.message);
        this.completion = { id: entry.id, result: outcome.result };
      }
      await this.queue.markCompleted(entry.id);
      if (this.completion.result === 'ok') report.drained++;
      else report.conflicts++;
      this.completion = undefined;
      return true;
    } catch (e) {
      if (!signal.aborted || this.completion) {
        const message = errorMessage(e);
        report.errors.push({ id: entry.id, message });
        logger.warn(`QueueReplayer: entry #${entry.id} (${entry.op.kind}): ${message}`);
      }
      return false;
    }
  }
}
