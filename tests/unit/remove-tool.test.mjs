import test from 'node:test'
import assert from 'node:assert/strict'
import { createRemoveTool } from '../../lib/tools/remove.js'

function caller() {
  return {
    agent: { id: 'local-session', session: { header: { origin: 'ordinary' } } },
    signal: new AbortController().signal,
  }
}

test('remove tool maps optional generic link selection to the calling Session', async () => {
  const calls = []
  const tool = createRemoveTool({
    async remove(input) {
      calls.push(input)
      return {
        link_id: input.linkId ?? 'lnk-only',
        local_removed: true,
        local_credential_revoked: true,
        peer_notified: input.linkId !== undefined,
        peer_credential_revoked: input.linkId !== undefined,
        ...(input.linkId === undefined ? { peer_removal_error: 'SSH_UNAVAILABLE: offline' } : {}),
      }
    },
  })
  assert.equal(tool.name, 'session_remote_remove')
  assert.deepEqual(Object.keys(tool.parameters.properties), ['link_id'])
  const explicit = await tool.execute({ link_id: 'lnk-explicit' }, caller())
  assert.equal(calls[0].senderSessionId, 'local-session')
  assert.equal(calls[0].linkId, 'lnk-explicit')
  assert.equal(explicit.link_id, 'lnk-explicit')
  assert.equal(explicit.peer_notified, true)
  assert.equal('relationship_id' in explicit, false)
  const implicit = await tool.execute({}, caller())
  assert.equal(calls[1].linkId, undefined)
  assert.equal(implicit.local_removed, true)
  assert.equal(implicit.peer_notified, false)
  assert.match(implicit.peer_removal_error, /SSH_UNAVAILABLE/)
  await assert.rejects(() => tool.execute({}, {
    agent: { id: 'subagent', session: { header: { origin: 'subagent' } } },
    signal: new AbortController().signal,
  }), /subagent Sessions cannot participate/)
})
