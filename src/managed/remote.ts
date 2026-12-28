import { spawn, type ChildProcess } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { sanitizeMessage } from '../shared/validation.js'
import type { RemoteSessionControlRequest } from '../control/types.js'
import type {
  ManagedControlResponse,
  ManagedInviteRequest,
  ManagedInviteResult,
  ManagedRemoveRequest,
  ManagedRemoveResult,
  RemoteHelperRequest,
} from './types.js'

export interface ManagedSshOptions {
  command?: string
  timeoutMs?: number
  /** Internal isolated-acceptance override for the remote plugin data directory. */
  remoteStateDir?: string
  /** Internal isolated-acceptance override for the remote discovery directory. */
  remoteLocatorDir?: string
}

function validSshTarget(value: string): boolean {
  return value.length > 0 && value.length <= 255
    && /^[A-Za-z0-9](?:[A-Za-z0-9._@:%+-]*[A-Za-z0-9])?$/.test(value)
}

function remoteScript(payload: string): string {
  return [
    `const p=JSON.parse(Buffer.from('${payload}','base64').toString('utf8'));`,
    '(async()=>{try{',
    "const m=await import('data:text/javascript;base64,'+p.code);",
    'const r=await m.run(p.req);',
    "process.stdout.write(JSON.stringify(r)+'\\n');",
    '}catch(e){',
    "process.stdout.write(JSON.stringify({ok:false,error:{code:'REMOTE_HELPER_FAILED',message:'remote helper failed'}})+'\\n');",
    '}})();',
  ].join('')
}

function helperFailure(code: string, message: string): ManagedControlResponse<never> {
  return { ok: false, error: { code, message } }
}

function terminateRelayChild(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null) return
  try { child.kill('SIGTERM') } catch { /* already gone */ }
  const escalation = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL') } catch { /* already gone */ }
    }
  }, 1000)
  escalation.unref()
  child.once('close', () => clearTimeout(escalation))
}

/**
 * Relay one invite to a peer through the user's existing OpenSSH trust using a
 * small Node helper embedded as a quoted command and read back from stdout. No
 * secret appears in a process argument or request.
 * @param host - existing SSH destination alias or user@host.
 * @param invite - pairing data used only after the remote plugin validates it.
 * @param signal - caller cancellation.
 * @param options - command and timing overrides for tests/internal acceptance.
 * @returns validated structured result from the remote plugin.
 */
