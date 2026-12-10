import { SftpClient } from './ssh/SftpClient';
import type { SshProfile } from './types';
import type { RemoteFsClient } from './adapter/RemoteFsClient';
import { RpcRemoteFsClient } from './adapter/RpcRemoteFsClient';
import { SftpRemoteFsClient } from './adapter/SftpRemoteFsClient';
import { ReconnectManager } from './transport/ReconnectManager';
import type { ReconnectState } from './transport/ReconnectManager';
import { DEFAULT_BACKOFF } from './transport/Backoff';
import { ServerDeployer, resolveRemotePath } from './transport/ServerDeployer';
import { tryReuseExistingDaemon } from './transport/DaemonProbe';
import { establishRpcConnection } from './transport/RpcConnection';
import { normalizeRemotePath, sameRemotePath } from './util/pathUtils';
import { logger } from './util/logger';
import { errorMessage } from './util/errorMessage';
import { sanitizeClientId, defaultClientId, defaultUserName } from './path/PathMapper';

export type RpcConnectionHandle = Awaited<ReturnType<typeof establishRpcConnection>>;

export interface ConnectionDeps {
  locateDaemonBinary: () => string | null;
  /**
   * Download + cache the daemon binary for the remote's arch when it isn't
   * staged locally (community-store installs don't ship it). Returns the
   * local path, or null when the remote arch is unsupported or the user
   * declined the download — the caller then downgrades to SFTP.
   */
  ensureDaemonBinary: (client: SftpClient) => Promise<string | null>;
}

/**
 * Raised by {@link ConnectionManager.startRpcSession} when no daemon binary
 * could be obtained: an unsupported remote arch, a declined download, or a
 * benign download failure (network / 404). The connect AND reconnect flows
 * catch it and fall back to SFTP transport. (A sha256/integrity failure is
 * NOT this error — that surfaces loudly as a generic connect error.)
 */
export class DaemonUnavailableError extends Error {}

/** The filesystem client, path base and notification channel of one transport. */
export interface AdapterTransport {
  client: RemoteFsClient;
  remoteBasePath: string;
  rpcConnection: RpcConnectionHandle | null;
}

/**
 * Owns the SSH / RPC transport lifecycle: connect, deploy daemon,
 * handshake, disconnect, and the reconnect loop.
 *
 * Adapter patching, vault population, and Obsidian UI remain in the
 * plugin class — ConnectionManager talks back to them via callbacks.
 */
export class ConnectionManager {
  activeProfile: SshProfile | null = null;
  activeRemoteBasePath: string | null = null;
  rpcConnection: RpcConnectionHandle | null = null;
  daemonDeployer: ServerDeployer | null = null;
  reconnectManager: ReconnectManager | null = null;

  constructor(
    readonly client: SftpClient,
    private readonly deps: ConnectionDeps,
  ) {}

  // ─── connect / disconnect ─────────────────────────────────────────

  /** Connect SSH and run a smoke-test `list`. Throws on failure. */
  async connectSsh(profile: SshProfile): Promise<void> {
    const effectivePath = normalizeRemotePath(profile.remotePath);
    if (effectivePath !== profile.remotePath) {
      logger.info(`remotePath normalized: "${profile.remotePath}" → "${effectivePath}"`);
    }
    await this.client.connect(profile);
    const entries = await this.client.list(effectivePath);
    logger.info(`Smoke test: list ${effectivePath} returned ${entries.length} entries`);
    this.activeRemoteBasePath = effectivePath;
    this.activeProfile = profile;
  }

