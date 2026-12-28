import test from 'node:test'
import assert from 'node:assert/strict'
import { chmod, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { resolveConfig } from '../../lib/config.js'
import { ManagedCollaboration } from '../../lib/managed/service.js'
import { relayInvite, relaySessionControl } from '../../lib/managed/remote.js'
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

test('cancellation while the packaged helper is being read never spawns the SSH relay', {
  skip: process.platform === 'win32' ? 'POSIX executable shim used for spawn detection' : false,
}, async () => {
  await withTempDir('dsh-review-relay-preflight-', async (directory) => {
    const marker = join(directory, 'relay-spawned')
    const command = join(directory, 'recording-ssh.mjs')
    await writeFile(command, [
      '#!/usr/bin/env node',
      "import { writeFileSync } from 'node:fs'",
      `writeFileSync(${JSON.stringify(marker)}, 'spawned')`,
      '',
    ].join('\n'), 'utf8')
    await chmod(command, 0o755)
    const controller = new AbortController()
    const pending = relayInvite('managed-test-host', {
      action: 'invite',
      linkId: 'lnk-relay-early-cancel',
      requesterNodeId: 'rc-0000000000000001',
      requesterSessionId: 'local-session',
      targetSession: 'remote-session',
      allowResume: true,
    }, controller.signal, { command, timeoutMs: 1000 })
    controller.abort()
    const result = await pending
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'CONNECT_CANCELLED')
    await new Promise(resolve => setTimeout(resolve, 30))
    await assert.rejects(() => stat(marker), error => error.code === 'ENOENT')
  })
})

test('SSH relay preserves multibyte Session-control text split across stdout chunks', {
  skip: process.platform === 'win32' ? 'POSIX executable shim used for chunked output' : false,
}, async () => {
  await withTempDir('dsh-review-relay-utf8-', async (directory) => {
    const command = join(directory, 'fragmented-ssh.mjs')
    const expected = '协作标题：中文🚀'
    await writeFile(command, [
      '#!/usr/bin/env node',
      `const bytes = Buffer.from(JSON.stringify({ ok: true, result: { title: ${JSON.stringify(expected)} } }) + '\\n', 'utf8')`,
      `const splitAt = bytes.indexOf(Buffer.from('协')) + 1`,
      'process.stdout.write(bytes.subarray(0, splitAt))',
      'setTimeout(() => process.stdout.write(bytes.subarray(splitAt)), 40)',
      '',
    ].join('\n'), 'utf8')
    await chmod(command, 0o755)
    const result = await relaySessionControl('managed-test-host', {
      action: 'inspect', request: { sessionId: 'unicode-target' },
    }, new AbortController().signal, { command, timeoutMs: 5000 })
    assert.equal(result.ok, true)
    assert.equal(result.result.title, expected)
  })
})

test('a malformed remote remove success never reports peer confirmation', {
  skip: process.platform === 'win32' ? 'POSIX executable shim used for fake SSH output' : false,
}, async () => {
  await withTempDir('dsh-review-remove-invalid-', async (directory) => {
    const command = join(directory, 'invalid-remove-ssh.mjs')
    await writeFile(command, [
      '#!/usr/bin/env node',
      "process.stdout.write(JSON.stringify({ ok: true, result: null }) + '\\n')",
      '',
    ].join('\n'), 'utf8')
    await chmod(command, 0o755)
    const credentialsDeleted = []
    const service = new ManagedCollaboration({
      ctx: { credentials: { async deleteRecord(key) { credentialsDeleted.push(key) } } },
      stateDir: join(directory, 'state'),
      baseConfig: resolveConfig({}),
      logger: memoryLogger().logger,
      sshCommand: command,
    })
    service.state = {
      version: 2,
      nodeId: 'rc-0000000000000001',
      controlSecret: 'x'.repeat(32),
      listenerPort: 40000,
      links: [{
        id: 'lnk-local', local: { nodeId: 'rc-0000000000000001', sessionId: 'local-session' },
        remote: { nodeId: 'rc-0000000000000002', sessionId: 'remote-session' }, allowResume: true,
      }],
      peers: {
        'rc-0000000000000002': {
          connectPort: 40001,
          tunnel: { host: 'managed-test-host', remoteListenerPort: 40002, remoteForwardPort: 40003 },
        },
      },
    }
    service.runtime = { updateConfig() {} }
    service.tunnels = { async stopPeer() {} }
    const outcome = await service.remove({
      senderSessionId: 'local-session', linkId: 'lnk-local', signal: new AbortController().signal,
    })
    assert.equal(outcome.link_id, 'lnk-local')
    assert.equal(outcome.local_removed, true)
    assert.equal(outcome.peer_notified, false)
    assert.equal(outcome.peer_credential_revoked, false)
    assert.match(outcome.peer_removal_error, /^REMOTE_INVALID_RESPONSE:/)
    assert.equal(service.state.links.length, 0)
    assert.equal(credentialsDeleted.length, 1)
  })
})

