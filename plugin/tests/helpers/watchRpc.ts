import { vi } from 'vitest';
import type { FsChangedParams } from '../../src/proto/types';
import type { RpcConnection } from '../../src/transport/RpcConnection';
import type { RemoteStat } from '../../src/types';

export const fileStat: RemoteStat = {
  isFile: true, isDirectory: false, isSymbolicLink: false, mtime: 1000, size: 4, mode: 0o644,
};

export function makeWatchRpc(subscriptionId = 'sub-1') {
  const notifications = new Set<(params: FsChangedParams) => void>();
  const closeHandlers = new Set<() => void>();
  const onNotification = vi.fn((_method: string, handler: (params: FsChangedParams) => void) => {
    notifications.add(handler);
    return () => { notifications.delete(handler); };
  });
  const onClose = vi.fn((handler: () => void) => {
    closeHandlers.add(handler);
    return () => { closeHandlers.delete(handler); };
  });
  const call = vi.fn(async (method: string, _params: unknown): Promise<unknown> => (
    method === 'fs.watch' ? { subscriptionId } : {}
  ));
  const close = () => { for (const handler of closeHandlers) handler(); };
  const connection = {
    rpc: { call, onNotification, onClose },
    info: { capabilities: [] },
    close,
  } as unknown as RpcConnection;
  return {
    connection, call, onNotification, notifications, closeHandlers,
    notify: (params: FsChangedParams) => { for (const handler of notifications) handler(params); },
  };
}
