/**
 * Relink a missing directory to its moved counterpart and regroup the affected
 * workspace account.
 *
 * DSH stores a canonical working directory in each session header and treats
 * that value as immutable. A directory junction (Windows) or symbolic link
 * (POSIX) restores the old absolute path without rewriting any session log.
 * `Workspace.attachSession` then validates the header through `realpath`,
 * which now resolves to the new workspace directory.
 *
 * @module workspace-relink-silicon-based/host/relink
 */

import { lstat, realpath, stat, symlink, unlink } from 'node:fs/promises'
import { dirname, isAbsolute } from 'node:path'
import { samePath } from './search.js'

/** Stable failures the client can localize without seeing host diagnostics. */
export class RelinkError extends Error {
  /**
   * @param {'parent-missing' | 'path-exists' | 'link-failed' | 'invalid-target'} code
   * @param {string} message
   * @param {ErrorOptions} [options]
   */
  constructor(code, message, options) {
    super(message, options)
    this.name = 'RelinkError'
    this.code = code
  }
}

async function createDirectoryLink(target, fromPath) {
  if (process.platform !== 'win32') {
    await symlink(target, fromPath, 'dir')
    return
  }
  try {
    // Junctions do not need elevation and work across NTFS volumes.
    await symlink(target, fromPath, 'junction')
  } catch (error) {
    // A filesystem without junction support may still accept a directory
    // symbolic link when Developer Mode or elevation is available.
    if (!['EPERM', 'EINVAL', 'ENOTSUP'].includes(error?.code)) throw error
    try {
      if ((await lstat(fromPath).catch(() => null)) !== null) throw error
      await symlink(target, fromPath, 'dir')
    } catch {
      throw error
    }
  }
}

async function storedSessionIds(ctx, fromPath) {
  const persistence = typeof ctx.get === 'function' ? ctx.get('sessionPersistence') : undefined
  if (!persistence || typeof persistence.list !== 'function') return []
  try {
    const snapshots = await persistence.list()
    return snapshots
      .filter(snapshot => typeof snapshot?.header?.cwd === 'string' && samePath(snapshot.header.cwd, fromPath))
      .map(snapshot => snapshot.header.id)
      .filter(id => typeof id === 'string' && id !== '')
  } catch {
    return []
  }
}

/**
 * Move sessions from the old directory's Workspace registration to the one
 * for the new directory. Uses only public Workspace APIs.
 *
 * @param {object} ctx - Host context with optional workspace services.
 * @param {string} fromPath - canonical old directory (currently missing)
 * @param {string} target - canonical new directory
 */
async function moveWorkspaceSessions(ctx, fromPath, target) {
  const registry = typeof ctx.get === 'function' ? ctx.get('workspaceRegistry') : undefined
  if (!registry || typeof registry.list !== 'function') {
    return { movedSessions: 0, removedWorkspaces: 0, workspaceError: null }
  }
  const before = registry.list()
  const oldSpaces = before.filter(space => samePath(space.path, fromPath))
  const ids = []
  for (const space of oldSpaces) {
    for (const id of space.sessionIds) if (!ids.includes(id)) ids.push(id)
  }
  for (const id of await storedSessionIds(ctx, fromPath)) if (!ids.includes(id)) ids.push(id)
  if (ids.length === 0 && oldSpaces.length === 0) {
    return { movedSessions: 0, removedWorkspaces: 0, workspaceError: null }
  }

  let targetSpace = before.find(space => samePath(space.path, target))
  if (!targetSpace) {
    if (typeof registry.create !== 'function') throw new Error('workspace registry cannot create a workspace')
    targetSpace = await registry.create(target)
  }

  const moved = []
  const failed = []
  // attachSession prepends; iterate the old order backwards to keep it.
  for (const id of [...ids].reverse()) {
    try {
      await targetSpace.attachSession(id)
      moved.push(id)
    } catch (error) {
      failed.push(id)
      try { ctx.logger?.warn?.(`workspace-relink: could not attach ${id}: ${String(error)}`) } catch { /* best effort */ }
    }
  }

  let removedWorkspaces = 0
  for (const old of oldSpaces) {
    for (const id of moved) {
      try { await old.detachSession(id) } catch (error) {
        try { ctx.logger?.warn?.(`workspace-relink: could not detach ${id}: ${String(error)}`) } catch { /* best effort */ }
      }
    }
    // A partial attach keeps the old registration so no session loses its group.
    if (failed.length === 0 && typeof registry.delete === 'function') {
      try {
        if (await registry.delete(old.id)) removedWorkspaces += 1
      } catch (error) {
        try { ctx.logger?.warn?.(`workspace-relink: could not remove old workspace: ${String(error)}`) } catch { /* best effort */ }
      }
    }
  }

  return {
    movedSessions: moved.length,
    removedWorkspaces,
    workspaceError: failed.length === 0 ? null : new Error(`${failed.length} session(s) could not be attached to the new workspace`),
  }
}

