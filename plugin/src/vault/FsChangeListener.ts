import { toObsidianStat, type SftpDataAdapter } from '../adapter/SftpDataAdapter';
import type { LocalOpRegistry } from '../adapter/LocalOpRegistry';
import type { RemoteFsClient } from '../adapter/RemoteFsClient';
import type { PathMapper } from '../path/PathMapper';
import type { RpcClient } from '../transport/RpcClient';
import type { FsChangedParams } from '../proto/types';
import { interpretWatchEvent, type WatchEventAction } from '../path/WatchEventFilter';
import type { VaultModelBuilder } from './VaultModelBuilder';
import { logger } from '../util/logger';
import { perfTracer } from '../util/PerfTracer';
import { errorMessage } from '../util/errorMessage';

type WatchRpc = Pick<RpcClient, 'call' | 'onNotification' | 'onClose'>;

interface WatchFrame {
  params: FsChangedParams;
  action: WatchEventAction;
}

interface PendingChange {
  paths: string[];
  done: Promise<void>;
}

interface WatchBinding {
  rpc: WatchRpc;
  client: Pick<RemoteFsClient, 'stat'>;
  ready: Promise<void>;
  subscriptionId: string | null;
  pendingFrames: WatchFrame[];
  pendingChanges: Set<PendingChange>;
  disposeNotification?: () => void;
  disposeClose?: () => void;
}

/** Reflects live daemon changes for one shadow vault adapter patch. */
export class FsChangeListener {
  private binding: WatchBinding | null = null;

  constructor(
    private readonly dataAdapter: Pick<SftpDataAdapter, 'invalidateRemotePath' | 'toRemote'>,
    private readonly pathMapper: PathMapper,
    private readonly localOps: LocalOpRegistry,
    private readonly builder: VaultModelBuilder,
  ) {}

  /** Acquire a recursive watch best-effort, sharing pending work for the same RPC. */
  bind(rpc: WatchRpc, client: Pick<RemoteFsClient, 'stat'>): Promise<void> {
    if (this.binding?.rpc === rpc) return this.binding.ready;
    this.unbind();
    const binding: WatchBinding = {
      rpc,
      client,
      subscriptionId: null,
      pendingFrames: [],
      pendingChanges: new Set(),
      ready: Promise.resolve().then(() => this.acquire(binding)),
    };
    this.binding = binding;
    return binding.ready;
  }

  /** Retire delivery immediately. A pending request cleans up when it settles. */
  unbind(): void {
    const binding = this.binding;
    if (!binding) return;
    this.binding = null;
    binding.pendingFrames.length = 0;
    binding.pendingChanges.clear();
    binding.disposeNotification?.();
    binding.disposeClose?.();
    if (binding.subscriptionId !== null) void this.release(binding, binding.subscriptionId);
  }

  private async acquire(binding: WatchBinding): Promise<void> {
    if (this.binding !== binding) return;
    let subscriptionId: string;
    try {
      binding.disposeClose = binding.rpc.onClose(() => {
        if (this.binding === binding) this.unbind();
      });
      // The daemon can push frames before it acknowledges the watch.
      binding.disposeNotification = binding.rpc.onNotification('fs.changed', (params) => {
        this.handleNotification(binding, params);
      });
      const result = await binding.rpc.call('fs.watch', { path: '', recursive: true });
      subscriptionId = result.subscriptionId;
    } catch (e) {
      if (this.binding === binding) this.unbind();
      logger.error(`fs.watch failed: ${errorMessage(e)}`);
      return;
    }

    if (this.binding !== binding) {
      void this.release(binding, subscriptionId);
      return;
    }

    binding.subscriptionId = subscriptionId;
    logger.info(`fs.watch subscribed: ${subscriptionId}`);
    const pendingFrames = binding.pendingFrames;
    binding.pendingFrames = [];
    for (const frame of pendingFrames) this.applyNotification(binding, frame);
  }

  private async release(binding: WatchBinding, subscriptionId: string): Promise<void> {
    try {
      await binding.rpc.call('fs.unwatch', { subscriptionId });
    } catch (e) {
      logger.warn(`fs.unwatch failed: ${errorMessage(e)}`);
    }
  }

