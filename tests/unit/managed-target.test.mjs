import test from 'node:test'
import assert from 'node:assert/strict'
import { chmod, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { resolveConfig } from '../../lib/config.js'
import { ManagedCollaboration } from '../../lib/managed/service.js'
import { relayInvite } from '../../lib/managed/remote.js'
import { memoryLogger, waitFor, withTempDir } from '../helpers/common.mjs'

function serviceFor({ sessions, titles = [], archived = [] }) {
  const ctx = {
    sessionQuery: {
      async listSessions() { return sessions },
      async readTitleSnapshots(ids) {
        return ids.map((id) => {
          const match = titles.find(item => item.session.id === id)
          return match === undefined
            ? { status: 'rejected', reason: new Error('title unavailable') }
            : { status: 'fulfilled', value: { session: match.session, title: { title: match.title } } }
        })
      },
    },
    workspaceRegistry: { archivedSessionIds: archived },
  }
  return new ManagedCollaboration({
    ctx,
    stateDir: '/unused-for-target-resolution',
    baseConfig: resolveConfig({}),
    logger: memoryLogger().logger,
  })
}

test('managed target resolution accepts exact ids, exact unique titles, and prefers an id match', async () => {
  const titleSession = { id: 'title-session', origin: undefined }
  const service = serviceFor({
    sessions: [
      { header: { id: 'exact-title-alias', origin: undefined } },
      { header: titleSession },
      { header: { id: 'other-session', origin: 'side' } },
    ],
    titles: [
      { session: titleSession, title: 'Build verification' },
      { session: { id: 'exact-title-alias' }, title: 'Something else' },
    ],
  })
  assert.equal(await service.resolveTargetSession('title-session'), 'title-session')
  assert.equal(await service.resolveTargetSession('Build verification'), 'title-session')
  assert.equal(await service.resolveTargetSession(' exact-title-alias '), 'exact-title-alias')
})

test('managed target resolution rejects missing, ambiguous, subagent, and archived Sessions', async () => {
  const archived = { id: 'archived-session', origin: undefined }
  const service = serviceFor({
    sessions: [
      { header: { id: 'first-dup', origin: undefined } },
      { header: { id: 'second-dup', origin: undefined } },
      { header: archived },
      { header: { id: 'child-agent', origin: 'subagent' } },
    ],
    titles: [
      { session: { id: 'first-dup' }, title: 'Duplicate title' },
      { session: { id: 'second-dup' }, title: 'Duplicate title' },
      { session: archived, title: 'Archived title' },
    ],
    archived: ['archived-session'],
  })
  await assert.rejects(() => service.resolveTargetSession('missing'), error => error.code === 'TARGET_NOT_FOUND')
  await assert.rejects(() => service.resolveTargetSession('Duplicate title'), error => error.code === 'TARGET_AMBIGUOUS')
  await assert.rejects(() => service.resolveTargetSession('archived-session'), error => error.code === 'TARGET_ARCHIVED')
  await assert.rejects(() => service.resolveTargetSession('Archived title'), error => error.code === 'TARGET_ARCHIVED')
  await assert.rejects(() => service.resolveTargetSession('child-agent'), error => error.code === 'TARGET_SUBAGENT')
})

test('SSH relay rejects unsafe targets before spawning', async () => {
  const result = await relayInvite('-oProxyCommand=bad', {
    action: 'invite',
    linkId: 'lnk-relay',
    requesterNodeId: 'rc-0000000000000001',
    requesterSessionId: 'local-session',
    targetSession: 'remote-session',
    allowResume: true,
  }, new AbortController().signal)
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'INVALID_SSH_HOST')
})

test('cancelled SSH relay escalates to SIGKILL when its child ignores SIGTERM', {
  skip: process.platform === 'win32' ? 'POSIX executable shim used for signal test' : false,
  timeout: 10_000,
}, async () => {
  await withTempDir('dsh-review-relay-cancel-', async (directory) => {
    const pidFile = join(directory, 'relay.pid')
    const command = join(directory, 'stubborn-ssh.mjs')
    await writeFile(command, [
      '#!/usr/bin/env node',
      "import { writeFileSync } from 'node:fs'",
      "process.on('SIGTERM', () => {})",
      `writeFileSync(${JSON.stringify(pidFile)}, String(process.pid))`,
      'setInterval(() => {}, 1000)',
      '',
    ].join('\n'), 'utf8')
    await chmod(command, 0o755)
    const controller = new AbortController()
    const pending = relayInvite('managed-test-host', {
          action: 'invite',
          linkId: 'lnk-relay-cancel',
          requesterNodeId: 'rc-0000000000000001',
          requesterSessionId: 'local-session',
          targetSession: 'remote-session',
      allowResume: true,
    }, controller.signal, { command, timeoutMs: 10_000 })
    let pid
    try {
      await waitFor(async () => {
        pid = Number(await readFile(pidFile, 'utf8'))
        return Number.isInteger(pid) && pid > 0
      })
      controller.abort()
      const result = await pending
      assert.equal(result.ok, false)
      assert.equal(result.error.code, 'CONNECT_CANCELLED')
      await waitFor(() => {
        try {
          process.kill(pid, 0)
          return false
        } catch (error) {
          return error instanceof Error && 'code' in error && error.code === 'ESRCH'
        }
      }, { timeoutMs: 4000, intervalMs: 50 })
    } finally {
      if (Number.isInteger(pid) && pid > 0) {
        try { process.kill(pid, 'SIGKILL') } catch { /* already gone */ }
      }
    }
  })
})
