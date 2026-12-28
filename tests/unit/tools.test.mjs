import test from 'node:test'
import assert from 'node:assert/strict'
import { createConnectTool } from '../../lib/tools/connect.js'
import { createSessionTool } from '../../lib/tools/create.js'
import { createInspectTool } from '../../lib/tools/inspect.js'
import { createRemoveTool } from '../../lib/tools/remove.js'
import { createRenameTool } from '../../lib/tools/rename.js'
import { createRetryTool } from '../../lib/tools/retry.js'
import { createSendTool } from '../../lib/tools/send.js'
import { createStatusTool } from '../../lib/tools/status.js'
import { CollaborationError } from '../../lib/runtime/errors.js'

function fakeRuntime(overrides = {}) {
  const calls = { send: [], retry: [], status: [] }
  return {
    calls,
    runtime: {
      async send(input) {
        calls.send.push(input)
        return {
          status: 'accepted',
          linkId: input.linkId,
          messageId: 'msg-send-1',
          receipt: {
            linkId: input.linkId,
            messageId: 'msg-send-1',
            targetSessionId: 'remote-session',
            deliveredMessageId: 'dsh-send-1',
          },
        }
      },
      async retry(input) {
        calls.retry.push(input)
        return {
          status: 'unknown',
          linkId: input.linkId,
          messageId: input.messageId,
          error: { code: 'ACK_TIMEOUT', message: 'unknown outcome' },
        }
      },
      statusFor(sessionId) {
        calls.status.push(sessionId)
        return {
          nodeId: 'mac',
          listening: { host: '127.0.0.1', port: 47800 },
          peers: [{ peerId: 'win', state: 'connected', connected: true, lastError: 'none', since: '2026-12-19T00:00:00.000Z' }],
          links: [{
            id: 'lnk-1',
            localNodeId: 'mac',
            localSessionId: 'local-session',
            remoteNodeId: 'win',
            remoteSessionId: 'remote-session',
            allowResume: false,
            peerConnected: true,
            counts: {
              outbox: { accepted: 1, sending: 0, unknown: 1, rejected: 0 },
              inbox: { delivered: 0, delivering: 0, unknown: 0 },
            },
          }],
          issues: [{
            direction: 'outbound',
            linkId: 'lnk-1',
            messageId: 'msg-unknown',
            state: 'unknown',
            updatedAt: '2026-12-19T00:00:00.000Z',
            retryable: true,
            error: { code: 'ACK_TIMEOUT', message: 'unknown outcome' },
          }],
        }
      },
      ...overrides,
    },
  }
}

function execFor(origin) {
  const agent = { id: 'local-session', session: { header: origin === undefined ? {} : { origin } } }
  return { agent, signal: new AbortController().signal }
}

test('send tool maps only generic link and text parameters to runtime state', async () => {
  const { runtime, calls } = fakeRuntime()
  const tool = createSendTool(runtime)
  assert.equal(tool.name, 'session_remote_send')
  assert.deepEqual(Object.keys(tool.parameters.properties).sort(), ['link_id', 'message'])
  const exec = execFor()
  const result = await tool.execute({ link_id: 'lnk-1', message: 'Any plain text, including workflow labels if desired.' }, exec)
  assert.equal(calls.send.length, 1)
  assert.deepEqual(Object.keys(calls.send[0]).sort(), ['linkId', 'message', 'senderSessionId', 'signal'])
  assert.equal(calls.send[0].linkId, 'lnk-1')
  assert.equal(calls.send[0].senderSessionId, 'local-session')
  assert.equal(calls.send[0].message, 'Any plain text, including workflow labels if desired.')
  assert.equal(calls.send[0].signal, exec.signal)
  assert.deepEqual(result, {
    status: 'accepted',
    link_id: 'lnk-1',
    message_id: 'msg-send-1',
    receipt: {
      link_id: 'lnk-1',
      message_id: 'msg-send-1',
      target_session_id: 'remote-session',
      delivered_message_id: 'dsh-send-1',
    },
  })
  assert.equal('type' in result, false)
  assert.equal('relationship_id' in result, false)
})

