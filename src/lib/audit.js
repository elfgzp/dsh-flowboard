/**
 * dsh-flowboard — audit trail.
 *
 * The audit trail is an append-only JSON Lines file under
 * `$DSH_HOME/state/flowboard/audit.jsonl`. One line is one record; the file is
 * never rewritten in place.
 *
 * Two rules shape this module:
 *
 *  1. **The audit trail never blocks the main flow.** A write that fails is
 *     reported to the logger and swallowed. An audit record is a record of
 *     what happened, not a gate on whether it may happen.
 *  2. **The file stays bounded.** When the active file passes 5 MiB it is
 *     rotated: `audit.jsonl` becomes `audit.1.jsonl`, `audit.1.jsonl`
 *     becomes `audit.2.jsonl`, and the oldest segment is dropped. Three
 *     segments are kept, so the trail holds at most 15 MiB.
 *
 * @module dsh-flowboard/audit
 */

import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'

import { scrubSecretValues } from './routes.js'

/** Largest size of one audit segment, in bytes. */
export const AUDIT_MAX_BYTES = 5 * 1024 * 1024

/** Number of audit segments kept, including the active one. */
export const AUDIT_MAX_SEGMENTS = 3

/**
 * Collect the values of environment variables whose names look like
 * credentials.
 *
 * A receipt's evidence paths are free text from the model. Even after the
 * path validator refuses credential-looking shapes, a path could quote a
 * value that a redactor does not recognize. This generic collector is the
 * last fence before an audit record is serialized or read back out.
 *
 * @returns {string[]} the values, longest first
 */
export function auditSecretValues() {
  const values = []
  let env
  try {
    env = process.env ?? {}
  } catch {
    return values
  }
  for (const [name, value] of Object.entries(env)) {
    if (!/(^|_)(TOKEN|SECRET|KEY|PASSWORD|CREDENTIAL|PAT|COOKIE)(_|$)/i.test(name)) continue
    if (typeof value === 'string' && value.length >= 8) values.push(value)
  }
  return values.sort((a, b) => b.length - a.length)
}

/**
 * Report a failure without letting it reach the caller.
 *
 * @param {unknown} error - the failure
 * @param {string} message - what was being attempted
 * @param {{ log?: { warn?: (message: string) => void } | undefined }} [ctx] - plugin context, used for its logger
 * @returns {void}
 */
function reportFailure(error, message, ctx) {
  const detail = error instanceof Error ? error.message : String(error)
  const logger = ctx?.logger
  if (typeof logger?.warn === 'function') {
    try {
      logger.warn(`${message}: ${detail}`)
      return
    } catch {
      // A logger that throws must not turn a swallowed failure into a crash.
    }
  }
  // `ctx.logger` is a callable service in the harness; fall back to it too.
  const callable = ctx?.logger
  if (typeof callable === 'function') {
    try {
      const named = callable('flowboard:audit')
      if (typeof named?.warn === 'function') {
        named.warn(`${message}: ${detail}`)
        return
      }
    } catch {
      // Same reasoning: a broken logger is not a reason to crash.
    }
  }
  console.error(`[flowboard] ${message}: ${detail}`)
}

/**
 * Build the rotated segment names for an audit file.
 *
 * @param {string} auditFile - absolute path of the active audit file
 * @returns {{ active: string, segments: string[] }} the active file and the rotated segments, oldest last
 */
export function auditSegmentPaths(auditFile) {
  const dir = path.dirname(auditFile)
  const base = path.basename(auditFile)
  const segments = []
  for (let index = 1; index < AUDIT_MAX_SEGMENTS; index += 1) {
    const extension = path.extname(base)
    const stem = extension === '' ? base : base.slice(0, -extension.length)
    segments.push(path.join(dir, `${stem}.${index}${extension}`))
  }
  return { active: auditFile, segments }
}

/**
 * Rotate the audit segments when the active file has grown past the limit.
 *
 * `incomingBytes` is the size of the record about to be appended. The
 * rotation happens *before* that record is written, so the newest record
 * always lands in the active file and the active file never stays above the
 * limit: a segment is closed the moment the next record would push it over.
 *
 * The oldest segment is dropped, the others shift up by one, and the active
 * file is truncated to zero bytes so the next append starts a fresh segment.
 *
 * @param {string} auditFile - absolute path of the active audit file
 * @param {number} [incomingBytes] - size of the record about to be appended
 * @returns {Promise<void>} resolves once the rotation is done
 */