/**
 * Make `fromPath` point at `candidatePath` and move session accounting.
 * A successful link is the critical result; a later workspace failure is
 * returned in `workspaceError` because the original session already works
 * again through the restored path.
 *
 * @param {object} ctx - Host context.
 * @param {string} fromPath - missing original directory.
 * @param {string} candidatePath - the directory it moved to.
 * @returns {Promise<{ target: string, created: boolean, movedSessions: number, removedWorkspaces: number, workspaceError: Error | null }>}
 */
export async function relinkFolder(ctx, fromPath, candidatePath) {
  if (typeof fromPath !== 'string' || !isAbsolute(fromPath) ||
      typeof candidatePath !== 'string' || !isAbsolute(candidatePath)) {
    throw new RelinkError('invalid-target', 'workspace-relink: both paths must be absolute')
  }

  let target
  try {
    target = await realpath(candidatePath)
    if (!(await stat(target)).isDirectory()) throw new Error('not a directory')
  } catch (error) {
    throw new RelinkError('invalid-target', `workspace-relink: ${JSON.stringify(candidatePath)} is not an existing directory`, { cause: error })
  }
  if (samePath(fromPath, target)) {
    throw new RelinkError('invalid-target', 'workspace-relink: source and destination are the same directory')
  }

  let created = false
  try {
    let parent
    try {
      parent = await stat(dirname(fromPath))
    } catch (error) {
      throw new RelinkError('parent-missing', `workspace-relink: the parent of ${JSON.stringify(fromPath)} is unavailable`, { cause: error })
    }
    if (!parent.isDirectory()) {
      throw new RelinkError('parent-missing', `workspace-relink: the parent of ${JSON.stringify(fromPath)} is not a directory`)
    }

    let existing = null
    try {
      existing = await lstat(fromPath)
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') {
        throw new RelinkError('link-failed', `workspace-relink: cannot inspect ${JSON.stringify(fromPath)}`, { cause: error })
      }
    }
    if (existing !== null) {
      if (!existing.isSymbolicLink()) {
        throw new RelinkError('path-exists', `workspace-relink: ${JSON.stringify(fromPath)} is occupied`)
      }
      let resolved
      try {
        resolved = await realpath(fromPath)
      } catch (error) {
        throw new RelinkError('path-exists', `workspace-relink: ${JSON.stringify(fromPath)} is an unusable link`, { cause: error })
      }
      if (!samePath(resolved, target)) {
        throw new RelinkError('path-exists', `workspace-relink: ${JSON.stringify(fromPath)} already links elsewhere`)
      }
    } else {
      try {
        await createDirectoryLink(target, fromPath)
      } catch (error) {
        throw new RelinkError('link-failed', `workspace-relink: could not link ${JSON.stringify(fromPath)} to ${JSON.stringify(target)}`, { cause: error })
      }
      created = true
      let verified
      try {
        verified = await realpath(fromPath)
      } catch (error) {
        await unlink(fromPath).catch(() => {})
        throw new RelinkError('link-failed', 'workspace-relink: the new link could not be verified', { cause: error })
      }
      if (!samePath(verified, target)) {
        await unlink(fromPath).catch(() => {})
        throw new RelinkError('link-failed', 'workspace-relink: the new link resolves to another directory')
      }
    }
  } catch (error) {
    if (error instanceof RelinkError) throw error
    throw new RelinkError('link-failed', 'workspace-relink: could not restore the original path', { cause: error })
  }

  let migration
  try {
    migration = await moveWorkspaceSessions(ctx, fromPath, target)
  } catch (error) {
    migration = { movedSessions: 0, removedWorkspaces: 0, workspaceError: error }
  }
  if (migration.workspaceError) {
    try { ctx.logger?.warn?.(`workspace-relink: restored ${fromPath}, but workspace accounting failed: ${String(migration.workspaceError)}`) } catch { /* best effort */ }
  }
  return { target, created, ...migration }
}
