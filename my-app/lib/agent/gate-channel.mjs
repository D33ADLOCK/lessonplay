/**
 * The authenticated channel a build worker reports on.
 *
 * ## Why this exists
 *
 * Building a generated game means *evaluating* generated modules. A worker that
 * SSR-loads the draft shares its realm with the code it is loading: the draft
 * owns `process.stdout`, `process.stderr`, `process.exitCode` and `process.exit`
 * from the moment it is evaluated. If the parent reads a verdict off any of
 * those, the file being judged can simply announce that it passed.
 *
 * So a worker never asserts a verdict. It reports *observations*, sealed in an
 * envelope keyed by a per-run secret the parent minted and handed over on
 * **stdin** — a stream the worker drains and closes before a single line of
 * generated code runs, and which (unlike `argv` and `env`) the generated module
 * therefore cannot read back. The parent verifies the seal and decides.
 *
 * Everything this module needs is captured at import time, before any untrusted
 * module has had a chance to evaluate: the imported crypto bindings are
 * immutable ESM bindings, and the mutable globals (`JSON.stringify`,
 * `Buffer.from`) plus the raw stream write are snapshotted below. A draft that
 * monkey-patches them later changes nothing here.
 *
 * What a hostile draft can still do — and what it buys:
 *
 * - write its own JSON to stdout/stderr → unsealed, so it is ignored,
 * - forge a whole envelope → the HMAC fails, so it is ignored,
 * - replay a previous run's envelope → the key is per-run, so it is ignored,
 * - emit a second copy of the real envelope → two seals is ambiguity, refused,
 * - suppress output or `process.exit(0)` early → no envelope at all, refused.
 *
 * Every branch lands on "not proven", which is a refusal.
 */

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { readFileSync, unlinkSync, writeSync as fsWriteSync } from 'node:fs'

/**
 * Env var naming a file that holds the parent's private request, used only when
 * a backend cannot give the worker a real stdin.
 *
 * A local child process reads the request off **stdin** — the one channel a
 * harness can drain and close before evaluating anything untrusted. Daytona's
 * `runWorker` adapter writes the request to a file inside the sandbox and
 * names it here. The *name* is not a
 * secret; the key inside the file is, and `readGateChannelRequest` unlinks the
 * file the instant it has read it — before a single generated module is
 * resolved — so the drain-once property is preserved: no generated code that
 * later runs in this process can open the file by path, and nothing has been
 * spawned yet that could have raced it.
 */
export const GATE_CHANNEL_REQUEST_PATH_ENV = 'GATE_CHANNEL_REQUEST_PATH'

/** Wire marker. Versioned so the parent never accepts an older framing. */
export const GATE_ENVELOPE_PREFIX = 'LL-GATE-ENVELOPE/1'

// Snapshotted before any untrusted module can be evaluated in this realm.
const capturedStringify = JSON.stringify
const capturedParse = JSON.parse
const capturedBufferFrom = Buffer.from

/** A fresh secret for exactly one execution. Never reused, never logged. */
export function createGateChannelKey() {
  return randomBytes(32).toString('hex')
}

/**
 * Seals arbitrary JSON-serialisable observations into one line of output.
 *
 * @param {string} key
 * @param {unknown} data
 * @returns {string}
 */
export function sealGateEnvelope(key, data) {
  const body = capturedBufferFrom(capturedStringify(data), 'utf8').toString('base64')
  const signature = createHmac('sha256', key).update(body).digest('hex')
  return `${GATE_ENVELOPE_PREFIX} ${body} ${signature}`
}

/**
 * @param {string} key
 * @param {string} body
 * @param {string} signature
 */