  /**
   * Deploy the daemon binary, open a unix-socket Duplex, and run
   * the `auth` + `server.info` handshake. On success `rpcConnection`
   * and `daemonDeployer` are populated.
   */
  async startRpcSession(
    profile: SshProfile,
    effectivePath: string,
    isCurrent: () => boolean = () => true,
  ): Promise<void> {
    if (!isCurrent()) return;
    // Prefer a locally-staged binary (dev builds); otherwise download +
    // cache the right per-arch binary from the GitHub release (the path
    // community-store installs take, since the package can't ship it).
    const localBinaryPath =
      this.deps.locateDaemonBinary() ?? (await this.deps.ensureDaemonBinary(this.client));
    if (!isCurrent()) return;
    if (!localBinaryPath) {
      throw new DaemonUnavailableError(
        'daemon binary unavailable: the remote arch is unsupported or the download was declined.',
      );
    }

    const remoteBinaryPath = '.obsidian-remote/server';
    const remoteSocketPath = profile.rpcSocketPath?.trim() || '.obsidian-remote/server.sock';
    const remoteTokenPath  = profile.rpcTokenPath?.trim()  || '.obsidian-remote/token';

    const home = await this.client.getRemoteHome();
    if (!isCurrent()) return;
    const absSocketPath = resolveRemotePath(remoteSocketPath, home);
    const absTokenPath  = resolveRemotePath(remoteTokenPath,  home);

    // Absolute vault root, computed ONCE and used both for the
    // reuse-validation compare and as the daemon's `--vault-root`
    // (removes the daemon's implicit cwd dependency and keeps both
    // sides of the compare in the same path space — see the
    // `sameRemotePath` JSDoc for the normalisation rationale).
    const absVaultRoot = resolveRemotePath(effectivePath, home);

    const reused = await tryReuseExistingDaemon(this.client, absSocketPath, absTokenPath);
    if (!isCurrent()) {
      reused?.close();
      return;
    }
    if (reused) {
      // A daemon is already running, but its vault-root was fixed at
      // its deploy time. If the profile's remotePath changed (or the
      // old root was deleted), reusing it would silently serve the
      // wrong/missing tree → empty vault, every op `no such file`.
      // Validate the root and redeploy automatically on mismatch so
      // the user never has to SSH in and pkill the daemon by hand.
      // `vaultRoot` is typed string but an older / third-party daemon
      // can omit it on the wire → guard with `?? ''` (empty never
      // matches a real root, so it redeploys, which is correct).
      const haveRoot = reused.info.vaultRoot ?? '';
      if (sameRemotePath(haveRoot, absVaultRoot)) {
        this.rpcConnection = reused;
        logger.info(
          `startRpcSession: reusing existing daemon for ${absVaultRoot} ` +
          `(vaultRoot=${haveRoot}, skipped kill+redeploy)`,
        );
        return;
      }
      logger.warn(
        `startRpcSession: existing daemon serves vaultRoot="${haveRoot}" but this ` +
        `profile needs "${absVaultRoot}" — killing + redeploying so the profile's ` +
        `remotePath takes effect (no manual pkill needed)`,
      );
      try {
        reused.close();
      } catch (e) {
        // best effort — deploy() pkills + rm's socket/token anyway;
        // logged (like every other close in this file) so a wedged
        // transport leaves a trace instead of vanishing.
        logger.warn(`startRpcSession: reused.close() on mismatch: ${errorMessage(e)}`);
      }
      // fall through to deploy(): killExisting:true pkills the stale
      // daemon and redeploys at the correct vault-root.
    }

    logger.info(`startRpcSession: deploying daemon to serve ${absVaultRoot}`);
    const deployer = new ServerDeployer(this.client);
    let deploy;
    try {
      deploy = await deployer.deploy({
        localBinaryPath,
        remoteBinaryPath,
        remoteVaultRoot: absVaultRoot,
        remoteSocketPath,
        remoteTokenPath,
      }, isCurrent);
    } catch (e) {
      if (isCurrent()) throw e;
      return;
    }
    if (!isCurrent()) return;
    this.daemonDeployer = deployer;
    logger.info(`startRpcSession: daemon up; token len=${deploy.token.length}`);

    const stream = await this.client.openUnixStream(deploy.remoteSocketPath);
    const rpcConnection = await establishRpcConnection({ stream, token: deploy.token });
    if (!isCurrent()) {
      rpcConnection.close();
      return;
    }
    this.rpcConnection = rpcConnection;
    logger.info(
      `startRpcSession: handshake complete; daemon ${this.rpcConnection.info.version} ` +
      `(protocol v${this.rpcConnection.info.protocolVersion})`,
    );
  }

