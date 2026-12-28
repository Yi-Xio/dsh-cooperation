import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmod, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { ManagedInstanceLock } from '../../lib/managed/lock.js'
import { defaultLocatorDir, publishLocator, withdrawLocator } from '../../lib/managed/locator.js'
import { run as runRemoteHelper } from '../../lib/managed/remote-helper.js'
import { ManagedTunnelManager } from '../../lib/managed/tunnel.js'
import { assertPortAvailable, getFreePort, memoryLogger, waitFor, withTempDir } from '../helpers/common.mjs'

const supervisorSource = resolve(fileURLToPath(new URL('../helpers/fake-ssh-supervisor.mjs', import.meta.url)))
const tunnelModule = pathToFileURL(resolve(fileURLToPath(new URL('../../lib/managed/tunnel.js', import.meta.url)))).href

function processGone(pid) {
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return error && typeof error === 'object' && error.code === 'ESRCH'
  }
}

test('managed instance lock is exclusive, releases on demand, and reclaims a dead owner lock', async () => {
  await withTempDir('dsh-review-managed-lock-', async (directory) => {
    const first = await ManagedInstanceLock.acquire(directory)
    await assert.rejects(() => ManagedInstanceLock.acquire(directory), /already in use by process/)
    await first.release()
    const second = await ManagedInstanceLock.acquire(directory)
    await second.release()
    const lockDir = join(directory, 'instance.lock')
    await mkdir(lockDir, { mode: 0o700 })
    await writeFile(join(lockDir, 'owner.json'), JSON.stringify({
      version: 1, pid: 2147483647, token: 'stale-owner', startedAt: '2000-01-01T00:00:00.000Z',
    }), { mode: 0o600 })
    const reclaimed = await ManagedInstanceLock.acquire(directory)
    const owner = JSON.parse(await readFile(join(lockDir, 'owner.json'), 'utf8'))
    assert.equal(owner.pid, process.pid)
    assert.notEqual(owner.token, 'stale-owner')
    if (process.platform !== 'win32') {
      assert.equal((await stat(join(lockDir, 'owner.json'))).mode & 0o777, 0o600)
    }
    await reclaimed.release()
    await assert.rejects(() => readFile(join(lockDir, 'owner.json')), /ENOENT/)
  })
})

test('stale-lock recovery rechecks the live owner inside the reclaim gate', async () => {
  await withTempDir('dsh-review-managed-lock-race-', async (directory) => {
    const lockDir = join(directory, 'instance.lock')
    await mkdir(lockDir, { mode: 0o700 })
    await writeFile(join(lockDir, 'owner.json'), JSON.stringify({
      version: 1, pid: 2147483647, token: 'stale-owner', startedAt: '2000-01-01T00:00:00.000Z',
    }), { mode: 0o600 })
    let observedResolve
    const observed = new Promise((resolveObserved) => { observedResolve = resolveObserved })
    let releaseResolve
    const release = new Promise((resolveRelease) => { releaseResolve = resolveRelease })
    let paused = true
    const pausedReclaimer = ManagedInstanceLock.acquire(directory, {
      async beforeReclaim() {
        if (!paused) return
        paused = false
        observedResolve()
        await release
      },
    })
    await observed
    const second = await ManagedInstanceLock.acquire(directory)
    const ownerBefore = JSON.parse(await readFile(join(lockDir, 'owner.json'), 'utf8'))
    assert.equal(ownerBefore.pid, process.pid)
    assert.notEqual(ownerBefore.token, 'stale-owner')
    releaseResolve()
    await assert.rejects(() => pausedReclaimer, /already in use by process/)
    const ownerAfter = JSON.parse(await readFile(join(lockDir, 'owner.json'), 'utf8'))
    assert.deepEqual(ownerAfter, ownerBefore)
    await second.release()
  })
})

test('incomplete or unreadable instance locks fail closed without deleting the owner directory', async () => {
  await withTempDir('dsh-review-managed-lock-closed-', async (directory) => {
    const lockDir = join(directory, 'instance.lock')
    await mkdir(lockDir, { mode: 0o700 })
    await assert.rejects(
      () => ManagedInstanceLock.acquire(directory),
      /incomplete or unreadable instance lock.*remove .*instance\.lock.*manually/,
    )
    assert.ok((await stat(lockDir)).isDirectory())
    assert.equal(await readFile(join(lockDir, 'owner.json'), 'utf8').catch(() => undefined), undefined)

    await writeFile(join(lockDir, 'owner.json'), JSON.stringify({
      version: 1, pid: process.pid, token: 'other-live-owner', startedAt: '2000-01-01T00:00:00.000Z',
    }), { mode: 0o600 })
    await assert.rejects(() => ManagedInstanceLock.acquire(directory), /already in use by process/)
    await writeFile(join(lockDir, 'owner.json'), JSON.stringify({
      version: 1, pid: 2147483647, token: 'stale-owner', startedAt: '2000-01-01T00:00:00.000Z',
    }), { mode: 0o600 })
    const recovered = await ManagedInstanceLock.acquire(directory)
    await recovered.release()
  })
})

