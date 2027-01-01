import type { DataWriteOptions, ListedFiles, Stat } from 'obsidian';

/**
 * Source extensions whose `getResourcePath` hits the daemon's
 * `fs.thumbnail` path instead of pulling the full original. Matches
 * the daemon's supported decoder set (jpg / png / gif via image.Decode);
 * webp / heic land later (cgo / external libs).
 */
const THUMBNAIL_EXTENSIONS = new Set(['jpg', 'jpeg', 'png', 'gif']);

/**
 * Default longer-side cap for `getResourcePath` thumbnails. 1024 px
 * is sharp on Retina displays without sending camera-original sizes;
 * a 8 MB JPEG resizes to ~150 KB. Click-to-zoom flows that want the
 * original go through `readBinary`, which never adds the thumb hint.
 */
const DEFAULT_THUMB_MAX_DIM = 1024;

function isThumbnailEligible(vaultPath: string): boolean {
  const dot = vaultPath.lastIndexOf('.');
  if (dot < 0) return false;
  return THUMBNAIL_EXTENSIONS.has(vaultPath.slice(dot + 1).toLowerCase());
}
import { capturePhysicalFs, type PhysicalFs } from './PhysicalFs';
import * as nodePath from 'path';
import { pathToFileURL } from 'url';
import type { MaterializedCache } from './MaterializedCache';
import { readRemoteFileIfPresent, type RemoteFsClient } from './RemoteFsClient';
import type { WriterReflector } from './WriterReflector';
import type { LocalOpRegistry } from './LocalOpRegistry';
import type { ReadCache } from '../cache/ReadCache';
import type { DirCache } from '../cache/DirCache';
import type { PathMapper } from '../path/PathMapper';
import type { ResourceBridge } from './ResourceBridge';
import type { RemoteEntry, RemoteStat } from '../types';
import type { AncestorTracker } from '../conflict/AncestorTracker';
import type { ConflictResolver, ConnectedWriteRequest, WriteResult } from '../conflict/ConflictResolver';
import type { OfflineQueue, QueuedOp } from '../offline/OfflineQueue';
import type { ReplayOutcome } from '../offline/QueueReplayer';
import type { TransferTracker } from '../util/TransferTracker';
import { logger } from '../util/logger';
import { perfTracer } from '../util/PerfTracer';
import { isPreconditionFailed } from '../proto/rpcError';
import { errorMessage } from "../util/errorMessage";

export type { ThreeWayPanes, TextConflictDecision } from '../conflict/ConflictResolver';

function committedBytes(result: WriteResult): Buffer {
  if (result.status === 'declined') throw result.error;
  return result.data;
}

type QueuedMutation = Exclude<QueuedOp, { contentBase64: string }>;

export function toObsidianStat(stat: RemoteStat): Stat {
  return {
    type: stat.isDirectory ? 'folder' : 'file',
    // Remote filesystems expose mtime, which also serves as the fallback ctime.
    ctime: stat.mtime,
    mtime: stat.mtime,
    size: stat.size,
  };
}

/**
 * Implementation of Obsidian's `DataAdapter` over a `RemoteFsClient`.
 *
 * The client can be either the direct-SFTP path (`SftpRemoteFsClient`
 * wrapping the existing `SftpClient`) or the α path
 * (`RpcRemoteFsClient` talking to `obsidian-remote-server`). The
 * adapter itself stays transport-agnostic.
 *
 * The class is constructed in Phase 4-E, patched onto
 * `app.vault.adapter` in Phase 4-F, and grew its write surface
 * (write/writeBinary/append/process/mkdir/remove/rmdir/rename/copy/
 * trashSystem/trashLocal) in Phase 4-G. Phase 5-D.2 flips the client
 * dependency from the concrete `SftpClient` to the narrow
 * `RemoteFsClient` interface.
 *
 * `getResourcePath` returns a `http://127.0.0.1:<port>/r/<token>?p=…`
 * URL served by an optional `ResourceBridge` (Phase 5-F). When no
 * bridge is wired the method falls back to a `data:` URL with no
 * payload, which Obsidian will fail to render — that's acceptable
 * because resource serving is a feature of the patched adapter, not
 * a hard requirement of the interface.
 *
 * Path translation is currently a straight join of `remoteBasePath`
 * and the vault-relative `normalizedPath`. The per-client user-cache
 * rewrite (Phase 4-J0 / `PathMapper`) will be inserted at this
 * boundary later.
 */
export class SftpDataAdapter {
  private transportRevision = 0;

  constructor(
    private client: RemoteFsClient,
    /** Normalized remote base path (no trailing slash, no leading "~/"). */
    private remoteBasePath: string,
    private readCache: ReadCache,
    private dirCache: DirCache,
    private vaultName: string,
    /**
     * Optional per-client path remapping. When supplied, paths matching
     * the mapper's "private" patterns (e.g. `.obsidian/workspace.json`)
     * are redirected into a per-client subtree on the remote so two
     * machines on the same vault don't clobber each other's UI state.
     * Phase 4-J0.
     */
    private pathMapper: PathMapper | null = null,
    /**
     * Optional localhost HTTP bridge that serves binary content to the
     * Obsidian webview. When supplied, `getResourcePath` returns a
     * bridge URL so `<img>`, `<iframe>`, `<audio>` etc. can render
     * remote-vault assets.
     */
    private resourceBridge: ResourceBridge | null = null,
    /**
     * Optional conflict resolver. When a write fails with
     * `PreconditionFailed` and a resolver is wired, it runs the
     * 3-way merge or two-choice modal flow. When omitted (e.g.
     * unit tests), conflicts surface as the underlying `RpcError`.
     */
    private conflictResolver: ConflictResolver | null = null,
    /**
     * Optional per-session snapshot store. Text reads and committed
     * writes refresh the ancestor used by the 3-way merge UI.
     */
    private ancestorTracker: AncestorTracker | null = null,
    /**
     * Optional persistent queue. When supplied, write-side calls that
     * land while `setReconnecting(true)` succeed synthetically (the
     * editor sees the new content via the local read cache) and the
     * op is appended to the queue. The replayer (E2-β.3) drains the
     * queue when the session recovers. When omitted, writes during
     * reconnect throw — the legacy behaviour.
     */
    private offlineQueue: OfflineQueue | null = null,
    /**
     * Absolute filesystem path of the shadow vault's local root. When
     * patched onto `app.vault.adapter`, the `basePath` getter and
     * `getBasePath()` method return this value, so plugins that read
     * `adapter.basePath` (Templater's `tp.file.path`, Kanban's clipboard
     * paste, Importer, Copilot — see `docs/en/user-guide/plugin-compatibility.md`)
     * receive the shadow-vault root (so they don't crash on
     * `undefined`). But the vault tree is virtual — served from the
     * remote, not mirrored to disk — so raw Node `fs` here only touches
     * the local shadow copy. AdapterManager owns the optional Node fs
     * read patch and local write-back watcher for eligible shadow windows.
     *
     * Defaults to `''` for tests that never exercise these members. The
     * production wiring in `AdapterManager` passes the real shadow
     * vault root via `(adapter as FileSystemAdapter).getBasePath()`
     * captured before the patch is applied.
     *
     * Survey: PR #165 / docs/en/user-guide/plugin-compatibility.md "basePath compat
     * survey". Implementation: #170.
     */
    private shadowBasePath: string = '',
    /**
     * Optional in-flight transfer tracker. When supplied, large
     * (>1 MB) write/read payloads are registered with the tracker
     * so the StatusBar can display a "transfer in progress" indicator
     * (#127). When omitted (e.g. unit tests), no UI signaling occurs.
     */
    private transferTracker: TransferTracker | null = null,
    private readonly physical: PhysicalFs = capturePhysicalFs(),
  ) {}