test('a contradictory remote remove success never reports peer confirmation', {
  skip: process.platform === 'win32' ? 'POSIX executable shim used for fake SSH output' : false,
}, async () => {
  await withTempDir('dsh-review-remove-contradictory-', async (directory) => {
    const command = join(directory, 'contradictory-remove-ssh.mjs')
    const responses = [
      { removed: true, removedLinks: 0, credentialRevoked: false },
      { removed: false, removedLinks: 1, credentialRevoked: false },
      { removed: false, removedLinks: 0, credentialRevoked: true },
    ]
    for (const [index, response] of responses.entries()) {
      await writeFile(command, [
        '#!/usr/bin/env node',
        `process.stdout.write(JSON.stringify({ ok: true, result: ${JSON.stringify(response)} }) + '\\n')`,
        '',
      ].join('\n'), 'utf8')
      await chmod(command, 0o755)
      const credentialsDeleted = []
      const service = new ManagedCollaboration({
        ctx: { credentials: { async deleteRecord(key) { credentialsDeleted.push(key) } } },
        stateDir: join(directory, `state-${index}`),
        baseConfig: resolveConfig({}),
        logger: memoryLogger().logger,
        sshCommand: command,
      })
      service.state = {
        version: 2,
        nodeId: 'rc-0000000000000001',
        controlSecret: 'x'.repeat(32),
        listenerPort: 40000,
        links: [{
          id: 'lnk-local', local: { nodeId: 'rc-0000000000000001', sessionId: 'local-session' },
          remote: { nodeId: 'rc-0000000000000002', sessionId: 'remote-session' }, allowResume: true,
        }],
        peers: {
          'rc-0000000000000002': {
            connectPort: 40001,
            tunnel: { host: 'managed-test-host', remoteListenerPort: 40002, remoteForwardPort: 40003 },
          },
        },
      }
      service.runtime = { updateConfig() {} }
      service.tunnels = { async stopPeer() {} }
      const outcome = await service.remove({
        senderSessionId: 'local-session', linkId: 'lnk-local', signal: new AbortController().signal,
      })
      assert.equal(outcome.link_id, 'lnk-local')
      assert.equal(outcome.local_removed, true)
      assert.equal(outcome.peer_notified, false, JSON.stringify(response))
      assert.equal(outcome.peer_credential_revoked, false, JSON.stringify(response))
      assert.match(outcome.peer_removal_error, /^REMOTE_INVALID_RESPONSE:/)
      assert.equal(service.state.links.length, 0)
      assert.equal(credentialsDeleted.length, 1)
    }
  })
})

test('managed automatic replacement lineage is reported when the replacement is explicitly removed', {
  skip: process.platform === 'win32' ? 'POSIX executable shim used for fake SSH output' : false,
}, async () => {
  await withTempDir('dsh-review-replacement-lineage-', async (directory) => {
    const command = join(directory, 'replacement-invite-ssh.mjs')
    await writeFile(command, [
      '#!/usr/bin/env node',
      'const result = {',
      "  remoteNodeId: 'rc-0000000000000002', remoteSessionId: 'remote-session',",
      "  listenerPort: 41002, connectPort: 41003, linkId: 'lnk-replacement',",
      "  token: 'replacement-secret-token-0123456789', responderOwnsTunnel: false,",
      '}',
      "process.stdout.write(JSON.stringify({ ok: true, result }) + '\\n')",
      '',
    ].join('\n'), 'utf8')
    await chmod(command, 0o755)
    let storedCredential = {
      kind: 'grant',
      payload: { version: 1, token: 'original-secret-token-0123456789' },
    }
    const credentialsDeleted = []
    const service = new ManagedCollaboration({
      ctx: {
        credentials: {
          async readRecord() { return storedCredential },
          async modifyRecord(_key, update) {
            storedCredential = await update(storedCredential)
            return storedCredential
          },
          async deleteRecord(key) {
            credentialsDeleted.push(key)
            storedCredential = undefined
          },
        },
      },
      stateDir: join(directory, 'state'),
      baseConfig: resolveConfig({}),
      logger: memoryLogger().logger,
      sshCommand: command,
    })
    service.state = {
      version: 2,
      nodeId: 'rc-0000000000000001',
      controlSecret: 'x'.repeat(32),
      listenerPort: 40000,
      links: [{
        id: 'lnk-original', local: { nodeId: 'rc-0000000000000001', sessionId: 'local-session' },
        remote: { nodeId: 'rc-0000000000000002', sessionId: 'remote-session' }, allowResume: true,
      }],
      peers: {
        'rc-0000000000000002': {
          connectPort: 40001,
          tunnel: { host: 'managed-test-host', remoteListenerPort: 40002, remoteForwardPort: 40003 },
        },
      },
    }
    service.runtime = { updateConfig() {} }
    service.tunnels = {
      async ensure() {},
      async stopPeer() {},
    }
    const removals = []
    service.setLinkRemovalObserver((linkId, localSessionId, supersededLinkIds) => {
      removals.push({ linkId, localSessionId, supersededLinkIds })
    })
    const linked = await service.connect({
      senderSessionId: 'local-session', host: 'managed-test-host', targetSession: 'remote-session',
      allowResume: true, signal: new AbortController().signal,
    })
    assert.equal(linked.link_id, 'lnk-replacement')
    assert.deepEqual(service.state.links.map(link => link.id), ['lnk-replacement'])
    const outcome = await service.remove({
      senderSessionId: 'local-session', linkId: 'lnk-replacement', signal: new AbortController().signal,
    })
    assert.equal(outcome.local_removed, true)
    assert.equal(outcome.local_credential_revoked, true)
    assert.equal(credentialsDeleted.length, 1)
    assert.deepEqual(removals, [{
      linkId: 'lnk-replacement',
      localSessionId: 'local-session',
      supersededLinkIds: ['lnk-original'],
    }])
  })
})