function signatureMatches(key, body, signature) {
  const expected = createHmac('sha256', key).update(body).digest()
  let actual
  try {
    actual = capturedBufferFrom(signature, 'hex')
  } catch {
    return false
  }
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

/**
 * @typedef {{ ok: true, data: unknown } | { ok: false, reason: string }} GateEnvelopeResult
 */

/**
 * Recovers the sealed observations from a worker's raw output.
 *
 * The output is untrusted text: it may be empty, truncated, interleaved with a
 * draft's own noise, or contain forged envelopes. Exactly one envelope must
 * verify — no more, no fewer — or the run proved nothing.
 *
 * @param {string} key
 * @param {string} output
 * @returns {GateEnvelopeResult}
 */
export function openGateEnvelope(key, output) {
  /** @type {unknown[]} */
  const verified = []

  for (const line of String(output ?? '').split('\n')) {
    const trimmed = line.trim()
    if (!trimmed.startsWith(`${GATE_ENVELOPE_PREFIX} `)) {
      continue
    }

    const parts = trimmed.split(' ')
    if (parts.length !== 3) {
      continue
    }

    const [, body, signature] = parts
    if (!signatureMatches(key, body, signature)) {
      continue
    }

    try {
      verified.push(capturedParse(capturedBufferFrom(body, 'base64').toString('utf8')))
    } catch {
      return { ok: false, reason: 'produced a sealed report that could not be read' }
    }
  }

  if (verified.length === 0) {
    return { ok: false, reason: 'produced no sealed report' }
  }
  if (verified.length > 1) {
    return { ok: false, reason: 'produced more than one sealed report' }
  }

  return { ok: true, data: verified[0] }
}

/**
 * Worker side: takes the parent's private request — always at least the per-run
 * key — off stdin and closes the stream, before anything untrusted is imported.
 * Returns `null` when nothing usable arrived, which makes the run unreportable
 * and therefore refused.
 *
 * stdin is used rather than `argv`/`env` precisely because a generated module
 * can read those two back out of its own process.
 *
 * @returns {Promise<{ key: string, [k: string]: unknown } | null>}
 */
export async function readGateChannelRequest() {
  const requestPath = process.env[GATE_CHANNEL_REQUEST_PATH_ENV]
  const raw = requestPath ? readRequestFile(requestPath) : await readStdin()

  let request
  try {
    request = capturedParse(raw)
  } catch {
    return null
  }

  return typeof request?.key === 'string' && request.key.length > 0 ? request : null
}

/**
 * If a request file was declared, read it and unlink it immediately — the read
 * and the unlink happen here, at worker startup, before any generated module is
 * imported. Returns `null` when no file was declared (the local stdin path) or
 * when it cannot be read, which makes the run unreportable and therefore
 * refused. Stdin is used only when no file was declared.
 *
 * @param {string} requestPath
 * @returns {string | null}
 */
function readRequestFile(requestPath) {
  try {
    const raw = readFileSync(requestPath, 'utf8')
    return raw
  } catch {
    return null
  } finally {
    // Remove the key from the filesystem before anything untrusted can look for
    // it. A failure here is not allowed to leak the file: force removal, ignore
    // the result.
    try {
      unlinkSync(requestPath)
    } catch {
      // Nothing else to do; the isolated microVM is torn down after the run.
    }
  }
}

/** @returns {Promise<string>} */
async function readStdin() {
  /** @type {Buffer[]} */
  const chunks = []
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? capturedBufferFrom(chunk, 'utf8') : chunk)
  }
  process.stdin.destroy()
  return Buffer.concat(chunks).toString('utf8').trim()
}

/**
 * Worker side: writes one sealed line straight to the real stdout file
 * descriptor, bypassing `process.stdout.write` in case a draft replaced it.
 *
 * @param {string} key
 * @param {unknown} data
 */
export function writeSealedReport(key, data) {
  writeRawStdout(`\n${sealGateEnvelope(key, data)}\n`)
}

/**
 * Writes straight to file descriptor 1 rather than through the
 * `process.stdout` stream object, so replacing `process.stdout.write` cannot
 * intercept, buffer or drop the sealed line.
 *
 * @param {string} text
 */
function writeRawStdout(text) {
  const bytes = capturedBufferFrom(text, 'utf8')
  let offset = 0

  while (offset < bytes.length) {
    try {
      offset += fsWriteSync(1, bytes, offset, bytes.length - offset)
    } catch (error) {
      // A non-blocking pipe can refuse a write; retrying is the only option,
      // and any other error means the channel is gone (the parent then sees no
      // sealed report, which is a refusal).
      if (/** @type {NodeJS.ErrnoException} */ (error)?.code !== 'EAGAIN') {
        return
      }
    }
  }
}