  /** Close RPC tunnel, stop daemon, disconnect SSH. */
  async disconnectTransport(): Promise<void> {
    if (this.rpcConnection) {
      try { this.rpcConnection.close(); }
      catch (e) { logger.warn(`rpcConnection.close: ${errorMessage(e)}`); }
      this.rpcConnection = null;
    }
    if (this.daemonDeployer && this.client.isAlive()) {
      try { await this.daemonDeployer.stop(); }
      catch (e) { logger.warn(`daemon stop: ${errorMessage(e)}`); }
    }
    this.daemonDeployer = null;

    if (this.client.isAlive()) {
      try { await this.client.disconnect(); }
      catch (e) { logger.warn(`disconnect: ${errorMessage(e)}`); }
    }
    this.activeProfile = null;
    this.activeRemoteBasePath = null;
  }

  // ─── reconnect ────────────────────────────────────────────────────

  /**
   * Drive the reconnect loop after an unexpected SSH drop.
   * Idempotent: a second call while a loop is active is a no-op.
   */
  async startReconnect(opts: {
    maxRetries: number;
    onState: (s: ReconnectState) => void;
    handoff: (transport: AdapterTransport) => Promise<void>;
  }): Promise<void> {
    if (this.reconnectManager?.isActive()) return;
    if (!this.activeProfile) {
      logger.warn('startReconnect: no active profile to reconnect with');
      return;
    }
    if (opts.maxRetries <= 0) {
      logger.info('startReconnect: auto-reconnect disabled (reconnectMaxRetries <= 0)');
      return;
    }
    const manager: ReconnectManager = new ReconnectManager({
      attempt: () => this.reconnectAttempt(opts.handoff, () => this.reconnectManager === manager),
      onState: opts.onState,
      backoff: { ...DEFAULT_BACKOFF, maxRetries: opts.maxRetries },
    });
    this.reconnectManager = manager;
    await manager.run();
  }

  /**
   * One reconnect pass: re-establish SSH, redeploy RPC if needed,
   * rebind the adapter client, and re-subscribe the fs listener.
   */
  private async reconnectAttempt(
    handoff: (transport: AdapterTransport) => Promise<void>,
    isCurrent: () => boolean,
  ): Promise<void> {
    const profile = this.activeProfile;
    if (!profile) throw new Error('no active profile');

    if (!this.client.isAlive()) {
      await this.client.connect(profile);
    }
    if (!isCurrent()) return;

    const transport = profile.transport ?? 'sftp';
    if (this.rpcConnection) {
      try { this.rpcConnection.close(); } catch { /* already dead */ }
      this.rpcConnection = null;
    }
    if (transport === 'rpc') {
      const effectivePath = this.activeRemoteBasePath ?? normalizeRemotePath(profile.remotePath);
      try {
        await this.startRpcSession(profile, effectivePath, isCurrent);
      } catch (e) {
        // Same downgrade the initial connect does (main.ts connectProfile):
        // a permanent daemon-unavailable condition (unsupported arch /
        // declined / download failed) must NOT be retried by
        // ReconnectManager. Continue with rpcConnection still null so
        // the handoff uses an SFTP client. Any other error propagates
        // to the reconnect retry loop as before.
        if (e instanceof DaemonUnavailableError) {
          logger.warn(`reconnectAttempt: daemon unavailable, continuing on SFTP: ${e.message}`);
        } else {
          throw e;
        }
      }
    }

    if (isCurrent()) await handoff(this.getAdapterTransport());
  }

  cancelReconnect(): void {
    if (!this.reconnectManager?.isActive()) return;
    this.reconnectManager.cancel();
    this.reconnectManager = null;
  }

  // ─── helpers ──────────────────────────────────────────────────────

  getAdapterTransport(): AdapterTransport {
    const { rpcConnection, activeRemoteBasePath, activeProfile } = this;
    return {
      client: rpcConnection ? new RpcRemoteFsClient(rpcConnection.rpc) : new SftpRemoteFsClient(this.client),
      remoteBasePath: rpcConnection ? '' : activeRemoteBasePath ?? normalizeRemotePath(activeProfile?.remotePath ?? ''),
      rpcConnection,
    };
  }

  isAlive(): boolean {
    return this.client.isAlive();
  }

  static resolveClientId(settings: { clientId?: string }): string {
    const override = (settings.clientId ?? '').trim();
    if (override) return sanitizeClientId(override);
    return defaultClientId();
  }

  static formatUserLabel(settings: { clientId?: string; userName?: string }): string {
    const userName = settings.userName?.trim() || defaultUserName();
    const clientId = ConnectionManager.resolveClientId(settings);
    return `${userName}@${clientId}`;
  }
}