test('retry and status tools expose only generic link, message, and transport diagnostics', async () => {
  const { runtime, calls } = fakeRuntime()
  const retryTool = createRetryTool(runtime)
  const statusTool = createStatusTool(runtime)
  const exec = execFor()
  assert.equal(retryTool.name, 'session_remote_retry')
  assert.equal(statusTool.name, 'session_remote_status')
  assert.deepEqual(Object.keys(retryTool.parameters.properties).sort(), ['link_id', 'message_id'])

  const retryResult = await retryTool.execute({ link_id: 'lnk-1', message_id: 'msg-unknown' }, exec)
  assert.equal(calls.retry[0].linkId, 'lnk-1')
  assert.equal(calls.retry[0].messageId, 'msg-unknown')
  assert.equal(calls.retry[0].senderSessionId, 'local-session')
  assert.equal(calls.retry[0].signal, exec.signal)
  assert.deepEqual(retryResult, {
    status: 'unknown',
    link_id: 'lnk-1',
    message_id: 'msg-unknown',
    error: { code: 'ACK_TIMEOUT', message: 'unknown outcome' },
  })

  const statusResult = await statusTool.execute({}, exec)
  assert.equal(calls.status[0], 'local-session')
  assert.equal(statusResult.node_id, 'mac')
  assert.deepEqual(statusResult.listening, { host: '127.0.0.1', port: 47800 })
  assert.equal(statusResult.peers[0].peer_id, 'win')
  assert.equal('relationships' in statusResult, false)
  assert.equal(statusResult.links[0].id, 'lnk-1')
  assert.equal('local_role' in statusResult.links[0], false)
  assert.equal(statusResult.links[0].allow_resume, false)
  assert.equal(statusResult.links[0].counts.outbox.unknown, 1)
  assert.equal(statusResult.issues[0].link_id, 'lnk-1')
  assert.equal('type' in statusResult.issues[0], false)
  assert.equal(statusResult.issues[0].retryable, true)
})

test('tools reject agentless and subagent callers before invoking the runtime', async () => {
  const { runtime, calls } = fakeRuntime()
  const tool = createSendTool(runtime)
  await assert.rejects(() => tool.execute({ link_id: 'lnk-1', message: 'Hello.' }, { signal: new AbortController().signal }), error => error.name === 'ToolContextUnavailableError')
  await assert.rejects(
    () => tool.execute({ link_id: 'lnk-1', message: 'Hello.' }, execFor('subagent')),
    error => error.code === 'NOT_AUTHORIZED_SENDER' && error.message === '[NOT_AUTHORIZED_SENDER] subagent Sessions cannot participate in configured review collaborations',
  )
  assert.equal(calls.send.length, 0)
})

test('send and retry output keeps duplicate as a boolean on an accepted result', async () => {
  const accepted = {
    status: 'accepted',
    linkId: 'lnk-1',
    messageId: 'msg-original',
    duplicate: true,
    receipt: {
      linkId: 'lnk-1',
      messageId: 'msg-original',
      targetSessionId: 'remote-session',
      deliveredMessageId: 'dsh-delivered-original',
    },
  }
  for (const [tool, args] of [
    [createSendTool(fakeRuntime({ send: async () => accepted }).runtime), { link_id: 'lnk-1', message: 'Hello.' }],
    [createRetryTool(fakeRuntime({ retry: async () => accepted }).runtime), { link_id: 'lnk-1', message_id: 'msg-original' }],
  ]) {
    const result = await tool.execute(args, execFor())
    assert.equal(result.status, 'accepted')
    assert.equal(result.duplicate, true)
    assert.equal(result.receipt.delivered_message_id, 'dsh-delivered-original')
  }
})

test('all collaboration tools surface stable failure codes in the thrown model text', async () => {
  const original = new CollaborationError('operation detail', 'TITLE_INVALID')
  const fail = async () => { throw original }
  const failSync = () => { throw original }
  const cases = [
    [createConnectTool({ connect: fail }), { host: 'peer-host', target_session: 'target' }],
    [createSendTool({ send: fail, retry: fail, statusFor: fail }), { link_id: 'lnk-1', message: 'Hello.' }],
    [createRetryTool({ send: fail, retry: fail, statusFor: fail }), { link_id: 'lnk-1', message_id: 'msg-1' }],
    [createStatusTool({ send: fail, retry: fail, statusFor: failSync }), {}],
    [createRemoveTool({ remove: fail }), { link_id: 'lnk-1' }],
    [createInspectTool({ inspect: fail }), { session_id: 'target' }],
    [createRenameTool({ rename: fail }), { session_id: 'target', title: 'Title' }],
    [createSessionTool({ create: fail }), { operation_id: 'op-0123456789abcdef01234567' }],
  ]
  for (const [tool, args] of cases) {
    await assert.rejects(
      () => tool.execute(args, execFor()),
      error => error instanceof CollaborationError && error.code === 'TITLE_INVALID'
        && error.message === '[TITLE_INVALID] operation detail' && error.cause === original,
    )
  }
  const create = createSessionTool({ create: fail })
  const rename = createRenameTool({ rename: fail })
  const status = createStatusTool({ send: fail, retry: fail, statusFor: failSync })
  assert.match(create.description, /unresolved local create originally made with no prompt, title, or host is safely resumed under that same operation/)
  assert.match(rename.description, /a definite rejection proves the previous title unchanged only when no earlier rename attempt remains unknown/)
  assert.match(rename.description, /An earlier unconfirmed attempt stays unknown even if a later retry is rejected/)
  assert.match(status.description, /Returns an error when the calling Session has no remote link/)
})
