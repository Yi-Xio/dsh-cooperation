import test from 'node:test'
import assert from 'node:assert/strict'
import { createConnectTool } from '../../lib/tools/connect.js'

function caller(origin) {
  return {
    agent: { id: 'local-session', session: { header: origin === undefined ? {} : { origin } } },
    signal: new AbortController().signal,
  }
}

test('connect tool delegates a generic remote Session target with automatic defaults and no role parameter', async () => {
  const calls = []
  const tool = createConnectTool({
    async connect(input) {
      calls.push(input)
      return {
        link_id: 'lnk-returned',
        local_node_id: 'rc-local',
        local_session_id: input.senderSessionId,
        remote_node_id: 'rc-remote',
        remote_session_id: 'remote-session',
        allow_resume: input.allowResume,
        ready: true,
      }
    },
  })
  assert.equal(tool.name, 'session_remote_connect')
  assert.deepEqual(Object.keys(tool.parameters.properties).sort(), ['allow_resume', 'host', 'target_session'])
  const result = await tool.execute({ host: 'review-host', target_session: 'remote-session' }, caller())
  assert.equal(calls.length, 1)
  assert.equal(calls[0].senderSessionId, 'local-session')
  assert.equal(calls[0].host, 'review-host')
  assert.equal(calls[0].targetSession, 'remote-session')
  assert.equal(calls[0].allowResume, true)
  assert.equal('localRole' in calls[0], false)
  assert.equal(result.link_id, 'lnk-returned')
  assert.equal(result.ready, true)
  assert.equal('local_role' in result, false)
})

test('connect tool maps explicit resume opt-out and ignores no business roles', async () => {
  let observed
  const tool = createConnectTool({
    async connect(input) {
      observed = input
      return {
        link_id: 'lnk-second',
        local_node_id: 'rc-local',
        local_session_id: input.senderSessionId,
        remote_node_id: 'rc-remote',
        remote_session_id: 'remote-session-2',
        allow_resume: input.allowResume,
        ready: true,
      }
    },
  })
  const result = await tool.execute({
    host: 'user@review-host',
    target_session: 'remote-session-2',
    allow_resume: false,
    local_role: 'implementer', // ignored by the generic tool schema and implementation
  }, caller())
  assert.equal(observed.allowResume, false)
  assert.equal('localRole' in observed, false)
  assert.equal(result.link_id, 'lnk-second')
})

test('connect tool rejects subagent and agentless callers before provisioning', async () => {
  let invoked = false
  const tool = createConnectTool({
    async connect() {
      invoked = true
      throw new Error('must not be reached')
    },
  })
  await assert.rejects(() => tool.execute({ host: 'review-host', target_session: 'target' }, caller('subagent')), /subagent Sessions cannot participate/)
  await assert.rejects(() => tool.execute({ host: 'review-host', target_session: 'target' }, { signal: new AbortController().signal }), /require a calling agent/)
  assert.equal(invoked, false)
})
