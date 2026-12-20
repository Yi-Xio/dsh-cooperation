import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { assertPortAvailable, waitFor } from '../helpers/common.mjs'

const execFileAsync = promisify(execFile)
const packageRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)))
const dshBin = process.env.DSH_TEST_BIN ?? 'dsh'
const versionProbe = spawnSync(dshBin, ['--version'], { encoding: 'utf8' })
const skipReason = versionProbe.status === 0 ? false : 'DSH CLI is not available'

const PROBE_SOURCE = `
import { writeFile } from 'node:fs/promises'

export const name = 'review-collab-probe'
export const inject = ['skills', 'tools']

export async function apply(ctx) {
  const reportPath = process.env.REVIEW_COLLAB_PROBE_REPORT
  const started = Date.now()
  let report = { ok: false, skills: [], tools: [], skillLoaded: false, error: null }
  while (Date.now() - started < 15000) {
    try {
      const skills = await ctx.skills.list({})
      const skillNames = skills.map(skill => skill.name)
      const toolNames = ctx.tools.getAll().map(tool => tool.name).sort()
      const skill = await ctx.skills.get('review-execution-collaboration')
      const skillLoaded = skill?.content.includes('session_remote_send') === true
      report = {
        ok: skillNames.includes('review-execution-collaboration')
          && toolNames.includes('session_remote_connect')
          && toolNames.includes('session_remote_send')
          && toolNames.includes('session_remote_retry')
          && toolNames.includes('session_remote_status')
          && toolNames.includes('session_remote_remove')
          && toolNames.includes('session_send_message')
          && skillLoaded,
        skills: skillNames,
        tools: toolNames,
        skillLoaded,
        error: null,
      }
      if (report.ok) break
    } catch (error) {
      report = { ...report, error: error instanceof Error ? error.message : 'unknown error' }
    }
    await new Promise(resolveDelay => setTimeout(resolveDelay, 100))
  }
  if (reportPath !== undefined) {
    await writeFile(reportPath, JSON.stringify(report, null, 2))
  }
}
`

const PROBE_PATCH = `- insert:
    - id: review-collab-probe
      name: dsh-review-collab-probe
      config: {}
`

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

function profilePatch({ stateDir }) {
  return `- id: dsh-cooperation
  config:
    stateDir: ${JSON.stringify(stateDir)}
- id: tool-session-control
  disabled: false
`
}

test('isolated DSH profile activates automatic generic Session messaging and skill, then releases its managed listener', {
  skip: skipReason,
  timeout: 60_000,
}, async (t) => {
  const tempHome = await mkdtemp(join(tmpdir(), 'dsh-review-collab-profile-'))
  let child
  let exitPromise
  t.after(async () => {
    if (child !== undefined) await stopChild(child, exitPromise)
    await rm(tempHome, { recursive: true, force: true })
  })

  const env = { ...process.env, DSH_HOME: tempHome }
  delete env.DSH_PROFILE
  delete env.DSH_PROFILE_DIR
  delete env.DSH_WEB_URL
  const commandOptions = { env, cwd: packageRoot, maxBuffer: 16 * 1024 * 1024 }

  await execFileAsync(
    dshBin,
    ['--profile', 'collab-test', '--from-default-profile', 'web', '--dump-config'],
    commandOptions,
  )
  await execFileAsync(
    dshBin,
    ['plugin', '--profile', 'collab-test', 'add', packageRoot, '--ignore-scripts'],
    commandOptions,
  )

  const probeDir = join(tempHome, 'probe-bundle')
  await mkdir(probeDir, { recursive: true })
  await writeFile(join(probeDir, 'package.json'), JSON.stringify({
    name: 'dsh-review-collab-probe',
    version: '0.0.0',
    private: true,
    type: 'module',
    exports: { '.': './index.js' },
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  }, null, 2))
  await writeFile(join(probeDir, 'cordis.patch.yml'), PROBE_PATCH)
  await writeFile(join(probeDir, 'index.js'), PROBE_SOURCE)
  await execFileAsync(
    dshBin,
    ['plugin', '--profile', 'collab-test', 'add', probeDir, '--ignore-scripts'],
    commandOptions,
  )

  const stateDir = join(tempHome, 'plugin-state')
  const locatorDir = join(tempHome, 'test-locator')
  const reportPath = join(tempHome, 'probe-report.json')
  const profilePatchPath = join(tempHome, 'profiles', 'collab-test', 'cordis.patch.yml')
  await writeFile(profilePatchPath, profilePatch({ stateDir }))

  child = spawn(
    dshBin,
    ['--profile', 'collab-test', '--host', '127.0.0.1', '--port', '0', '--no-open'],
    {
      env: {
        ...env,
        DSH_REVIEW_COLLAB_TEST_LOCATOR_DIR: locatorDir,
        REVIEW_COLLAB_PROBE_REPORT: reportPath,
      },
      cwd: packageRoot,
      // The Web startup line includes a temporary authentication token; never echo it.
      stdio: 'ignore',
    },
  )
  exitPromise = new Promise(resolveExit => child.once('exit', resolveExit))

  await waitFor(
    () => existsSync(reportPath) || child.exitCode !== null,
    { timeoutMs: 25_000, intervalMs: 100 },
  )
  if (!existsSync(reportPath)) {
    throw new Error(`isolated DSH exited before the activation probe completed (exit ${String(child.exitCode)})`)
  }
  const report = JSON.parse(await readFile(reportPath, 'utf8'))
  assert.equal(report.ok, true, 'the skill and five generic remote Session tools must be visible')
  assert.ok(report.skills.includes('review-execution-collaboration'))
  for (const name of ['session_remote_connect', 'session_remote_send', 'session_remote_retry', 'session_remote_status', 'session_remote_remove']) {
    assert.ok(report.tools.includes(name))
  }
  assert.ok(report.tools.includes('session_send_message'))
  assert.equal(report.skillLoaded, true, 'the registered skill body must load')
  const managed = JSON.parse(await readFile(join(stateDir, 'managed.json'), 'utf8'))
  const pluginPort = managed.listenerPort
  assert.equal(managed.version, 2)

  await stopChild(child, exitPromise)
  assert.ok(
    child.exitCode !== null || child.signalCode !== null,
    'the isolated DSH process must exit',
  )
  await assertPortAvailable('127.0.0.1', pluginPort)
})