  /**
   * Mirror of `FileSystemAdapter.basePath`: the shadow-vault local
   * root. The vault tree is virtual (not mirrored to disk), so raw
   * `fs` against this path only touches the local shadow copy — writes
   * don't reach the remote (#429); only the vault API round-trips.
   * #170 returns a defined path so plugins don't crash.
   */
  get basePath(): string {
    return this.shadowBasePath;
  }

  /**
   * Mirror of `FileSystemAdapter.getBasePath()`. Equivalent to the
   * `basePath` getter; both are surveyed-as-used by community plugins
   * (#133, see `docs/en/user-guide/plugin-compatibility.md`).
   */
  getBasePath(): string {
    return this.shadowBasePath;
  }

  /**
   * Bounded on-demand disk cache. Null (the default) leaves every
   * materialisation call a no-op, which is what unit tests and any
   * non-shadow caller want.
   */
  private materializedCache: MaterializedCache | null = null;

  setMaterializedCache(cache: MaterializedCache | null): void {
    this.materializedCache = cache;
  }

  /**
   * True for anything under the vault's config dir.
   *
   * The disk cache must never take ownership of that tree, and the
   * reason is a bug this guard exists to prevent: `pullPluginBinaries`
   * fetches `<configDir>/plugins/<id>/main.js` through this adapter, but
   * the ledger deletes what it owns on eviction and on disconnect. If
   * the cache took ownership, the next launch could lose the plugin.
   *
   * `<configDir>/**` already has an owner: `writeThroughConfig` on the
   * way out, the bootstrap's pull/push on the way in. Both keep real
   * files there on purpose.
   */
  private isConfigTree(normalizedPath: string): boolean {
    const dir = this.pathMapper?.configDir;
    if (!dir) return false;
    const rel = normalizedPath.startsWith('/') ? normalizedPath.slice(1) : normalizedPath;
    return rel === dir || rel.startsWith(`${dir}/`);
  }

  /** Fetch for a direct Node fs read that needs a physical file. */
  async materializeAsync(normalizedPath: string): Promise<boolean> {
    const cache = this.materializedCache;
    if (!cache || cache.disabled() || this.isConfigTree(normalizedPath)) return false;
    if (cache.has(normalizedPath)) return true;
    const bytes = await this.readBuffer(normalizedPath);
    // Restore detaches this cache. An in-flight read can finish after it.
    return this.materializedCache === cache && (cache.has(normalizedPath) || cache.put(normalizedPath, bytes));
  }

  /**
   * Absolute path of a vault file on this device — and, unlike the
   * stock `FileSystemAdapter`, a path that has a real file behind it.
   *
   * The stock implementation just joins onto the base, which over a
   * virtual note tree means handing a plugin a path to nothing (#429).
   * Asking for a full path IS the request that materialises the file:
   * we take already-cached bytes synchronously and write them
   * into the bounded cache, so `fs.readFileSync(adapter.getFullPath(p))`
   * works for the file that was asked about. Files over the cache
   * limits are not fetched, and callers still get the joined path —
   * exactly what they got before, no worse.
   */
  getFullPath(normalizedPath: string): string {
    this.materializeSync(normalizedPath);
    return nodePath.join(this.shadowBasePath, normalizedPath);
  }

  /**
   * `file://` URL for a vault file. Same contract as
   * {@link getFullPath}: the file is materialised first, because what
   * follows this URL is usually `<img>`, `shell.openPath` or an
   * external editor — none of which can be intercepted.
   */
  getFilePath(normalizedPath: string): string {
    return pathToFileURL(this.getFullPath(normalizedPath)).href;
  }

  /**
   * Put one file on the shadow disk, synchronously, and report whether
   * it is there afterwards. This is the single "a request came in"
   * entry point: `getFullPath` / `getFilePath` call it, and so does the
   * patched `fs.readFileSync`. Never throws — a caller that wanted a
   * path still gets one, and a caller that wanted bytes falls back to
   * the real filesystem's own ENOENT.
   */
  materializeSync(normalizedPath: string): boolean {
    const cache = this.materializedCache;
    if (!cache || cache.disabled()) return false;
    if (this.isConfigTree(normalizedPath)) {
      // Never ours (see isConfigTree); answer from the real disk only.
      return Boolean(this.shadowBasePath)
        && this.physical.existsSync(nodePath.join(this.shadowBasePath, normalizedPath));
    }
    if (cache.has(normalizedPath)) return true;
    // Already real on disk — materialised earlier, or written by
    // somebody. One stat, no network.
    if (this.shadowBasePath
      && this.physical.existsSync(nodePath.join(this.shadowBasePath, normalizedPath))) {
      return true;
    }

    // The ONLY synchronous source of bytes is the in-memory read cache
    // (the note was opened, or written, this session). There is no
    // synchronous way to reach the remote from here, and the obvious
    // one is a trap: `ResourceBridge` runs its HTTP server on THIS
    // event loop, so a blocking request to it can never be answered —
    // the thread that would accept the connection is the thread doing
    // the waiting. An earlier revision of this method shipped exactly
    // that, and it hung connect until the request timed out.
    //
    // So the synchronous surface serves what is already here, and
    // on-demand fetching lives on the async path (`fs.promises.*`,
    // which can await `materializeAsync`).
    const cached = this.readCache.peek(this.toRemote(normalizedPath));
    if (cached) {
      return cache.put(normalizedPath, cached.data);
    }
    return false;
  }

