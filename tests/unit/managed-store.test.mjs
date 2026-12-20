import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  createManagedState,
  ManagedStateStore,
  validateManagedState,
} from '../../lib/managed/store.js'
import { run as runRemoteHelper } from '../../lib/managed/remote-helper.js'
import { withTempDir } from '../helpers/common.mjs'

test('managed state persists generic Session links and identity atomically without credentials', async () => {
  await withTempDir('dsh-review-managed-store-', async (directory) => {
    const state = createManagedState()
    assert.equal(state.version, 2)
    assert.match(state.nodeId, /^rc-[0-9a-f]{16}$/)
    assert.ok(state.controlSecret.length >= 32)
    assert.notEqual(createManagedState().nodeId, state.nodeId)
    assert.deepEqual(state.links, [])
    state.listenerPort = 47800
    state.controlPort = 47801
    state.peers['rc-1111111111111111'] = {
      connectPort: 47802,
      tunnel: { host: 'review-host', remoteListenerPort: 47803, remoteForwardPort: 47804 },
    }
    state.links.push({
      id: 'lnk-managed',
      local: { nodeId: state.nodeId, sessionId: 'local-session' },
      remote: { nodeId: 'rc-1111111111111111', sessionId: 'remote-session' },
      allowResume: true,
    })
    const store = new ManagedStateStore(directory)
    await store.save(state)
    const loaded = await store.load()
    assert.deepEqual(loaded, state)
    if (process.platform !== 'win32') assert.equal((await stat(join(directory, 'managed.json'))).mode & 0o777, 0o600)
    const raw = await readFile(join(directory, 'managed.json'), 'utf8')
    assert.equal(raw.includes('"token"'), false)
    assert.equal(raw.includes('"tokenRef"'), false)
    assert.equal(raw.includes('reviewer'), false)
    assert.equal(raw.includes('relationships'), false)
  })
})

test('managed state rejects corrupt, unsupported, legacy business, and unsafe persisted values', async () => {
  await withTempDir('dsh-review-managed-invalid-', async (directory) => {
    const store = new ManagedStateStore(directory)
    assert.equal(await store.load(), undefined)
    const valid = createManagedState()
    valid.listenerPort = 47800
    assert.throws(() => validateManagedState({ ...valid, version: 1 }), /version is not supported/)
    assert.throws(() => validateManagedState({ ...valid, listenerPort: 0 }), /listener port is invalid/)
    assert.throws(() => validateManagedState({ ...valid, nodeId: 'shared-name' }), /node id is invalid/)
    assert.throws(() => validateManagedState({ ...valid, relationships: [] }), /state is invalid/)
    assert.throws(() => validateManagedState({
      ...valid,
      peers: { peer: { connectPort: 47801, tunnel: { host: 'bad host', remoteListenerPort: 1, remoteForwardPort: 2 } } },
    }), /managed tunnel.*invalid/)
    assert.throws(() => validateManagedState({
      ...valid,
      links: [{
        id: 'lnk',
        local: { nodeId: valid.nodeId, sessionId: 'bad session' },
        remote: { nodeId: 'rc-2222222222222222', sessionId: 'remote-session' },
        allowResume: false,
      }],
    }), /invalid endpoint/)
    assert.throws(() => validateManagedState({
      ...valid,
      links: [{
        id: 'lnk',
        local: { nodeId: 'rc-2222222222222222', sessionId: 'local-session' },
        remote: { nodeId: valid.nodeId, sessionId: 'remote-session' },
        allowResume: false,
      }],
    }), /connect this node with another node/)
    await writeFile(join(directory, 'managed.json'), '{not-json', 'utf8')
    await assert.rejects(() => store.load(), /not valid JSON/)
  })
})

test('remote helper reports missing remote plugin state without invoking any control endpoint', async () => {
  await withTempDir('dsh-review-managed-helper-', async (directory) => {
    const result = await runRemoteHelper({
      action: 'invite',
      stateDir: directory,
      invite: {
        action: 'invite',
        linkId: 'lnk-helper',
        requesterNodeId: 'rc-0000000000000001',
        requesterSessionId: 'local-session',
        targetSession: 'remote-session',
        allowResume: true,
      },
    })
    assert.deepEqual(result, {
      ok: false,
      error: {
        code: 'REMOTE_PLUGIN_NOT_READY',
        message: 'the collaboration plugin is not running on the remote host or its private discovery state is unavailable',
      },
    })
    assert.equal(JSON.stringify(result).includes('test-only-not-a-real-token-value'), false)
  })
})
