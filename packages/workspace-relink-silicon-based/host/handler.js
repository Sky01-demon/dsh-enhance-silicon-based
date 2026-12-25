/**
 * The `working-directory/access` guard. When DSH is about to validate a
 * session's original project and that directory is gone, look for the moved
 * directory, repair it, and let the existing conversation continue.
 *
 * The listener is registered without `prepend`, so it is the innermost guard:
 * outer listeners still run around the rescued directory, exactly as they do
 * for a normal directory access.
 *
 * @module workspace-relink-silicon-based/host/handler
 */

import { lstat } from 'node:fs/promises'
import { findMovedDirectories } from './search.js'
import { relinkFolder } from './relink.js'

/** Avoid repeating a failed drive search on every model step. */
export const RETRY_COOLDOWN_MS = 2000

async function pathIsPresent(path) {
  try {
    await lstat(path)
    return true
  } catch (error) {
    return error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR'
  }
}

/**
 * @param {object} ctx - Host context.
 * @param {{ reports?: { add(report: object): unknown }, findCandidates?: (from: string) => Promise<any>, cooldownMs?: number }} options
 */
export function createAccessHandler(ctx, { reports, findCandidates = findMovedDirectories, cooldownMs = RETRY_COOLDOWN_MS } = {}) {
  const attempts = new Map()
  const inflight = new Map()
  const get = name => (typeof ctx.get === 'function' ? ctx.get(name) : undefined)
  const report = item => {
    try { reports?.add?.(item) } catch { /* A notification must never break the rescue path. */ }
  }

  async function attemptRescue(fromPath) {
    let found
    try {
      found = await findCandidates(fromPath)
    } catch (error) {
      try { ctx.logger?.warn?.(`workspace-relink: search failed for ${fromPath}: ${String(error)}`) } catch { /* best effort */ }
      report({ outcome: 'failed', from: fromPath, code: 'search-failed' })
      return { ok: false, code: 'search-failed' }
    }
    const raw = Array.isArray(found) ? found : Array.isArray(found?.candidates) ? found.candidates : []
    const candidates = [...new Set(raw.filter(candidate => typeof candidate === 'string' && candidate !== ''))]
    if (candidates.length === 0) {
      report({ outcome: 'not-found', from: fromPath })
      return { ok: false, code: 'not-found' }
    }
    if (candidates.length > 1) {
      report({ outcome: 'ambiguous', from: fromPath, candidates: candidates.slice(0, 5) })
      return { ok: false, code: 'ambiguous' }
    }
    try {
      const result = await relinkFolder(ctx, fromPath, candidates[0])
      report({ outcome: 'migrated', from: fromPath, to: result.target, sessions: result.movedSessions })
      return { ok: true, ...result }
    } catch (error) {
      const code = error?.name === 'RelinkError' && typeof error.code === 'string' ? error.code : 'link-failed'
      try { ctx.logger?.warn?.(`workspace-relink: could not relink ${fromPath}: ${String(error)}`) } catch { /* best effort */ }
      report({ outcome: 'failed', from: fromPath, to: candidates[0], code })
      return { ok: false, code, to: candidates[0] }
    }
  }

  function recover(fromPath) {
    let pending = inflight.get(fromPath)
    if (pending === undefined) {
      pending = attemptRescue(fromPath).finally(() => { inflight.delete(fromPath) })
      inflight.set(fromPath, pending)
    }
    return pending
  }

  return async function workspaceRelinkAccess(request, next) {
    if (request?.path !== null) return next()
    if (request?.signal?.aborted === true) return next()
    const agent = request?.agent
    const session = agent?.session
    const headerCwd = session?.header?.cwd
    if (typeof headerCwd !== 'string' || headerCwd === '') return next()

    const service = get('workingDirectory') ?? ctx.workingDirectory
    if (!service || typeof service.get !== 'function') return next()
    let current
    try { current = service.get(session) } catch { return next() }
    // Only the immutable original project is handled here. A session that was
    // moved with workspace-root/change already has the normal fallback rules.
    if (current !== headerCwd) return next()
    if (await pathIsPresent(current)) return next()

    const previous = attempts.get(headerCwd)
    if (previous && !previous.ok && Date.now() - previous.at < cooldownMs) return next()
    const result = await recover(headerCwd)
    attempts.set(headerCwd, { at: Date.now(), ok: result.ok })
    if (!result.ok) return next()
    if (request?.signal?.aborted === true) return next()

    try {
      if (service.get(session) !== result.target) {
        session.append('workspace-root/change', { cwd: result.target })
      }
    } catch (error) {
      // The restored path alone is enough to continue; the event is only a
      // canonical-path sync for the next request.
      try { ctx.logger?.warn?.(`workspace-relink: could not record the new directory: ${String(error)}`) } catch { /* best effort */ }
    }
    // Walk the rest of the guard chain and the built-in validation normally
    // now that the directory and the recorded cwd both exist.
    return next()
  }
}