  /**
   * Swap the underlying transport while the adapter stays patched
   * onto `app.vault.adapter`. Used by the reconnect path: an SSH drop
   * tears down the old `RemoteFsClient`, but the adapter object
   * itself is still wired into Obsidian, so we just rebind it to a
   * fresh client (RPC tunnel or SFTP) without going through a
   * restore/re-patch cycle that would force editors to re-render.
   *
   * File content is revalidated by mtime. Listings are discarded because
   * a resumed population needs the new transport's tree immediately.
   */
  swapClient(newClient: RemoteFsClient, remoteBasePath = this.remoteBasePath): void {
    this.client = newClient;
    this.remoteBasePath = remoteBasePath;
    this.transportRevision++;
    this.dirCache.clear();
    this.conflictResolver?.swapClient(newClient);
  }

  /** True between the start of a reconnect loop and its terminal state. */
  private reconnecting = false;

  /**
   * Toggle the "reconnecting" gate. While set:
   *  - read / readBinary serve cached values only and throw on miss
   *  - list / stat / exists throw immediately (no cache fallback)
   *  - any write-side method throws with a clear "reconnecting" notice
   *
   * The reconnect manager flips this on at loop start and off at
   * recovered / failed / cancelled. Existing in-flight calls hit
   * the dead transport and reject naturally — only *new* calls are
   * affected by the gate.
   */
  setReconnecting(on: boolean): void {
    if (on && !this.reconnecting) this.transportRevision++;
    this.reconnecting = on;
  }

  isReconnecting(): boolean {
    return this.reconnecting;
  }

  /**
   * Writer-side vault-model reflector (#341). When wired, every
   * mutation that actually lands on the remote is mirrored into the
   * writer's own `vault.fileMap` + `vault.trigger(...)` bus so File
   * Explorer, MetadataCache and open editor tabs follow a title-bar
   * rename (etc.) instead of staying bound to the stale `TFile`.
   *
   * AdapterManager wires the reflector for the patched lifetime across
   * transport changes. SFTP needs it to see its own writes, and RPC
   * uses it together with the echo filter to avoid duplicate events.
   */
  private writerReflector: WriterReflector | null = null;

  setWriterReflector(reflector: WriterReflector | null): void {
    this.writerReflector = reflector;
  }

  /**
   * Echo-dedup registry (#341, RPC). When set, every applied local
   * mutation records its path(s) here so the RPC `FsChangeListener`
   * drops the daemon's `fs.watch` echo of our own op instead of
   * firing a second `vault.trigger`. The same registry survives a
   * reconnect that switches transports.
   */
  private localOpRegistry: LocalOpRegistry | null = null;

  setLocalOpRegistry(registry: LocalOpRegistry | null): void {
    this.localOpRegistry = registry;
  }

  /**
   * Run a writer-side reflect, swallowing + logging any throw. By the
   * time this runs the remote op has already succeeded; a reflector
   * fault (or a vault listener that throws — Obsidian wraps each
   * `Events.trigger` handler in its own try/catch, but a fault inside
   * `VaultModelBuilder` itself would still land here) must not surface
   * to the editor as a write failure and provoke a spurious retry /
   * duplicate remote write. Centralising the guard also keeps the
   * call sites to one line.
   *
   * The log includes the error's class name so a systematic bug
   * (`TypeError` from a model-builder defect) is distinguishable in
   * the log stream from a transient listener fault — the two need
   * very different triage.
   */
  private reflect(run: (r: WriterReflector) => void): void {
    const r = this.writerReflector;
    if (!r) return;
    try {
      run(r);
    } catch (e) {
      const kind = e instanceof Error ? e.name : typeof e;
      logger.warn(
        `SftpDataAdapter: writer reflect failed [${kind}]: ${errorMessage(e)}`,
      );
    }
  }

  /**
   * Post-success bookkeeping for a local mutation that actually hit
   * the remote: (1) record the affected path(s) so the RPC echo of
   * our own op is de-duped, then (2) reflect it into the writer's
   * vault model. Record synchronously before firing vault events so
   * echoes that arrive during or after reflection are filtered.
   * Reflection is best effort after the remote write has landed.
   *
   * `echoPaths` is what the daemon's `fs.changed` frame will name
   * (rename echoes both old + new, possibly as separate events).
   */
  private applied(echoPaths: string[], run: (r: WriterReflector) => void): void {
    this.localOpRegistry?.record(echoPaths);
    this.reflect(run);
  }

  // ─── DataAdapter (read-side) ─────────────────────────────────────────────

  getName(): string {
    return this.vaultName;
  }

  async exists(normalizedPath: string, _sensitive?: boolean): Promise<boolean> {
    if (this.reconnecting) throw reconnectingError();
    return this.client.exists(this.toRemote(normalizedPath));
  }

  async stat(normalizedPath: string): Promise<Stat | null> {
    if (this.reconnecting) throw reconnectingError();
    try {
      return toObsidianStat(await this.client.stat(this.toRemote(normalizedPath)));
    } catch {
      return null;
    }
  }