async function relayRequest<Result>(
  host: string,
  request: RemoteHelperRequest,
  signal: AbortSignal,
  options: ManagedSshOptions = {},
): Promise<ManagedControlResponse<Result>> {
  if (!validSshTarget(host)) {
    return helperFailure('INVALID_SSH_HOST', 'host must be an SSH alias or user@host without shell metacharacters')
  }
  if (signal.aborted) return helperFailure('CONNECT_CANCELLED', 'collaboration operation was cancelled')
  let source: string
  try {
    source = await readFile(new URL('./remote-helper.js', import.meta.url), { encoding: 'utf8', signal })
  } catch {
    if (signal.aborted) return helperFailure('CONNECT_CANCELLED', 'collaboration operation was cancelled')
    return helperFailure('REMOTE_HELPER_UNAVAILABLE', 'the packaged remote helper is unavailable')
  }
  // Cancellation during the asynchronous helper read must never spawn a
  // remote operation: an abort listener installed after spawn cannot replay it.
  if (signal.aborted) return helperFailure('CONNECT_CANCELLED', 'collaboration operation was cancelled')
  const payload = Buffer.from(JSON.stringify({
    code: Buffer.from(source, 'utf8').toString('base64'),
    req: {
      ...request,
      ...(options.remoteStateDir === undefined ? {} : { stateDir: options.remoteStateDir }),
      ...(options.remoteLocatorDir === undefined ? {} : { locatorDir: options.remoteLocatorDir }),
    },
  }), 'utf8').toString('base64')
  // The relay payload carries only the helper and a non-secret request: the
  // accepting plugin generates and returns the shared token. Windows OpenSSH
  // does not forward a piped stdin reliably, while a quoted `node -e` command
  // does return stdout. Base64 keeps the inline JS free of quoting characters.
  const encodedProgram = Buffer.from(remoteScript(payload), 'utf8').toString('base64')
  const remoteCommand = `node -e "eval(Buffer.from('${encodedProgram}','base64').toString())"`
  const timeoutMs = options.timeoutMs ?? 20_000
  return new Promise<ManagedControlResponse<Result>>((resolve) => {
    let settled = false
    let stdout = ''
    let stderr = ''
    const child = spawn(options.command ?? 'ssh', [
      '-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=12', host, remoteCommand,
    ], { stdio: ['pipe', 'pipe', 'pipe'] })
    // Decode both streams incrementally so a multibyte title or message split
    // across stdout chunks is not replaced with U+FFFD before JSON parsing.
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    const finish = (value: ManagedControlResponse<Result>): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      resolve(value)
    }
    const onAbort = (): void => {
      terminateRelayChild(child)
      finish(helperFailure('CONNECT_CANCELLED', 'collaboration operation was cancelled'))
    }
    const timer = setTimeout(() => {
      terminateRelayChild(child)
      finish(helperFailure('SSH_TIMEOUT', `SSH relay to "${host}" did not complete in time`))
    }, timeoutMs)
    timer.unref()
    signal.addEventListener('abort', onAbort, { once: true })
    child.stdout.on('data', (chunk: string | Buffer) => {
      if (settled) return
      if (stdout.length < 262144) {
        const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
        stdout += text.slice(0, 262144 - stdout.length)
      }
      const newline = stdout.indexOf('\n')
      if (newline < 0) return
      try {
        const parsed = JSON.parse(stdout.slice(0, newline)) as unknown
        if (parsed !== null && typeof parsed === 'object' && (parsed as { ok?: unknown }).ok === true
          && 'result' in parsed) {
          finish({ ok: true, result: (parsed as { result: Result }).result })
          terminateRelayChild(child)
          return
        }
        if (parsed !== null && typeof parsed === 'object' && (parsed as { ok?: unknown }).ok === false) {
          const error = (parsed as { error?: { code?: unknown; message?: unknown } }).error
          if (typeof error?.code === 'string' && typeof error.message === 'string') {
            finish({ ok: false, error: { code: error.code, message: sanitizeMessage(error.message) } })
            terminateRelayChild(child)
          }
        }
      } catch {
        // A later chunk or the close handler will report malformed output.
      }
    })
    child.stderr.on('data', (chunk: string | Buffer) => {
      if (stderr.length < 8192) {
        const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
        stderr += text.slice(0, 8192 - stderr.length)
      }
    })
    child.once('error', () => {
      finish(helperFailure('SSH_UNAVAILABLE', `could not start SSH to "${host}"`))
    })
    child.once('close', (code) => {
      if (settled) return
      const text = stdout.trim()
      if (text.length > 0) {
        try {
          const parsed = JSON.parse(text) as unknown
          if (parsed !== null && typeof parsed === 'object' && (parsed as { ok?: unknown }).ok === true
            && 'result' in parsed) {
            finish({ ok: true, result: (parsed as { result: Result }).result })
            return
          }
          if (parsed !== null && typeof parsed === 'object' && (parsed as { ok?: unknown }).ok === false) {
            const error = (parsed as { error?: { code?: unknown; message?: unknown } }).error
            if (typeof error?.code === 'string' && typeof error.message === 'string') {
              finish({ ok: false, error: { code: error.code, message: sanitizeMessage(error.message) } })
              return
            }
          }
        } catch {
          // Invalid remote output is reported without echoing any payload.
        }
      }
      const detail = sanitizeMessage(stderr).slice(0, 200)
      finish(helperFailure(
        'SSH_RELAY_FAILED',
        detail.length === 0
          ? `SSH relay to "${host}" failed (exit ${String(code)})`
          : `SSH relay to "${host}" failed (exit ${String(code)}): ${detail}`,
      ))
    })
    child.stdin.once('error', () => {
      // The close/error handlers report the failure.
    })
    child.stdin.end()
  })
}

/**
 * Relay one invite to a peer through existing OpenSSH trust.
 * @param host - existing SSH alias or user@host.
 * @param invite - pairing request.
 * @param signal - caller cancellation.
 * @param options - test timing/command overrides.
 */
export function relayInvite(
  host: string,
  invite: ManagedInviteRequest,
  signal: AbortSignal,
  options: ManagedSshOptions = {},
): Promise<ManagedControlResponse<ManagedInviteResult>> {
  return relayRequest<ManagedInviteResult>(host, { action: 'invite', invite }, signal, options)
}

/**
 * Ask a paired plugin to revoke one generic Session link over the same trusted SSH path.
 * @param host - existing SSH alias or user@host.
 * @param remove - authenticated local control request.
 * @param signal - caller cancellation.
 * @param options - test timing/command overrides.
 */
export function relayRemove(
  host: string,
  remove: ManagedRemoveRequest,
  signal: AbortSignal,
  options: ManagedSshOptions = {},
): Promise<ManagedControlResponse<ManagedRemoveResult>> {
  return relayRequest<ManagedRemoveResult>(host, { action: 'remove', remove }, signal, options)
}

/**
 * Relay one restricted Session-control action through existing OpenSSH trust.
 * The request never contains an initial prompt body or a plugin secret.
 * @param host - existing SSH alias or user@host.
 * @param request - inspect, rename, or target-side create action.
 * @param signal - caller cancellation.
 * @param options - test timing/command overrides.
 * @returns validated structured result from the remote plugin.
 */
export function relaySessionControl<Result>(
  host: string,
  request: RemoteSessionControlRequest,
  signal: AbortSignal,
  options: ManagedSshOptions = {},
): Promise<ManagedControlResponse<Result>> {
  return relayRequest<Result>(host, request, signal, options)
}
