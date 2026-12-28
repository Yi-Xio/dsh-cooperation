import test from 'node:test'
import assert from 'node:assert/strict'
import { chmod, readFile, writeFile } from 'node:fs/promises'
import { connect } from 'node:net'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ManagedTunnelManager } from '../../lib/managed/tunnel.js'
import { assertPortAvailable, getFreePort, memoryLogger, waitFor, withTempDir } from '../helpers/common.mjs'

const helperSource = resolve(fileURLToPath(new URL('../helpers/fake-ssh-supervisor.mjs', import.meta.url)))

function portAccepts(port) {
  return new Promise((resolveConnect) => {
    const socket = connect({ host: '127.0.0.1', port })
    socket.once('connect', () => {
      socket.destroy()
      resolveConnect(true)
    })
    socket.once('error', () => resolveConnect(false))
  })
}

function processGone(pid) {
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return error && typeof error === 'object' && error.code === 'ESRCH'
  }
}

async function readStartedPid(pidFile) {
  let pid
  await waitFor(async () => {
    pid = Number(await readFile(pidFile, 'utf8').catch(() => ''))
    return Number.isInteger(pid) && pid > 0
  }, { timeoutMs: 4000, intervalMs: 25 })
  return pid
}

test('managed tunnel starts, restarts after an unexpected child death, and stops without residue', {
  skip: process.platform === 'win32' ? 'POSIX executable shim used only for this supervisor unit test' : false,
  timeout: 15_000,
}, async (t) => {
  await withTempDir('dsh-review-managed-tunnel-', async (directory) => {
    const pidFile = join(directory, 'child.pid')
    const command = join(directory, 'ssh-shim')
    await writeFile(command, (await readFile(helperSource, 'utf8')).replace('__PID_FILE__', pidFile), 'utf8')
    await chmod(command, 0o755)
    const ports = []
    while (ports.length < 4) {
      const candidate = await getFreePort()
      if (!ports.includes(candidate)) ports.push(candidate)
    }
    const [localListenerPort, localForwardPort, remoteListenerPort, remoteForwardPort] = ports
    const { messages, logger } = memoryLogger()
    const manager = new ManagedTunnelManager(logger)
    t.after(async () => {
      await manager.stop().catch(() => {})
      if (await readFile(pidFile, 'utf8').catch(() => '')) {
        const pid = Number(await readFile(pidFile, 'utf8').catch(() => '0'))
        if (Number.isInteger(pid) && pid > 0) {
          try { process.kill(pid, 'SIGKILL') } catch { /* already gone */ }
        }
      }
    })
    await manager.ensure({
      peerId: 'rc-0000000000000001',
      host: 'test-ssh-alias',
      localListenerPort,
      localForwardPort,
      remoteListenerPort,
      remoteForwardPort,
      command,
      readyTimeoutMs: 4000,
    })
    // Readiness probes only the local forward port; the shim writes its pid
    // after both test listeners bind, which can finish just after ensure().
    const firstPid = await readStartedPid(pidFile)
    assert.ok(Number.isInteger(firstPid) && firstPid > 0)
    assert.equal(await portAccepts(localForwardPort), true)
    assert.equal(await portAccepts(remoteForwardPort), true)
    assert.deepEqual(messages, [])

    process.kill(firstPid, 'SIGKILL')
    await waitFor(async () => {
      try {
        const next = Number(await readFile(pidFile, 'utf8'))
        return next !== firstPid && await portAccepts(localForwardPort)
      } catch {
        return false
      }
    }, { timeoutMs: 5000, intervalMs: 50 })
    const secondPid = Number(await readFile(pidFile, 'utf8'))
    assert.notEqual(secondPid, firstPid)
    assert.equal(processGone(firstPid), true)
    assert.equal(messages.some(line => line.includes('retrying')), true)
    assert.equal(messages.some(line => line.includes('token')), false)

    await manager.stop()
    await waitFor(() => processGone(secondPid), { timeoutMs: 4000, intervalMs: 50 })
    await assertPortAvailable('127.0.0.1', localForwardPort)
    await assertPortAvailable('127.0.0.1', remoteForwardPort)
    await new Promise(resolveDelay => setTimeout(resolveDelay, 700))
    assert.equal(processGone(secondPid), true, 'stopped manager must not restart its child')
  })
})

test('managed tunnel stop reaps an SSH child that ignores SIGTERM before killing its guard', {
  skip: process.platform === 'win32' ? 'POSIX executable shim used only for this supervisor unit test' : false,
  timeout: 15_000,
}, async () => {
  await withTempDir('dsh-review-managed-stubborn-', async (directory) => {
    const pidFile = join(directory, 'child.pid')
    const command = join(directory, 'ssh-shim')
    await writeFile(command, (await readFile(helperSource, 'utf8'))
      .replace('__PID_FILE__', pidFile)
      .replace('__IGNORE_SIGTERM__', '1'), 'utf8')
    await chmod(command, 0o755)
    const ports = []
    while (ports.length < 4) {
      const candidate = await getFreePort()
      if (!ports.includes(candidate)) ports.push(candidate)
    }
    const [localListenerPort, localForwardPort, remoteListenerPort, remoteForwardPort] = ports
    const manager = new ManagedTunnelManager(memoryLogger().logger)
    let childPid
    try {
      await manager.ensure({
        peerId: 'rc-0000000000000002',
        host: 'test-ssh-alias',
        localListenerPort,
        localForwardPort,
        remoteListenerPort,
        remoteForwardPort,
        command,
        readyTimeoutMs: 4000,
      })
      childPid = await readStartedPid(pidFile)
      assert.ok(Number.isInteger(childPid) && childPid > 0)
      assert.equal(await portAccepts(localForwardPort), true)
      const started = Date.now()
      await manager.stop()
      await waitFor(() => processGone(childPid), { timeoutMs: 4000, intervalMs: 50 })
      assert.ok(Date.now() - started >= 1000, 'guard must get time to escalate to SIGKILL')
      await assertPortAvailable('127.0.0.1', localForwardPort)
      await assertPortAvailable('127.0.0.1', remoteForwardPort)
    } finally {
      await manager.stop().catch(() => {})
      if (Number.isInteger(childPid) && childPid > 0) {
        try { process.kill(childPid, 'SIGKILL') } catch { /* already gone */ }
      }
    }
  })
})
