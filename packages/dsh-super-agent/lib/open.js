/**
 * Handing one file path from the panel to the desktop.
 *
 * The browser cannot give a path to the operating system: a web page has no
 * equivalent of "open with the default application", and the panel cannot add
 * that entry to the browser's own context menu. The Host therefore performs
 * the launch, and every request crosses the whitelist here first:
 *
 * - the path must be a non-empty absolute string without NUL bytes;
 * - it must exist, and its `realpath` must sit inside one of the allowed roots,
 *   so `..` traversal and a symlink pointing outside the roots both fail;
 * - the launch is one argv array per platform, never a shell string.
 *
 * `open` uses the platform's default application; `reveal` selects the file in
 * the file manager instead. Both are read-only with respect to the file.
 * @module open
 */

import { execFile } from 'node:child_process'
import { realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, sep } from 'node:path'

/** Failure codes shared with the panel, which localizes them. */
export const OPEN_CODES = {
  badRequest: 'bad-request',
  notAbsolute: 'not-absolute',
  notFound: 'not-found',
  forbidden: 'forbidden',
  outsideRoots: 'outside-roots',
  launchFailed: 'launch-failed',
  unsupportedPlatform: 'unsupported-platform',
}

/**
 * The directories a panel path may live in.
 *
 * `/tmp` is spelled as the user sees it; `resolveOpenTarget` compares the
 * `realpath` of both sides, so the macOS `/tmp` → `/private/tmp` link and any
 * other symlinked root still match.
 * @param {{ home?: string, workspaces?: string[], extra?: string[] }} [options] Home directory, live workspace roots, additional configured roots.
 * @returns {string[]} Absolute candidate roots, de-duplicated.
 */
export function defaultOpenRoots({ home = homedir(), workspaces = [], extra = [] } = {}) {
  const roots = [
    join(home, 'Project'),
    join(home, '.dsh', 'state'),
    '/tmp',
    ...workspaces,
    ...extra,
  ]
  const unique = []
  for (const root of roots) {
    if (typeof root !== 'string' || root.length === 0 || !isAbsolute(root)) continue
    const normalized = root.length > 1 ? root.replace(/\/+$/, '') : root
    if (!unique.includes(normalized)) unique.push(normalized)
  }
  return unique
}

/** Whether `file` is `root` itself or sits below it. */
function withinRoot(file, root) {
  if (file === root) return true
  return file.startsWith(root.endsWith(sep) ? root : root + sep)
}

/** `realpath` of one root, or undefined when it does not resolve (a missing root contains no file). */
async function realRootOf(root) {
  try {
    return await realpath(root)
  } catch {
    return undefined
  }
}

/**
 * Validate one requested path against the roots.
 * @param {unknown} request The path received from the wire.
 * @param {{ roots: string[] }} options Allowed roots in host path syntax.
 * @returns {Promise<{ ok: true, path: string } | { ok: false, code: string, message: string }>} The resolved absolute path, or the refusal.
 */
export async function resolveOpenTarget(request, { roots }) {
  if (typeof request !== 'string' || request.length === 0) {
    return { ok: false, code: OPEN_CODES.badRequest, message: 'a non-empty "path" string is required' }
  }
  if (request.includes('\u0000')) {
    return { ok: false, code: OPEN_CODES.badRequest, message: 'the path contains a NUL byte' }
  }
  if (!isAbsolute(request)) {
    return { ok: false, code: OPEN_CODES.notAbsolute, message: `the path must be absolute: ${request}` }
  }
  let resolved
  try {
    resolved = await realpath(request)
  } catch (error) {
    const denied = error && error.code === 'EACCES'
    return {
      ok: false,
      code: denied ? OPEN_CODES.forbidden : OPEN_CODES.notFound,
      message: denied
        ? `permission denied: ${request}`
        : `no such file or directory: ${request}`,
    }
  }
  let info
  try {
    info = await stat(resolved)
  } catch {
    return { ok: false, code: OPEN_CODES.notFound, message: `no such file or directory: ${request}` }
  }
  if (!info.isFile() && !info.isDirectory()) {
    return { ok: false, code: OPEN_CODES.badRequest, message: `not a file or directory: ${request}` }
  }
  const allowed = Array.isArray(roots) ? roots : []
  for (const root of allowed) {
    const realRoot = await realRootOf(root)
    if (realRoot !== undefined && withinRoot(resolved, realRoot)) return { ok: true, path: resolved }
  }
  return {
    ok: false,
    code: OPEN_CODES.outsideRoots,
    message: `the path is outside the directories this panel may open: ${resolved}`,
  }
}

/**
 * The one command that performs an action, as an argv array.
 * @param {NodeJS.Platform} platform Host platform.
 * @param {'open'|'reveal'} action Default application or file-manager selection.
 * @param {string} path Resolved absolute path.
 * @returns {{ command: string, args: string[] } | undefined} The invocation, or undefined on an unsupported platform.
 */
export function launchInvocation(platform, action, path) {
  if (platform === 'darwin') return { command: 'open', args: action === 'reveal' ? ['-R', path] : [path] }
  if (platform === 'linux') return { command: 'xdg-open', args: [action === 'reveal' ? dirname(path) : path] }
  return undefined
}

/**
 * Run one platform command without a shell.
 * @param {string} command Executable name.
 * @param {string[]} args Arguments, each passed as its own argv entry.
 * @param {number} timeoutMs Deadline for the launcher process.
 * @returns {Promise<void>} Resolves when the launcher exits successfully.
 */
function runNative(command, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: timeoutMs, windowsHide: true }, (error, stdout, stderr) => {
      if (!error) {
        resolve()
        return
      }
      const detail = String(stderr || '').trim() || (error instanceof Error ? error.message : String(error))
      reject(new Error(`${command} failed: ${detail}`))
    })
  })
}

/**
 * Build the opener the API route calls.
 * @param {{ roots?: string[] | (() => string[]), platform?: NodeJS.Platform, run?: (command: string, args: string[]) => Promise<void>, timeoutMs?: number }} [options]
 *   Allowed roots (a function is re-read per request so new workspaces take effect), the platform, the command runner, and the launcher deadline.
 * @returns {{ open: (path: unknown) => Promise<object>, reveal: (path: unknown) => Promise<object>, roots: () => string[] }} The opener.
 */
export function createFileOpener({ roots = defaultOpenRoots(), platform = process.platform, run, timeoutMs = 10_000 } = {}) {
  const rootsOf = () => (typeof roots === 'function' ? roots() : roots) || []
  const launch = run === undefined ? (command, args) => runNative(command, args, timeoutMs) : run
  async function perform(request, action) {
    const target = await resolveOpenTarget(request, { roots: rootsOf() })
    if (target.ok !== true) return target
    const invocation = launchInvocation(platform, action, target.path)
    if (invocation === undefined) {
      return {
        ok: false,
        code: OPEN_CODES.unsupportedPlatform,
        message: `opening files is not supported on ${platform}`,
      }
    }
    try {
      await launch(invocation.command, invocation.args)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return { ok: false, code: OPEN_CODES.launchFailed, message, path: target.path }
    }
    return { ok: true, path: target.path, action }
  }
  return {
    open: (request) => perform(request, 'open'),
    reveal: (request) => perform(request, 'reveal'),
    roots: rootsOf,
  }
}
