import { expect, it, vi } from 'vitest';
import { ConnectionManager } from '../src/ConnectionManager';
import type { SshProfile } from '../src/types';
import { deferred } from './helpers/deferred';

vi.mock('../src/transport/DaemonProbe', () => ({
  tryReuseExistingDaemon: vi.fn().mockResolvedValue(null),
}));

it('stops a superseded deploy before it reaches the replacement daemon', async () => {
  const mkdirReached = deferred<void>();
  const completeMkdir = deferred<void>();
  const exec = vi.fn(async (command: string) => {
    if (!command.startsWith('mkdir -p ')) throw new Error('unexpected remote command');
    mkdirReached.resolve();
    await completeMkdir.promise;
    return { stdout: '', stderr: '', exitCode: 0 };
  });
  const ssh = { getRemoteHome: async () => '/home/tester', exec };
  const manager = new ConnectionManager(
    ssh as unknown as ConstructorParameters<typeof ConnectionManager>[0],
    { locateDaemonBinary: () => '/local/daemon', ensureDaemonBinary: async () => null },
  );
  let current = true;
  const pending = manager.startRpcSession({ remotePath: 'work' } as SshProfile, 'work', () => current);
  await mkdirReached.promise;
  current = false;
  completeMkdir.resolve();
  await pending.catch(() => undefined);
  expect(exec).toHaveBeenCalledTimes(1);
});
