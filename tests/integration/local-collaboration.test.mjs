import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { waitFor } from '../helpers/common.mjs'

const execFileAsync = promisify(execFile)
const packageRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)))
const helperRoot = resolve(fileURLToPath(new URL('../helpers/local-collaboration-bundle', import.meta.url)))
const dshBin = process.env.DSH_TEST_BIN ?? 'dsh'
const versionProbe = spawnSync(dshBin, ['--version'], { encoding: 'utf8' })
const skipReason = versionProbe.status === 0 ? false : 'DSH CLI is not available'

function delay(ms) {
  return new Promise(resolveDelay => setTimeout(resolveDelay, ms))
}

async function stopChild(child, exitPromise) {
  if (child.exitCode !== null || child.signalCode !== null) return
  child.kill('SIGTERM')
  await Promise.race([exitPromise, delay(5000)])
  if (child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL')
    await Promise.race([exitPromise, delay(2000)])
  }
}

test('isolated local DSH host completes two ordinary Sessions through built-in session_send_message', {
  skip: skipReason,
  timeout: 60_000,
}, async (t) => {
  const tempHome = await mkdtemp(join(tmpdir(), 'dsh-review-collab-local-'))
  const workDir = join(tempHome, 'work')
  await mkdir(workDir, { recursive: true })
  const runId = randomBytes(6).toString('hex')
  const reviewerSessionId = `rc-local-reviewer-${runId}`
  const implementerSessionId = `rc-local-implementer-${runId}`
  const markers = {
    instruction: `LOCAL_INSTRUCTION_${runId}`,
    handoff: `LOCAL_HANDOFF_${runId}`,
    acceptance: `LOCAL_ACCEPTANCE_${runId}`,
  }
  const texts = {
    instruction: `Reviewer instruction ${markers.instruction}: implement this unit and report evidence.`,
    handoff: `Implementer handoff ${markers.handoff}: the unit result and evidence are ready for review.`,
    acceptance: `Reviewer acceptance ${markers.acceptance}: the handoff is accepted; do not start another unit.`,
  }
  const configPath = join(tempHome, 'local-acceptance.json')
  const statusPath = join(tempHome, 'local-acceptance-status.json')
  await writeFile(configPath, JSON.stringify({
    reviewerSessionId,
    implementerSessionId,
    statusPath,
    texts,
    markers,
  }, null, 2))

  let child
  let exitPromise
  t.after(async () => {
    if (child !== undefined) await stopChild(child, exitPromise)
    await rm(tempHome, { recursive: true, force: true })
  })

  const env = { ...process.env, DSH_HOME: tempHome, DSH_REVIEW_COLLAB_TEST_LOCATOR_DIR: join(tempHome, 'locator') }
  delete env.DSH_PROFILE
  delete env.DSH_PROFILE_DIR
  delete env.DSH_WEB_URL
  const commandOptions = { env, cwd: packageRoot, maxBuffer: 16 * 1024 * 1024 }
  await execFileAsync(
    dshBin,
    ['--profile', 'local-collab-test', '--from-default-profile', 'web', '--dump-config'],
    commandOptions,
  )
  await execFileAsync(
    dshBin,
    ['plugin', '--profile', 'local-collab-test', 'add', packageRoot, '--ignore-scripts'],
    commandOptions,
  )
  await execFileAsync(
    dshBin,
    ['plugin', '--profile', 'local-collab-test', 'add', helperRoot, '--ignore-scripts'],
    commandOptions,
  )
  await writeFile(
    join(tempHome, 'profiles', 'local-collab-test', 'cordis.patch.yml'),
    '- id: tool-session-control\n  disabled: false\n',
    'utf8',
  )

  child = spawn(
    dshBin,
    ['--profile', 'local-collab-test', '--host', '127.0.0.1', '--port', '0', '--no-open'],
    {
      env: { ...env, REVIEW_LOCAL_ACCEPTANCE_CONFIG: configPath },
      cwd: workDir,
      // The Web startup line may include a temporary authentication token; never echo it.
      stdio: 'ignore',
    },
  )
  exitPromise = new Promise(resolveExit => child.once('exit', resolveExit))

  let status = null
  await waitFor(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return true
    try {
      status = JSON.parse(await readFile(statusPath, 'utf8'))
      return status.done === true || status.error !== null
    } catch {
      return false
    }
  }, { timeoutMs: 45_000, intervalMs: 100 })
  assert.ok(status !== null, `isolated local DSH host produced no acceptance status (exit ${String(child.exitCode)})`)
  assert.equal(status.error, null, `local collaboration driver error: ${String(status.error)}`)
  assert.equal(status.done, true, 'two-Session local collaboration flow must complete')
  assert.equal(status.sessionSendMessageVisible, true, 'built-in session_send_message must be visible after explicit enable')
  assert.equal(status.skillVisible, true, 'collaboration skill must remain visible')
  assert.equal(status.skillBodyVisible, true, 'collaboration skill body must describe the local path')

  const { reviewer, implementer } = status
  assert.equal(reviewer.sessionId, reviewerSessionId)
  assert.equal(implementer.sessionId, implementerSessionId)
  assert.notEqual(reviewer.origin, 'subagent')
  assert.notEqual(implementer.origin, 'subagent')
  assert.equal(implementer.firstCallHadInstruction, true, 'idle implementer must be woken by the reviewer message')
  assert.ok(reviewer.modelCalls >= 4, `reviewer model calls: ${reviewer.modelCalls}`)
  assert.ok(implementer.modelCalls >= 3, `implementer model calls: ${implementer.modelCalls}`)
  assert.equal(reviewer.sentInstruction, true)
  assert.equal(reviewer.handoffObserved, true)
  assert.equal(reviewer.sentAcceptance, true)
  assert.equal(reviewer.completed, true)
  assert.equal(implementer.instructionObserved, true)
  assert.equal(implementer.sentHandoff, true)
  assert.equal(implementer.acceptanceObserved, true)
  assert.equal(implementer.completed, true)

  assert.equal(reviewer.toolResultIds.length, 2, 'reviewer sends exactly instruction and acceptance')
  assert.equal(implementer.toolResultIds.length, 1, 'implementer sends exactly one handoff')
  for (const receipt of [reviewer.instructionReceipt, reviewer.acceptanceReceipt, implementer.handoffReceipt]) {
    assert.equal(typeof receipt, 'string')
    assert.ok(receipt.length > 0)
  }
  assert.notEqual(reviewer.instructionReceipt, reviewer.acceptanceReceipt)

  const reviewHandoff = reviewer.inbound[markers.handoff]
  assert.ok(reviewHandoff !== undefined, 'reviewer must receive the implementer handoff')
  assert.equal(reviewHandoff.senderPrefixOk, true)
  assert.equal(reviewHandoff.sourceKind, 'agent-message')
  assert.equal(reviewHandoff.senderSessionIdOk, true)
  assert.ok(reviewHandoff.text.includes(texts.handoff))
  assert.equal(Object.keys(reviewer.inbound).length, 1)

  const implInstruction = implementer.inbound[markers.instruction]
  assert.ok(implInstruction !== undefined, 'implementer must receive the reviewer instruction')
  assert.equal(implInstruction.senderPrefixOk, true)
  assert.equal(implInstruction.sourceKind, 'agent-message')
  assert.equal(implInstruction.senderSessionIdOk, true)
  assert.ok(implInstruction.text.includes(texts.instruction))
  const implAcceptance = implementer.inbound[markers.acceptance]
  assert.ok(implAcceptance !== undefined, 'implementer must receive the reviewer acceptance')
  assert.equal(implAcceptance.senderPrefixOk, true)
  assert.equal(implAcceptance.sourceKind, 'agent-message')
  assert.equal(implAcceptance.senderSessionIdOk, true)
  assert.ok(implAcceptance.text.includes(texts.acceptance))
  assert.equal(Object.keys(implementer.inbound).length, 2)

  await stopChild(child, exitPromise)
  assert.ok(child.exitCode !== null || child.signalCode !== null, 'isolated local DSH host must stop')
  await rm(tempHome, { recursive: true, force: true })
  assert.equal(existsSync(tempHome), false, 'isolated local acceptance temp directory must be removed')
})