  async list(normalizedPath: string, signal?: AbortSignal): Promise<ListedFiles> {
    signal?.throwIfAborted();
    if (this.reconnecting) throw reconnectingError();
    const plan = this.planList(normalizedPath);
    const primaryRemote = this.joinRemote(plan.primary);
    const userRemote = plan.mergeFromUser && plan.userSubtree ? this.joinRemote(plan.userSubtree) : null;
    const { client, transportRevision } = this;
    const readListing = async (remotePath: string) => {
      signal?.throwIfAborted();
      const entries = await client.list(remotePath);
      signal?.throwIfAborted();
      // Ordinary reads may finish after a rebind with no signal. Their caller
      // can still use the result, but the new generation needs a fresh cache.
      if (transportRevision === this.transportRevision) this.dirCache.put(remotePath, entries);
      return entries;
    };

    let primaryEntries = this.dirCache.get(primaryRemote) ?? await readListing(primaryRemote);
    signal?.throwIfAborted();
    if (plan.hideUserDirName) {
      primaryEntries = primaryEntries.filter(e => e.name !== plan.hideUserDirName);
    }

    let userEntries: RemoteEntry[] = [];
    if (userRemote !== null) {
      let cached = this.dirCache.get(userRemote);
      if (!cached) {
        try {
          cached = await readListing(userRemote);
        } catch {
          signal?.throwIfAborted();
          // The per-client subtree doesn't exist yet — that's fine on
          // first connect, no entries to merge.
          cached = [];
        }
      }
      userEntries = cached;
    }
    signal?.throwIfAborted();

    const files: string[] = [];
    const folders: string[] = [];
    const prefix = normalizedPath ? normalizedPath + '/' : '';
    const seen = new Set<string>();
    const emit = (entry: RemoteEntry) => {
      if (seen.has(entry.name)) return;
      seen.add(entry.name);
      const childPath = prefix + entry.name;
      if (entry.isDirectory) folders.push(childPath);
      else files.push(childPath);
    };
    // The user-subtree entries take precedence — their names always
    // appear in the merged listing, even if a same-named placeholder
    // somehow exists in the primary listing.
    for (const e of userEntries) emit(e);
    for (const e of primaryEntries) emit(e);
    return { files, folders };
  }

  /**
   * Wrapper that lets the test suite see what the path mapper
   * decided about a given list request without going through a real
   * RemoteFsClient.
   */
  planList(normalizedPath: string): {
    primary: string;
    mergeFromUser: boolean;
    userSubtree?: string;
    hideUserDirName?: string;
  } {
    if (this.pathMapper) {
      return this.pathMapper.resolveListing(normalizedPath);
    }
    return { primary: normalizedPath, mergeFromUser: false };
  }

  read(normalizedPath: string): Promise<string> {
    return this.readText(normalizedPath);
  }

  readDeviceSetting(normalizedPath: string, signal: AbortSignal): Promise<string | null> {
    return readRemoteFileIfPresent(() => this.readText(normalizedPath, this.connectedRequest(signal).checkConnected));
  }

  private async readText(normalizedPath: string, checkConnected?: () => void): Promise<string> {
    const buf = await this.readBuffer(normalizedPath, checkConnected);
    checkConnected?.();
    const text = buf.toString('utf8');
    // Snapshot the just-read content so a subsequent conflicting write
    // can show the user a real ancestor pane in the 3-way modal.
    if (this.ancestorTracker) {
      const cached = this.readCache.peek(this.toRemote(normalizedPath));
      this.ancestorTracker.remember(normalizedPath, text, cached?.mtime ?? 0);
    }
    return text;
  }

  async readBinary(normalizedPath: string): Promise<ArrayBuffer> {
    const buf = await this.readBuffer(normalizedPath);
    // Copy into a fresh ArrayBuffer so callers can't accidentally mutate
    // the cached Buffer's underlying memory through the returned view.
    const ab = new ArrayBuffer(buf.byteLength);
    new Uint8Array(ab).set(buf);
    return ab;
  }

  /**
   * URL the Obsidian webview should fetch to render this asset. If
   * the ResourceBridge is wired, the URL hits its localhost server
   * (which calls back into this adapter's `readBinary` for the bytes,
   * with all the cache + path-mapping logic intact). Without a bridge
   * we hand back an empty `data:` URL — the asset won't render, but
   * the read path is the only one that actually needs the bridge.
   */
  getResourcePath(normalizedPath: string): string {
    if (this.resourceBridge && this.resourceBridge.isRunning()) {
      // Image extensions get a thumbnail hint so the bridge can route
      // through the daemon's resize path. The bridge falls back to the
      // full binary transparently on SFTP sessions or pre-thumbnail
      // daemons, so this is safe regardless of transport.
      const thumbMaxDim = isThumbnailEligible(normalizedPath) ? DEFAULT_THUMB_MAX_DIM : undefined;
      return this.resourceBridge.urlFor(normalizedPath, { thumbMaxDim });
    }
    return 'data:application/octet-stream;base64,';
  }

  /**
   * Read a vault-relative binary asset and hand back a `Uint8Array`.
   * Wraps `readBinary` for the bridge's GET handler — ArrayBuffer ↔
   * Uint8Array is just a view, not a copy.
   */
  async fetchBinaryForBridge(normalizedPath: string): Promise<Uint8Array> {
    const ab = await this.readBinary(normalizedPath);
    return new Uint8Array(ab);
  }

  // ─── DataAdapter (write-side) ────────────────────────────────────────────

  async write(normalizedPath: string, data: string, _options?: DataWriteOptions): Promise<void> {
    const __t1 = perfTracer.begin('S.adp');
    try {
      if (this.reconnecting) {
        await this.queueOrThrowText(normalizedPath, data);
        return;
      }
      committedBytes(await this.writeBuffer(normalizedPath, Buffer.from(data, 'utf8'), true));
    } finally {
      perfTracer.end(__t1, { op: 'write', path: normalizedPath, bytes: data.length });
    }
  }

  /** Back up a snapshot that is already on the shadow disk. */
  async writeDeviceSetting(normalizedPath: string, data: string, signal: AbortSignal): Promise<string> {
    const request: ConnectedWriteRequest = {
      ...this.connectedRequest(signal),
      validateMerge: (content) => { JSON.parse(content); },
    };
    const committed = await this.writeBuffer(
      normalizedPath, Buffer.from(data, 'utf8'), true, { request, mirrorConfig: false },
    );
    request.checkConnected();
    return committedBytes(committed).toString('utf8');
  }

  async writeBinary(normalizedPath: string, data: ArrayBuffer, _options?: DataWriteOptions): Promise<void> {
    const __t1 = perfTracer.begin('S.adp');
    try {
      if (this.reconnecting) {
        await this.queueOrThrowBinary(normalizedPath, Buffer.from(data));
        return;
      }
      committedBytes(await this.writeBuffer(normalizedPath, Buffer.from(data), false));
    } finally {
      perfTracer.end(__t1, { op: 'writeBinary', path: normalizedPath, bytes: data.byteLength });
    }
  }

