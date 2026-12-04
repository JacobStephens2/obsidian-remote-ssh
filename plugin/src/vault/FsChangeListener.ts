import type { SftpDataAdapter } from '../adapter/SftpDataAdapter';
import type { LocalOpRegistry } from '../adapter/LocalOpRegistry';
import type { RemoteFsClient } from '../adapter/RemoteFsClient';
import type { PathMapper } from '../path/PathMapper';
import type { RpcClient } from '../transport/RpcClient';
import type { FsChangedParams } from '../proto/types';
import { interpretWatchEvent } from '../path/WatchEventFilter';
import type { VaultModelBuilder } from './VaultModelBuilder';
import { logger } from '../util/logger';
import { perfTracer } from '../util/PerfTracer';
import { errorMessage } from '../util/errorMessage';

type WatchRpc = Pick<RpcClient, 'call' | 'onNotification' | 'onClose'>;

interface WatchBinding {
  rpc: WatchRpc;
  client: Pick<RemoteFsClient, 'stat'>;
  ready: Promise<void>;
  subscriptionId: string | null;
  pendingFrames: FsChangedParams[];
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
    for (const params of pendingFrames) this.applyNotification(binding, params);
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
    if (binding.subscriptionId === null) {
      binding.pendingFrames.push(params);
      return;
    }
    this.applyNotification(binding, params);
  }

  private applyNotification(binding: WatchBinding, params: FsChangedParams): void {
    if (this.binding !== binding || params.subscriptionId !== binding.subscriptionId) return;
    const action = interpretWatchEvent(params.path, this.pathMapper);
    if (!action || this.localOps.isSelfOriginated(action.vaultPath)) return;

    this.dataAdapter.invalidateRemotePath(action.remotePath);
    let newVaultPath: string | undefined;
    if (params.event === 'renamed' && params.newPath) {
      const newAction = interpretWatchEvent(params.newPath, this.pathMapper);
      if (newAction) {
        this.dataAdapter.invalidateRemotePath(newAction.remotePath);
        newVaultPath = newAction.vaultPath;
      }
    }
    void this.applyChange(binding, action.vaultPath, newVaultPath, params.event);
  }

  private async applyChange(
    binding: WatchBinding,
    path: string,
    newPath: string | undefined,
    event: FsChangedParams['event'],
  ): Promise<void> {
    const span = perfTracer.begin('S.app');
    try {
      switch (event) {
        case 'created':
        case 'modified': {
          // Use the binding's client so recovery can reflect changes while the
          // ordinary adapter is still gated. Check identity again before publishing.
          const stat = await binding.client.stat(this.dataAdapter.toRemote(path)).catch(() => null);
          if (this.binding !== binding) return;
          const metadata = stat ? { ctime: stat.mtime, mtime: stat.mtime, size: stat.size } : undefined;
          if (event === 'modified') {
            // A concurrent delete can make stat fail. Still notify live subscribers.
            this.builder.modifyOne(path, metadata);
          } else if (stat && metadata) {
            this.builder.insertOne({ path, isDirectory: stat.isDirectory, ...metadata }, { ensureParents: true });
          } else {
            logger.warn(`applyChange(created): stat failed for ${path}`);
          }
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