export async function rotateIfNeeded(auditFile, incomingBytes = 0) {
  const { segments } = auditSegmentPaths(auditFile)
  let size = 0
  try {
    size = (await fsp.stat(auditFile)).size
  } catch (error) {
    if (error?.code === 'ENOENT') return
    throw error
  }
  if (size + incomingBytes < AUDIT_MAX_BYTES) return

  // Drop the oldest segment, then shift the rest up by one.
  await fsp.rm(segments[segments.length - 1], { force: true })
  for (let index = segments.length - 2; index >= 0; index -= 1) {
    const from = segments[index]
    const to = segments[index + 1]
    try {
      await fsp.rename(from, to)
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
  }
  // The active file becomes the newest segment; a fresh active file starts empty.
  await fsp.rename(auditFile, segments[0]).catch(async (error) => {
    if (error?.code !== 'ENOENT') throw error
  })
  await fsp.writeFile(auditFile, '')
}

/**
 * Append one record to the audit trail.
 *
 * The record is serialized as a single JSON line. A write failure is
 * reported and swallowed: losing an audit record must never stop the work
 * the record was about.
 *
 * @param {string} auditFile - absolute path of the active audit file
 * @param {Record<string, unknown>} line - the record to append
 * @param {{ ctx?: { logger?: unknown }, log?: { warn?: (message: string) => void } }} [options] - logging context
 * @returns {Promise<boolean>} true when the record was written, false when the write failed
 */
export async function append(auditFile, line, options = {}) {
  let payload
  try {
    const scrubbed = scrubSecretValues(line ?? {}, auditSecretValues())
    payload = `${JSON.stringify(scrubbed)}\n`
  } catch (error) {
    reportFailure(error, 'cannot serialize an audit record', options.ctx)
    return false
  }
  try {
    await fsp.mkdir(path.dirname(auditFile), { recursive: true })
    await rotateIfNeeded(auditFile, Buffer.byteLength(payload))
    await fsp.appendFile(auditFile, payload)
    return true
  } catch (error) {
    reportFailure(error, `cannot append to audit file ${auditFile}`, options.ctx)
    return false
  }
}

/**
 * Open the audit trail.
 *
 * The returned object is the surface P1-6 and P1-9 use:
 *
 * ```js
 * const audit = openAudit(flowboardPaths(ctx).auditFile, { ctx })
 * await audit.append({ kind: 'flow.started', flowId })
 * ```
 *
 * @param {string} auditFile - absolute path of the active audit file
 * @param {{ ctx?: { logger?: unknown }, log?: { warn?: (message: string) => void } }} [options] - logging context
 * @returns {{
 *   auditFile: string,
 *   append: (line: Record<string, unknown>) => Promise<boolean>,
 *   read: () => Promise<string[]>,
 *   segments: () => string[],
 * }} the open audit trail
 */
export function openAudit(auditFile, options = {}) {
  // The trail file exists as soon as the trail is open, so an operator can
  // see where the plugin keeps its history even before the first record.
  try {
    fs.mkdirSync(path.dirname(auditFile), { recursive: true })
    if (!fs.existsSync(auditFile)) fs.writeFileSync(auditFile, '')
  } catch (error) {
    reportFailure(error, `cannot create audit file ${auditFile}`, options.ctx)
  }
  return {
    /** Absolute path of the active audit file. */
    auditFile,
    /**
     * Append one record.
     *
     * @param {Record<string, unknown>} line - the record to append
     * @returns {Promise<boolean>} true when the record was written
     */
    append(line) {
      return append(auditFile, line, options)
    },
    /**
     * Read every record of the active segment.
     *
     * @returns {Promise<string[]>} the raw JSON lines, newest last
     */
    async read() {
      try {
        const text = await fsp.readFile(auditFile, 'utf8')
        return text
          .split('\n')
          .filter((line) => line.trim() !== '')
          .map((line) => {
            const scrubbed = scrubSecretValues(line, auditSecretValues())
            return typeof scrubbed === 'string' ? scrubbed : ''
          })
          .filter((line) => line !== '')
      } catch (error) {
        if (error?.code === 'ENOENT') return []
        throw error
      }
    },
    /**
     * List the files that make up the trail.
     *
     * @returns {string[]} the active file and the rotated segments
     */
    segments() {
      const { active, segments } = auditSegmentPaths(auditFile)
      return [active, ...segments]
    },
  }
}

/**
 * Write the audit trail's directory structure into existence.
 *
 * Only the directory is created; the file itself appears with the first
 * record.
 *
 * @param {string} auditFile - absolute path of the active audit file
 * @returns {void}
 */
export function ensureAuditDir(auditFile) {
  fs.mkdirSync(path.dirname(auditFile), { recursive: true })
}