test('simultaneous contenders yield one owner and a stuck reclaim gate fails closed', async () => {
  await withTempDir('dsh-review-managed-lock-contend-', async (directory) => {
    for (let round = 0; round < 6; round += 1) {
      const lockDir = join(directory, 'instance.lock')
      await mkdir(lockDir, { mode: 0o700 })
      await writeFile(join(lockDir, 'owner.json'), JSON.stringify({
        version: 1, pid: 2147483647, token: `stale-owner-${round}`, startedAt: '2000-01-01T00:00:00.000Z',
      }), { mode: 0o600 })
      const settled = await Promise.allSettled(
        Array.from({ length: 8 }, () => ManagedInstanceLock.acquire(directory)),
      )
      const winners = settled.filter(result => result.status === 'fulfilled')
      assert.equal(winners.length, 1, `round ${round} must have exactly one lock owner`)
      const owner = JSON.parse(await readFile(join(lockDir, 'owner.json'), 'utf8'))
      assert.equal(owner.pid, process.pid)
      await winners[0].value.release()
      await rm(join(directory, 'instance.lock.reclaim'), { recursive: true, force: true })
    }

    const lockDir = join(directory, 'instance.lock')
    const gateDir = join(directory, 'instance.lock.reclaim')
    await mkdir(lockDir, { mode: 0o700 })
    await writeFile(join(lockDir, 'owner.json'), JSON.stringify({
      version: 1, pid: 2147483647, token: 'stale-with-gate', startedAt: '2000-01-01T00:00:00.000Z',
    }), { mode: 0o600 })
    await mkdir(gateDir, { mode: 0o700 })
    const started = Date.now()
    await assert.rejects(() => ManagedInstanceLock.acquire(directory), /recovery is busy or was interrupted/)
    assert.ok(Date.now() - started >= 900)
    assert.ok((await stat(lockDir)).isDirectory())
    assert.ok((await stat(gateDir)).isDirectory())
    assert.equal(
      JSON.parse(await readFile(join(lockDir, 'owner.json'), 'utf8')).token,
      'stale-with-gate',
    )
    await rm(gateDir, { recursive: true, force: true })
    const recovered = await ManagedInstanceLock.acquire(directory)
    await recovered.release()
  })
})

test('default locator lives under the effective DSH home state category', async () => {
  await withTempDir('dsh-review-locator-default-', async (root) => {
    const home = join(root, 'custom-dsh-home')
    const previous = process.env.DSH_HOME
    process.env.DSH_HOME = home
    try {
      assert.equal(defaultLocatorDir(), join(home, 'state', 'dsh-cooperation'))
    } finally {
      if (previous === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previous
    }
  })
})

test('published locator lets the remote helper find a non-default private state directory without credentials in the locator', async () => {
  await withTempDir('dsh-review-managed-locator-', async (root) => {
    const stateDir = join(root, 'custom-home', 'private-state')
    const locatorDir = join(root, 'home', 'state', 'dsh-cooperation')
    await mkdir(stateDir, { recursive: true, mode: 0o700 })
    const closedPort = await getFreePort()
    const controlSecret = 'c'.repeat(48)
    await writeFile(join(stateDir, 'managed.json'), JSON.stringify({
      version: 2, nodeId: 'rc-1111111111111111', controlSecret,
      listenerPort: await getFreePort(), controlPort: closedPort, links: [], peers: {},
    }), { mode: 0o600 })
    await publishLocator(locatorDir, stateDir)
    const locatorRaw = await readFile(join(locatorDir, 'locator.json'), 'utf8')
    assert.deepEqual(JSON.parse(locatorRaw), { version: 1, stateDir })
    assert.equal(locatorRaw.includes(controlSecret), false)
    if (process.platform !== 'win32') {
      assert.equal((await stat(join(locatorDir, 'locator.json'))).mode & 0o777, 0o600)
    }
    const result = await runRemoteHelper({
      action: 'invite', locatorDir,
      invite: {
        action: 'invite', linkId: 'lnk-locator', requesterNodeId: 'rc-2222222222222222',
        requesterSessionId: 'requester-session', targetSession: 'target-session',
        allowResume: true,
      },
    })
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'REMOTE_PLUGIN_UNAVAILABLE')
    assert.equal(JSON.stringify(result).includes(controlSecret), false)
    await withdrawLocator(locatorDir, stateDir)
    await assert.rejects(() => readFile(join(locatorDir, 'locator.json')), /ENOENT/)
  })
})