  async append(normalizedPath: string, data: string, options?: DataWriteOptions): Promise<void> {
    const __t1 = perfTracer.begin('S.adp');
    try {
      const queued = this.reconnecting;
      // Offline appends use the cached prefix and enqueue a full write.
      const merged = await this.appendText(normalizedPath, data);
      if (queued) await this.queueOrThrowText(normalizedPath, merged);
      else await this.write(normalizedPath, merged, options);
    } finally {
      perfTracer.end(__t1, { op: 'append', path: normalizedPath, bytes: data.length });
    }
  }

  async appendBinary(normalizedPath: string, data: ArrayBuffer, _options?: DataWriteOptions): Promise<void> {
    const __t1 = perfTracer.begin('S.adp');
    try {
      const queued = this.reconnecting;
      const merged = await this.appendBytes(normalizedPath, Buffer.from(data));
      if (queued) await this.queueOrThrowBinary(normalizedPath, merged);
      else committedBytes(await this.writeBuffer(normalizedPath, merged, false));
    } finally {
      perfTracer.end(__t1, { op: 'appendBinary', path: normalizedPath, bytes: data.byteLength });
    }
  }

  /**
   * Read, transform, and write back a plaintext file. Not atomic across
   * concurrent writers — same caveat as the underlying SFTP write (which
   * goes through a tmp+rename inside SftpClient).
   */
  async process(
    normalizedPath: string,
    fn: (data: string) => string,
    options?: DataWriteOptions,
  ): Promise<string> {
    const __t1 = perfTracer.begin('S.adp');
    try {
      if (this.reconnecting) {
        const current = await this.read(normalizedPath);
        const next = fn(current);
        await this.queueOrThrowText(normalizedPath, next);
        return next;
      }
      const current = await this.read(normalizedPath);
      const next = fn(current);
      await this.write(normalizedPath, next, options);
      return next;
    } finally {
      perfTracer.end(__t1, { op: 'process', path: normalizedPath });
    }
  }

  mkdir(normalizedPath: string): Promise<void> {
    return this.mutate({ kind: 'mkdir', path: normalizedPath });
  }

  async remove(normalizedPath: string): Promise<void> {
    const __t1 = perfTracer.begin('S.adp');
    try {
      await this.mutate({ kind: 'remove', path: normalizedPath });
    } finally {
      perfTracer.end(__t1, { op: 'remove', path: normalizedPath });
    }
  }

  rmdir(normalizedPath: string, recursive: boolean): Promise<void> {
    return this.mutate({ kind: 'rmdir', path: normalizedPath, recursive });
  }

  async rename(oldPath: string, newPath: string): Promise<void> {
    const __t1 = perfTracer.begin('S.adp');
    try {
      await this.mutate({ kind: 'rename', oldPath, newPath });
    } finally {
      perfTracer.end(__t1, { op: 'rename', path: oldPath, newPath });
    }
  }

  copy(oldPath: string, newPath: string): Promise<void> {
    return this.mutate({ kind: 'copy', srcPath: oldPath, dstPath: newPath });
  }

  /**
   * SFTP has no concept of a system trash. Return false so Obsidian falls
   * through to its local-trash flow (`trashLocal`); we don't perform any
   * destructive action here.
   */
  trashSystem(_normalizedPath: string): Promise<boolean> {
    return Promise.resolve(false);
  }

  /**
   * Move the path under `<vault>/.trash/`, mirroring Obsidian's local-trash
   * behaviour but on the remote. Existing files at the target are
   * overwritten; existing directories cause the rename to fail (that
   * matches the desktop behaviour).
   */
  async trashLocal(normalizedPath: string): Promise<void> {
    await this.rename(normalizedPath, localTrashPath(normalizedPath));
  }

  // ─── internals ───────────────────────────────────────────────────────────

  // ─── offline queue replay (E2-β.3) ─────────────────────────────────────

  /**
   * Drive a single queued op against the live remote. Used by
   * `QueueReplayer` once the SSH session has recovered. Differs from
   * the regular write path in that it honours the queued op's
   * `expectedMtime` (= the mtime the file had when the user started
   * typing) rather than whatever the cache currently holds.
   *
   * Outcomes:
   *
   *   - `ok` — the remote confirmed the operation, including any
   *     overwrite or merged write after a conflict.
   *   - `conflict` — the user cancelled the conflict modal or chose
   *     `keep-theirs`; the op should be considered NOT-fulfilled,
   *     but the queue entry can still be marked completed because
   *     the user has actively decided not to apply it.
   *   - `error` — anything else (network, permission, etc.). The
   *     queue entry stays pending so the next reconnect can retry.
   */
  async replayQueuedOp(op: QueuedOp, signal = new AbortController().signal): Promise<ReplayOutcome> {
    const request = this.connectedRequest(signal);
    try {
      let write: WriteResult;
      switch (op.kind) {
        case 'write':
        case 'writeBinary': {
          const data = Buffer.from(op.contentBase64, 'base64');
          write = await this.writeBuffer(op.path, data, op.kind === 'write', { expectedMtime: op.expectedMtime, request });
          break;
        }
        case 'append': {
          const merged = await this.appendText(op.path, Buffer.from(op.contentBase64, 'base64').toString('utf8'), request);
          write = await this.writeBuffer(op.path, Buffer.from(merged), true, { request });
          break;
        }
        case 'appendBinary': {
          const merged = await this.appendBytes(op.path, Buffer.from(op.contentBase64, 'base64'), request);
          write = await this.writeBuffer(op.path, merged, false, { request });
          break;
        }
        default:
          await this.mutate(op, request);
          return { result: 'ok' };
      }
      return { result: write.status === 'written' ? 'ok' : 'conflict' };
    } catch (e) {
      return { result: 'error', message: errorMessage(e) };
    }
  }

  private async appendText(path: string, tail: string, request?: ConnectedWriteRequest): Promise<string> {
    const read = () => this.readText(path, request?.checkConnected);
    const existing = await this.readAppendPrefix(read, request);
    return (existing ?? '') + tail;
  }

  private async appendBytes(path: string, tail: Buffer, request?: ConnectedWriteRequest): Promise<Buffer> {
    const read = () => this.readBuffer(path, request?.checkConnected);
    const existing = await this.readAppendPrefix(read, request);
    return existing ? Buffer.concat([existing, tail]) : tail;
  }