  private handleNotification(binding: WatchBinding, params: FsChangedParams): void {
    if (this.binding !== binding) return;
    // T4a anchors reader latency at frame receipt, before path filtering or buffering.
    perfTracer.point('T4a', perfTracer.newCid(), {
      path: params.path,
      event: params.event,
      subscriptionId: params.subscriptionId,
    });
    if (binding.subscriptionId !== null && params.subscriptionId !== binding.subscriptionId) return;
    const action = interpretWatchEvent(params.path, this.pathMapper);
    // Check writer echoes at receipt so waiting for an acknowledgement cannot
    // outlast the registry entry that would have suppressed the frame.
    if (!action || this.localOps.isSelfOriginated(action.vaultPath)) return;
    const frame = { params, action };
    if (binding.subscriptionId === null) {
      binding.pendingFrames.push(frame);
      return;
    }
    this.applyNotification(binding, frame);
  }

  private applyNotification(binding: WatchBinding, { params, action }: WatchFrame): void {
    if (this.binding !== binding || params.subscriptionId !== binding.subscriptionId) return;

    try {
      this.dataAdapter.invalidateRemotePath(action.remotePath);
      let newVaultPath: string | undefined;
      if (params.event === 'renamed' && params.newPath) {
        const newAction = interpretWatchEvent(params.newPath, this.pathMapper);
        if (newAction) {
          this.dataAdapter.invalidateRemotePath(newAction.remotePath);
          newVaultPath = newAction.vaultPath;
        }
      }
      this.reflectInOrder(binding, action.vaultPath, newVaultPath, params.event);
    } catch (e) {
      logger.warn(`applyNotification(${params.event}) failed for ${action.vaultPath}: ${errorMessage(e)}`);
    }
  }

  private reflectInOrder(
    binding: WatchBinding,
    path: string,
    newPath: string | undefined,
    event: FsChangedParams['event'],
  ): void {
    const paths = newPath ? [path, newPath] : [path];
    const blockers: Promise<void>[] = [];
    // A delete or rename must wait for earlier metadata on the affected
    // paths and subtrees. Unrelated paths can reflect independently.
    for (const pending of binding.pendingChanges) {
      if (paths.some(path => pending.paths.some(other => pathsOverlap(path, other)))) {
        blockers.push(pending.done);
      }
    }
    const apply = () => this.applyChange(binding, path, newPath, event);
    if (!blockers.length && (event === 'deleted' || event === 'renamed')) {
      void apply();
      return;
    }
    const done = blockers.length ? Promise.all(blockers).then(apply) : apply();
    const pending = { paths, done };
    binding.pendingChanges.add(pending);
    void done.finally(() => binding.pendingChanges.delete(pending));
  }

  private async applyChange(
    binding: WatchBinding,
    path: string,
    newPath: string | undefined,
    event: FsChangedParams['event'],
  ): Promise<void> {
    if (this.binding !== binding) return;
    const span = perfTracer.begin('S.app');
    try {
      switch (event) {
        case 'created':
        case 'modified': {
          // Use the binding's client so recovery can reflect changes while the
          // ordinary adapter is still gated. Check identity again before publishing.
          const stat = await binding.client.stat(this.dataAdapter.toRemote(path)).catch(() => null);
          if (this.binding !== binding) return;
          if (!stat) {
            // A concurrent delete can make stat fail. Still notify live subscribers.
            if (event === 'modified') this.builder.modifyOne(path);
            else logger.warn(`applyChange(created): stat failed for ${path}`);
            return;
          }
          const { type, ...metadata } = toObsidianStat(stat);
          if (event === 'modified') this.builder.modifyOne(path, metadata);
          else this.builder.insertOne({ path, isDirectory: type === 'folder', ...metadata }, { ensureParents: true });
          return;
        }
        case 'deleted':
          this.builder.removeOne(path);
          return;
        case 'renamed':
          if (newPath) this.builder.renameOne(path, newPath);
          else logger.warn(`applyChange(renamed): missing newPath for ${path}`);
          return;
      }
    } catch (e) {
      logger.warn(`applyChange(${event}) failed for ${path}: ${errorMessage(e)}`);
    } finally {
      perfTracer.end(span, { event, path, newPath });
    }
  }
}

function pathsOverlap(path: string, other: string): boolean {
  return !path || !other || path === other || path.startsWith(`${other}/`) || other.startsWith(`${path}/`);
}