test('remote helper reads only the state locator and rejects missing, legacy, or invalid discovery', async () => {
  await withTempDir('dsh-review-managed-strict-locator-', async (root) => {
    const home = join(root, 'home')
    const stateDir = join(home, 'data', 'dsh-cooperation')
    const locatorDir = join(home, 'state', 'dsh-cooperation')
    const legacyLocatorDir = join(home, 'dsh-cooperation')
    await mkdir(stateDir, { recursive: true, mode: 0o700 })
    const controlSecret = 'c'.repeat(48)
    await writeFile(join(stateDir, 'managed.json'), JSON.stringify({
      version: 2, nodeId: 'rc-1111111111111111', controlSecret,
      listenerPort: await getFreePort(), controlPort: await getFreePort(), links: [], peers: {},
    }), { mode: 0o600 })
    const invite = {
      action: 'invite',
      linkId: 'lnk-strict-discovery',
      requesterNodeId: 'rc-2222222222222222',
      requesterSessionId: 'requester-session',
      targetSession: 'target-session',
      allowResume: true,
    }
    await publishLocator(legacyLocatorDir, stateDir)
    const previous = process.env.DSH_HOME
    process.env.DSH_HOME = home
    try {
      const legacyOnly = await runRemoteHelper({ action: 'invite', invite })
      assert.equal(legacyOnly.ok, false)
      assert.equal(legacyOnly.error.code, 'REMOTE_PLUGIN_NOT_READY')

      await publishLocator(locatorDir, stateDir)
      const discovered = await runRemoteHelper({ action: 'invite', invite })
      assert.equal(discovered.ok, false)
      assert.equal(discovered.error.code, 'REMOTE_PLUGIN_UNAVAILABLE')

      await writeFile(join(locatorDir, 'locator.json'), JSON.stringify({ version: 2, stateDir }), { mode: 0o600 })
      const invalid = await runRemoteHelper({ action: 'invite', invite })
      assert.equal(invalid.ok, false)
      assert.equal(invalid.error.code, 'REMOTE_PLUGIN_NOT_READY')
    } finally {
      if (previous === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previous
    }
  })
})

test('SSH guard terminates its real tunnel child when the owning host is abruptly killed', {
  skip: process.platform === 'win32' ? 'POSIX shim used for process termination test' : false,
  timeout: 20_000,
}, async () => {
  await withTempDir('dsh-review-managed-orphan-', async (root) => {
    const pidFile = join(root, 'child.pid')
    const command = join(root, 'ssh-shim')
    await writeFile(command, (await readFile(supervisorSource, 'utf8')).replace('__PID_FILE__', pidFile), 'utf8')
    await chmod(command, 0o755)
    const ports = []
    while (ports.length < 4) {
      const candidate = await getFreePort()
      if (!ports.includes(candidate)) ports.push(candidate)
    }
    const parentPath = join(root, 'owner.mjs')
    await writeFile(parentPath, [
      `import { ManagedTunnelManager } from ${JSON.stringify(tunnelModule)}`,
      `const manager = new ManagedTunnelManager({ info() {}, warn() {}, error() {} })`,
      `await manager.ensure(${JSON.stringify({
        peerId: 'rc-0000000000000001', host: 'orphan-test', localListenerPort: ports[0],
        localForwardPort: ports[1], remoteListenerPort: ports[2], remoteForwardPort: ports[3],
        command, readyTimeoutMs: 4000,
      })})`,
      "process.stdout.write('ready\\n')",
      'await new Promise(() => {})',
      '',
    ].join('\n'), 'utf8')
    const parent = spawn(process.execPath, [parentPath], { stdio: ['ignore', 'pipe', 'ignore'] })
    let tunnelPid
    try {
      await waitFor(async () => {
        try {
          tunnelPid = Number(await readFile(pidFile, 'utf8'))
          return Number.isInteger(tunnelPid) && tunnelPid > 0
        } catch { return false }
      }, { timeoutMs: 8000, intervalMs: 50 })
      assert.equal(parent.exitCode, null)
      assert.equal(await processGone(tunnelPid), false)
      parent.kill('SIGKILL')
      await new Promise(resolveExit => parent.once('exit', resolveExit))
      await waitFor(() => processGone(tunnelPid), { timeoutMs: 7000, intervalMs: 50 })
      await assertPortAvailable('127.0.0.1', ports[1])
      await assertPortAvailable('127.0.0.1', ports[3])
    } finally {
      if (parent.exitCode === null) parent.kill('SIGKILL')
      if (Number.isInteger(tunnelPid) && tunnelPid > 0) {
        try { process.kill(tunnelPid, 'SIGKILL') } catch { /* already guarded */ }
      }
    }
  })
})