  private readAppendPrefix<T>(read: () => Promise<T>, request?: ConnectedWriteRequest): Promise<T | null> {
    // Replay needs a confirmed prefix or confirmed absence before writing.
    // Ordinary appends retain their existing handling of unreadable files.
    return request ? readRemoteFileIfPresent(read) : read().catch(() => null);
  }

  // ─── offline queue helpers (E2-β) ──────────────────────────────────────

  /**
   * Append a text write to the offline queue and refresh local
   * caches so the editor sees the just-written content. Throws the
   * legacy `reconnecting` error when no queue is wired.
   *
   * The queued op carries `expectedMtime` (the cached mtime at
   * enqueue time — i.e. the mtime the file had when the user started
   * typing) so the replayer can route through the 3-way merge UI on
   * conflict-during-replay.
   *
   * The ancestor tracker is intentionally NOT refreshed here:
   * keeping the original "what user read" snapshot is what makes the
   * eventual conflict modal useful. Refreshing it would erase the
   * pre-edit content and the user would see (mine, mine, theirs) —
   * useless for a real merge decision.
   */
  private async queueOrThrowText(normalizedPath: string, data: string): Promise<void> {
    if (!this.offlineQueue) throw reconnectingError();
    const remote = this.toRemote(normalizedPath);
    const cached = this.readCache.peek(remote);
    const buf = Buffer.from(data, 'utf8');
    await this.offlineQueue.enqueue({
      kind: 'write',
      path: normalizedPath,
      contentBase64: buf.toString('base64'),
      expectedMtime: cached?.mtime,
    });
    const synthMtime = Date.now();
    this.readCache.put(remote, buf, synthMtime);
  }

  /** Binary equivalent of `queueOrThrowText`; the ancestor tracker is text-only so it's left alone. */
  private async queueOrThrowBinary(normalizedPath: string, buf: Buffer): Promise<void> {
    if (!this.offlineQueue) throw reconnectingError();
    const remote = this.toRemote(normalizedPath);
    const cached = this.readCache.peek(remote);
    await this.offlineQueue.enqueue({
      kind: 'writeBinary',
      path: normalizedPath,
      contentBase64: buf.toString('base64'),
      expectedMtime: cached?.mtime,
    });
    const synthMtime = Date.now();
    this.readCache.put(remote, buf, synthMtime);
  }

  /** Apply metadata mutations and publish their effects through the same path as live edits. */
  private async mutate(op: QueuedMutation, request?: ConnectedWriteRequest): Promise<void> {
    if (op.kind === 'trashLocal') {
      return this.mutate({ kind: 'rename', oldPath: op.path, newPath: localTrashPath(op.path) }, request);
    }
    const checkConnected = request?.checkConnected;
    checkConnected?.();
    const { client, reconnecting: queued } = this;
    const apply = async (remoteMutation: () => Promise<void>) => {
      if (queued) {
        if (!this.offlineQueue) throw reconnectingError();
        await this.offlineQueue.enqueue(op);
      } else {
        await remoteMutation();
      }
    };
    const ensureParent = (remote: string) => client.mkdirp(parentDirRemote(remote), checkConnected);
    const canPublish = () => !request || request.isCurrent();
    const canReflect = () => !queued && !this.reconnecting;

    switch (op.kind) {
      case 'mkdir': {
        const remote = this.toRemote(op.path);
        await apply(() => client.mkdirp(remote, checkConnected));
        if (!canPublish()) return;
        if (!queued) {
          this.dirCache.invalidate(parentDirRemote(remote));
          this.applied([op.path], r => r.reflectMkdir(op.path));
        }
        break;
      }
      case 'remove': {
        const remote = this.toRemote(op.path);
        await apply(() => client.remove(remote));
        if (!canPublish()) return;
        this.invalidatePath(remote);
        this.ancestorTracker?.invalidate(op.path);
        if (canReflect()) this.applied([op.path], r => r.reflectRemove(op.path));
        break;
      }
      case 'rmdir': {
        const remote = this.toRemote(op.path);
        await apply(() => client.rmdir(remote, op.recursive, checkConnected));
        if (!canPublish()) return;
        this.invalidateTree(remote);
        if (canReflect()) this.applied([op.path], r => r.reflectRemove(op.path));
        break;
      }
      case 'rename': {
        const source = this.toRemote(op.oldPath);
        const remote = this.toRemote(op.newPath);
        await apply(async () => {
          await ensureParent(remote);
          checkConnected?.();
          await client.rename(source, remote);
        });
        if (!canPublish()) return;
        this.invalidateTree(source);
        this.invalidatePath(remote);
        this.ancestorTracker?.invalidate(op.oldPath);
        // Watchers may split a rename into delete(old) + create(new).
        if (canReflect()) this.applied([op.oldPath, op.newPath], r => r.reflectRename(op.oldPath, op.newPath));
        break;
      }
      case 'copy': {
        const source = this.toRemote(op.srcPath);
        const remote = this.toRemote(op.dstPath);
        await apply(async () => {
          await ensureParent(remote);
          checkConnected?.();
          await client.copy(source, remote, checkConnected);
        });
        if (!canPublish()) return;
        this.invalidatePath(remote);
        break;
      }
    }
  }

