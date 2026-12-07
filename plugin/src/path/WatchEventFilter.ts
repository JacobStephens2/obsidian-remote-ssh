import type { PathMapper } from './PathMapper';

/**
 * Decision returned by `interpretWatchEvent`. Either:
 *  - `null`     — the event should be silently dropped (atomic-write
 *                 artefact, foreign client's private subtree, etc.)
 *  - an object  — the event should be acted on, with `vaultPath`
 *                 already translated back into the form Obsidian
 *                 understands and `remotePath` retained so the
 *                 caller can ask the adapter to invalidate caches.
 */
export interface WatchEventAction {
  /** Path as Obsidian sees it (post `pathMapper.toVault` for our own subtree). */
  vaultPath: string;
  /** Path as the daemon reported it; cache keys are derived from this. */
  remotePath: string;
}

/**
 * Classifies one daemon-emitted `fs.changed` path against the active
 * PathMapper.
 *
 * The function is pure so the rules can be unit-tested without a
 * real RpcClient or vault: callers in `main.ts` just feed in the
 * raw `params.path` and the configured PathMapper.
 */
export function interpretWatchEvent(
  remotePath: string,
  pathMapper: PathMapper | null,
): WatchEventAction | null {
  // The daemon is not trusted with the vault model: a path that is not
  // contained in the vault (absolute, or carrying a `.` / `..` segment
  // that resolves against something other than the vault root) must
  // never be published as a TFile/TFolder. Checked on the raw path
  // first, so an escape cannot hide behind the prefix classification
  // below, and again on the translated vault path for our own subtree.
  // `FsChangeListener` feeds both a rename's old and new paths through
  // here, so a rename out of the vault is dropped the same way.
  if (!isContainedVaultPath(remotePath)) {
    return null;
  }

  // Atomic-write tmp files (created by ServerDeployer's atomicWriteFile
  // in tmp+rename) generate their own create/write events. They never
  // belong to vault content, just drop them.
  if (looksLikeAtomicWriteTmp(remotePath)) {
    return null;
  }

  if (!pathMapper) {
    return { vaultPath: remotePath, remotePath };
  }

  // Build the per-client and shared user-subtree prefixes from the
  // PathMapper's configDir (passed in from `app.vault.configDir` at
  // construction). This avoids hard-coding the `.obsidian` literal
  // here, which `obsidianmd/hardcoded-config-path` rejects.
  const userRootRel = `${pathMapper.configDir}/user`;
  const userPrefix = `${userRootRel}/${pathMapper.clientId}/`;
  const anyUserPrefix = `${userRootRel}/`;

  if (remotePath.startsWith(userPrefix)) {
    // Our own per-client subtree — translate back so Obsidian sees
    // the vault-canonical path (e.g. workspace.json under configDir).
    const vaultPath = pathMapper.toVault(remotePath);
    if (!isContainedVaultPath(vaultPath)) return null;
    return { vaultPath, remotePath };
  }

  if (remotePath === userRootRel || remotePath.startsWith(anyUserPrefix)) {
    // Either the user/ directory itself or another client's subtree.
    // Both are private to other machines; we don't want their state
    // racing through Obsidian's event loop on this side.
    return null;
  }

  // Ordinary vault content: same path on both sides.
  return { vaultPath: remotePath, remotePath };
}

/**
 * True when `p` is a vault-relative path naming something inside the
 * vault: not empty (that is the vault root itself, not an entry in
 * it), not absolute in either POSIX or Windows-drive form, and with
 * no empty, `.` or `..` segment. A real filename can never be `.` or
 * `..`, so a dot segment is always a resolution step against some
 * other root — including `a/../b`, whose model path would name a
 * different file than the one later resolved on disk. Backslashes
 * split segments too, because on Windows a `\` the daemon sent is a
 * separator by the time the path reaches a local filesystem.
 *
 * Sibling: `ResourceBridge.isSafeVaultPath` guards paths served over
 * the local HTTP bridge with the shared core of this rule (no NUL, no
 * leading separator, no `..` segment). It deliberately tolerates the
 * shapes this predicate rejects (`.`, empty segments, drive
 * prefixes): it only gates a remote fetch, while a path admitted
 * here becomes a vault-model path that later resolves on this
 * device. Tighten the shared core in both places.
 */
function isContainedVaultPath(p: string): boolean {
  if (p === '' || p.includes('\0') || p.startsWith('/') || p.startsWith('\\') || /^[A-Za-z]:/.test(p)) {
    return false;
  }
  return p.split(/[\\/]/).every((seg) => seg !== '' && seg !== '.' && seg !== '..');
}

/**
 * Heuristic for the atomic-write tmp files atomicWriteFile drops next
 * to its target during a write. Names follow `.rsh-write-<rand>.tmp`.
 * We match conservatively: the pattern must appear as a basename
 * component, not somewhere mid-string.
 */
function looksLikeAtomicWriteTmp(path: string): boolean {
  const i = path.lastIndexOf('/');
  const name = i < 0 ? path : path.slice(i + 1);
  return name.startsWith('.rsh-write-') && name.endsWith('.tmp');
}