  /**
   * Fetch (or revalidate) the file's contents.
   *
   * If the cache has an entry, stat the remote and reuse the cached buffer
   * when mtimes agree. Otherwise read the file, then opportunistically
   * stat it so the cache entry has a real mtime to compare against next
   * time. The opportunistic stat after a fresh read is best-effort: a
   * failure is logged but does not block the read result.
   */
  private async readBuffer(normalizedPath: string, checkConnected?: () => void): Promise<Buffer> {
    checkConnected?.();
    const remote = this.toRemote(normalizedPath);
    const cached = this.readCache.peek(remote);
    const { client } = this;

    // While reconnecting we can't talk to the remote at all. Serve
    // whatever is already in the cache so already-open editors keep
    // working; throw on a miss rather than block forever.
    if (this.reconnecting) {
      if (cached) {
        this.readCache.get(remote); // bump LRU on hit
        return cached.data;
      }
      throw reconnectingError();
    }

    if (cached) {
      const s = await client.stat(remote);
      checkConnected?.();
      // Revalidate on mtime AND size. mtime alone is not enough: SFTP reports
      // it at 1-second resolution (`SftpClient`: `mtime: stats.mtime * 1000`),
      // so two edits inside the same wall-clock second collapse onto the same
      // value — and we would serve a cached copy of a file that no longer
      // exists on the server, then let the user save it back over the real one.
      // `stat` already hands us the size (it is used just below to size the
      // transfer), so comparing it costs nothing and catches every same-second
      // edit that changed the length.
      //
      // Not a theoretical race: `reflect.spec.ts` sleeps 1.1 s between remote
      // edits to keep itself green — this bug wearing a workaround. Pinned by
      // `e2e/cache-pressure.spec.ts`.
      //
      // A same-second edit that preserves the byte length is still invisible
      // here; closing that needs a content hash or a server-side change
      // counter. This removes the common case, cheaply.
      const sizeMatches = s.size === undefined || s.size === cached.data.byteLength;
      if (s.mtime === cached.mtime && sizeMatches) {
        this.readCache.get(remote); // bump LRU on hit
        return cached.data;
      }
      // Stat tells us the size so we can register a tracked download
      // before paying the bandwidth.
      const txId = this.transferTracker?.begin('down', normalizedPath, s.size ?? 0) ?? null;
      try {
        const data = await client.readBinary(remote);
        checkConnected?.();
        this.cacheRemoteBytes(normalizedPath, remote, data, s.mtime);
        return data;
      } finally {
        this.transferTracker?.end(txId);
      }
    }

    const data = await client.readBinary(remote);
    checkConnected?.();
    let mtime = 0;
    try {
      const s = await client.stat(remote);
      mtime = s.mtime;
    } catch (e) {
      checkConnected?.();
      logger.warn(`stat-after-read failed for "${remote}": ${errorMessage(e)}`);
    }
    checkConnected?.();
    this.cacheRemoteBytes(normalizedPath, remote, data, mtime);
    return data;
  }

  private cacheRemoteBytes(path: string, remote: string, data: Buffer, mtime: number, rememberText = false): void {
    this.readCache.put(remote, data, mtime);
    // The next direct fs request can materialise the new generation.
    this.materializedCache?.evict(path);
    if (rememberText) this.ancestorTracker?.remember(path, data.toString('utf8'), mtime);
  }

  /**
   * Mirror a successful `<configDir>/**` write onto the LOCAL shadow disk
   * (#342 / #429 — "plugin settings are not kept after restarting the vault").
   *
   * Why this is load-bearing, and why a pull-on-connect cannot replace it:
   * Obsidian loads community plugins during startup, and each plugin's
   * `onload()` calls `Plugin.loadData()` — which reads
   * `<configDir>/plugins/<id>/data.json` — BEFORE remote-ssh has connected
   * over SSH and patched the adapter. That read therefore always hits the
   * real `FileSystemAdapter`, i.e. the local shadow disk. We cannot get in
   * front of it: the SSH connect is async and happens at layout-ready.
   *
   * So the local disk must ALREADY be correct at startup. Previously nothing
   * ever wrote it: `saveData()` went through the patched adapter straight to
   * the remote and the local copy stayed empty, so every restart booted the
   * plugin on DEFAULTS — which the plugin then saved back, destroying the
   * real settings on the remote too.
   *
   * Write-through fixes that at the source: local disk is a warm cache of the
   * remote, so whichever way the shadow window is launched (Connect from the
   * source window, or reopening the vault directly) the startup read sees the
   * settings this device last saved. The remote per-device copy stays the
   * source of truth and the cross-session backup.
   *
   * Scope is deliberately `<configDir>/**` only — the vault's NOTE tree stays
   * virtual (served from the remote, never mirrored to disk); mirroring it
   * would defeat the whole shadow-vault design. Best-effort: a failure here
   * must never fail the write that already landed on the remote.
   */
  private writeThroughConfig(normalizedPath: string, data: Buffer): void {
    if (!this.shadowBasePath || !this.pathMapper) return;
    const rel = normalizedPath.startsWith('/') ? normalizedPath.slice(1) : normalizedPath;
    if (!rel.startsWith(`${this.pathMapper.configDir}/`)) return;

    // Containment must be checked on the RESOLVED path, not the raw string:
    // the prefix test above is a plain `startsWith`, so `.obsidian/x/../../../
    // evil` would sail past it and `join` would then resolve the `..` right
    // out of the shadow root. `resolve` also collapses win32 backslashes,
    // which would otherwise be a second way to smuggle a separator through.
    // The vault path reaches us from Obsidian / other plugins — not trusted.
    const root = nodePath.resolve(this.shadowBasePath);
    const abs = nodePath.resolve(root, rel);
    if (abs !== root && !abs.startsWith(root + nodePath.sep)) {
      logger.warn(`writeThroughConfig: refusing to mirror outside the shadow root: "${rel}"`);
      return;
    }

    try {
      // NEVER write through a symlink. `ShadowVaultBootstrap.installPlugin`
      // symlinks remote-ssh's OWN main.js / manifest.json / styles.css in the
      // shadow vault back to the SOURCE vault's real files, and
      // `fs.writeFileSync` follows symlinks — mirroring one would overwrite
      // the source vault's plugin install and brick it. That is exactly the
      // bug class #455 just fixed; do not reintroduce it here.
      //
      // Skipping costs nothing: the remote write already succeeded, and for
      // plugin CODE the local copy is owned by the pull/push binary
      // round-trip (`PLUGIN_BINARY_FILES`), not by this cache.
      if (this.physical.lstatSync(abs, { throwIfNoEntry: false })?.isSymbolicLink()) {
        logger.warn(`writeThroughConfig: "${rel}" is a symlink — not mirrored (would clobber its target)`);
        return;
      }
      // Same hazard one level up: a symlinked ANCESTOR (e.g. a stale
      // whole-dir plugin symlink from an older build) would redirect the
      // write out of the shadow root even though `abs` looked contained.
      const dir = nodePath.dirname(abs);
      const realDir = this.physical.existsSync(dir) ? this.physical.realpathSync(dir) : null;
      if (realDir && realDir !== root && !realDir.startsWith(root + nodePath.sep)) {
        logger.warn(`writeThroughConfig: "${rel}" resolves outside the shadow root via a symlinked parent — not mirrored`);
        return;
      }

      this.physical.mkdirSync(dir, { recursive: true });
      this.physical.writeFileSync(abs, data);
    } catch (e) {
      // The remote write already succeeded — the session is correct either
      // way; only the next restart's warm start is degraded.
      logger.warn(`writeThroughConfig: "${rel}" not mirrored locally (${errorMessage(e)})`);
    }
  }

  /**
   * Commit and publish content for both live writes and offline replay.
   * Replay can supply the pre-edit mtime because the cache may hold a
   * synthetic mtime from enqueue. After conflict resolution, the cache
   * and text ancestor share the acknowledged bytes and post-write mtime.
   */
  private async writeBuffer(
    normalizedPath: string,
    data: Buffer,
    isText: boolean,
    { expectedMtime: override, request, mirrorConfig = true }:
      { expectedMtime?: number; request?: ConnectedWriteRequest; mirrorConfig?: boolean } = {},
  ): Promise<WriteResult> {
    const connection = request ?? this.connectedRequest(new AbortController().signal);
    const { checkConnected } = connection;
    checkConnected();
    const { client } = this;
    const remote = this.toRemote(normalizedPath);
    const parent = parentDirRemote(remote);
    if (parent && parent !== remote) {
      await client.mkdirp(parent, checkConnected);
      checkConnected();
    }

    const cached = this.readCache.peek(remote);
    const expectedMtime = override ?? cached?.mtime;
    let writtenData = data;
    const txId = this.transferTracker?.begin('up', normalizedPath, data.length) ?? null;
    try {
      try {
        await client.writeBinary(remote, writtenData, expectedMtime, checkConnected);
      } catch (e) {
        if (expectedMtime === undefined || !isPreconditionFailed(e)) throw e;
        checkConnected();
        if (!this.conflictResolver) return { status: 'declined', error: e };
        const ancestor = isText ? this.ancestorTracker?.get(normalizedPath) ?? null : null;
        const outcome = await this.conflictResolver.resolve(
          normalizedPath, remote, data, ancestor, e, connection,
        );
        if (outcome.status === 'declined') {
          // The transport can retire between resolution and this continuation.
          if (outcome.adopt && connection.isCurrent()) {
            this.cacheRemoteBytes(normalizedPath, remote, outcome.adopt.data, outcome.adopt.mtime, isText);
          }
          return outcome;
        }
        writtenData = outcome.data;
      }
    } finally {
      this.transferTracker?.end(txId);
    }

    const result: WriteResult = { status: 'written', data: writtenData };
    // The remote now holds `writtenData`. Mirror it onto the local shadow
    // disk too, so the next Obsidian start reads the real settings (#342/#429).
    if (!connection.isCurrent()) return result;
    if (mirrorConfig && !request) this.writeThroughConfig(normalizedPath, writtenData);

    let mtime = 0;
    try {
      const s = await client.stat(remote);
      mtime = s.mtime;
    } catch (e) {
      if (!connection.isCurrent()) return result;
      logger.warn(`stat-after-write failed for "${remote}": ${errorMessage(e)}`);
    }
    if (!connection.isCurrent()) return result;
    if (mirrorConfig && request) this.writeThroughConfig(normalizedPath, writtenData);
    this.cacheRemoteBytes(normalizedPath, remote, writtenData, mtime, isText);
    this.dirCache.invalidate(parent);
    this.applied([normalizedPath], r => r.reflectWrite(normalizedPath));
    return result;
  }

  private connectedRequest(signal: AbortSignal): ConnectedWriteRequest {
    const { transportRevision } = this;
    const isCurrent = () => !signal.aborted && !this.reconnecting && this.transportRevision === transportRevision;
    return {
      signal,
      isCurrent,
      checkConnected: () => {
        signal.throwIfAborted();
        if (!isCurrent()) throw reconnectingError();
      },
    };
  }

  /**
   * Drop cache entries for a path the daemon just reported as
   * changed via an `fs.changed` push. The argument is the daemon's
   * vault-relative path (already past PathMapper for private files);
   * the adapter joins it with `remoteBasePath` to recover the cache
   * key it actually stored under.
   */
  invalidateRemotePath(remoteVaultPath: string): void {
    this.invalidatePath(this.joinRemote(remoteVaultPath));
  }

  /**
   * Resolve a vault-relative path to the absolute path on the remote.
   *
   * If a PathMapper is attached, private vault paths are first
   * redirected into the per-client subtree (`.obsidian/workspace.json`
   * → `.obsidian/user/<id>/workspace.json`) so two machines on the
   * same vault don't trample each other's UI state. The mapped result
   * is then joined with `remoteBasePath` to form the full path the
   * `RemoteFsClient` sees.
   */
  toRemote(normalizedPath: string): string {
    const mapped = this.pathMapper
      ? this.pathMapper.toRemote(normalizedPath)
      : normalizedPath;
    return this.joinRemote(mapped);
  }

  /** Invalidate read + dir caches for a single remote path. */
  private invalidatePath(remote: string): void {
    this.readCache.invalidate(remote);
    this.dirCache.invalidate(parentDirRemote(remote));
  }

  /** Prefix-invalidate read + dir caches for a remote subtree. */
  private invalidateTree(remote: string): void {
    this.readCache.invalidatePrefix(remote);
    this.dirCache.invalidatePrefix(remote);
    this.dirCache.invalidate(parentDirRemote(remote));
  }

  private joinRemote(vaultRelative: string): string {
    if (!vaultRelative || vaultRelative === '/') return this.remoteBasePath;
    if (this.remoteBasePath === '') return vaultRelative;
    if (this.remoteBasePath === '/') return '/' + vaultRelative;
    return `${this.remoteBasePath}/${vaultRelative}`;
  }
}

function localTrashPath(path: string): string {
  return '.trash/' + path;
}

/**
 * Parent directory of a remote path. Handles absolute (`/foo/bar` → `/foo`),
 * relative (`foo/bar` → `foo`), and edge cases (`/foo` → `/`, `foo` → ``,
 * `/` → `/`, `` → ``).
 */
function parentDirRemote(p: string): string {
  if (p === '' || p === '/') return p;
  const i = p.lastIndexOf('/');
  if (i < 0) return '';
  if (i === 0) return '/';
  return p.slice(0, i);
}

/**
 * Stable error thrown by every adapter method while a reconnect is
 * in flight. Distinguishes the "remote is temporarily unavailable"
 * case from "file not found" / "permission denied" so callers (and
 * the Obsidian editor in particular) can surface a friendly notice
 * rather than a generic IO failure.
 */
function reconnectingError(): Error {
  return new Error('Remote SSH: reconnecting — try again once the connection is restored');
}

