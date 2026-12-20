import test from 'node:test'
import assert from 'node:assert/strict'
import { isAbsolute } from 'node:path'
import { resolveConfig, resolveRuntimeConfig } from '../../lib/config.js'

test('plugin defaults need no endpoints or business roles and resolve private limits', () => {
  const config = resolveConfig({})
  assert.equal(isAbsolute(config.stateDir), true)
  assert.equal(config.maxMessageBytes, 32768)
  assert.equal(config.stateRetentionDays, 30)
  assert.equal(config.transport.connectTimeoutMs, 5000)
  assert.equal(config.transport.ackTimeoutMs, 30000)
  assert.equal(config.transport.maxMessagesPerMinute, 60)
  assert.equal('links' in config, false)
  assert.throws(() => resolveConfig({ stateDir: 'relative/state' }), /stateDir must be an absolute path/)
  assert.throws(
    () => resolveConfig({ transport: { heartbeatIntervalMs: 500, idleTimeoutMs: 500 } }),
    /idleTimeoutMs must be greater than/,
  )
  assert.throws(
    () => resolveConfig({ transport: { maxFrameBytes: 1024 } }),
    /maxFrameBytes is too small/,
  )
})

test('internal runtime configuration accepts symmetric local/remote Session links', () => {
  const config = resolveRuntimeConfig({
    nodeId: 'mac',
    stateDir: '/state',
    transport: { peers: { win: { tokenRef: 'WIN_TOKEN', connect: { host: '127.0.0.1', port: 47801 } } } },
    links: [
      {
        id: 'lnk-one',
        local: { nodeId: 'mac', sessionId: 'local-session' },
        remote: { nodeId: 'win', sessionId: 'remote-session' },
        allowResume: true,
      },
    ],
  })
  assert.equal(config.nodeId, 'mac')
  assert.equal(config.links.length, 1)
  assert.deepEqual(config.links[0], {
    id: 'lnk-one',
    local: { nodeId: 'mac', sessionId: 'local-session' },
    remote: { nodeId: 'win', sessionId: 'remote-session' },
    allowResume: true,
  })
  assert.deepEqual(config.transport.peers, {
    win: { tokenRef: 'WIN_TOKEN', connect: { host: '127.0.0.1', port: 47801 } },
  })
  assert.equal(config.transport.listen, undefined)
})

test('a node can listen and keep a per-peer connect target for on-demand dialing', () => {
  const config = resolveRuntimeConfig({
    nodeId: 'mac',
    stateDir: '/state',
    transport: {
      listen: { host: '127.0.0.1', port: 47800 },
      peers: {
        win: { tokenRef: 'WIN_TOKEN', connect: { host: '127.0.0.1', port: 47801 } },
      },
    },
    links: [
      {
        id: 'lnk',
        local: { nodeId: 'mac', sessionId: 's-mac' },
        remote: { nodeId: 'win', sessionId: 's-win' },
      },
    ],
  })
  assert.deepEqual(config.transport.listen, { host: '127.0.0.1', port: 47800 })
  assert.deepEqual(config.transport.peers.win.connect, { host: '127.0.0.1', port: 47801 })
  assert.equal(config.links[0].allowResume, false)
})

test('runtime links are generic and may be used in either text direction without role fields', () => {
  const links = [
    {
      id: 'lnk-b',
      local: { nodeId: 'mac', sessionId: 'local-session' },
      remote: { nodeId: 'win', sessionId: 'remote-session' },
      allowResume: false,
    },
  ]
  const config = resolveRuntimeConfig({
    nodeId: 'mac',
    stateDir: '/state',
    transport: { peers: { win: { tokenRef: 'WIN_TOKEN', connect: { host: '127.0.0.1', port: 47801 } } } },
    links,
  })
  assert.deepEqual(config.links, links)
  assert.equal('relationships' in config, false)
  assert.equal('localRole' in config.links[0], false)
  assert.equal('remoteRole' in config.links[0], false)
})

test('runtime links reject invalid identifiers, self targets, missing peers, duplicates, and extra role semantics', () => {
  const base = {
    nodeId: 'mac',
    stateDir: '/state',
    transport: { listen: { host: '127.0.0.1', port: 0 }, peers: { win: { tokenRef: 'WIN_TOKEN', connect: { host: '127.0.0.1', port: 47801 } } } },
  }
  const link = {
    id: 'lnk',
    local: { nodeId: 'mac', sessionId: 's-mac' },
    remote: { nodeId: 'win', sessionId: 's-win' },
  }
  assert.throws(() => resolveRuntimeConfig({ ...base, links: [{ ...link, id: 'bad id' }] }), /link id/)
  assert.throws(() => resolveRuntimeConfig({ ...base, links: [{ ...link, local: { nodeId: 'other', sessionId: 's' } }] }), /local participant/)
  assert.throws(() => resolveRuntimeConfig({ ...base, links: [{ ...link, remote: { nodeId: 'mac', sessionId: 's2' } }] }), /another node/)
  assert.throws(() => resolveRuntimeConfig({ ...base, links: [{ ...link, remote: { nodeId: 'missing', sessionId: 's-win' } }] }), /unconfigured peer/)
  assert.throws(() => resolveRuntimeConfig({ ...base, links: [link, { ...link, id: 'lnk-dup' }] }), /only one link/)
  assert.throws(() => resolveRuntimeConfig({ ...base, links: [{ ...link, local: { nodeId: 'mac', sessionId: 'bad session' } }] }), /local sessionId/)
  assert.throws(() => resolveRuntimeConfig({ ...base, links: [{ ...link, remote: { nodeId: 'win', sessionId: 'bad session' } }] }), /remote sessionId/)
})

test('listener and connect hosts must be literal loopback addresses and peers need credentials', () => {
  const link = {
    id: 'lnk',
    local: { nodeId: 'mac', sessionId: 's-mac' },
    remote: { nodeId: 'win', sessionId: 's-win' },
  }
  const peers = { win: { tokenRef: 'WIN_TOKEN', connect: { host: '127.0.0.1', port: 47801 } } }
  for (const host of ['0.0.0.0', 'localhost', '192.0.2.1', '::']) {
    assert.throws(
      () => resolveRuntimeConfig({ nodeId: 'mac', stateDir: '/state', transport: { listen: { host, port: 0 }, peers } }),
      /loopback/,
    )
    assert.throws(
      () => resolveRuntimeConfig({ nodeId: 'mac', stateDir: '/state', transport: { peers: { win: { tokenRef: 'WIN_TOKEN', connect: { host, port: 47801 } } } } }),
      /loopback/,
    )
  }
  assert.throws(
    () => resolveRuntimeConfig({ nodeId: 'mac', stateDir: '/state', transport: { peers: { win: { tokenRef: 'bad-ref', connect: { host: '127.0.0.1', port: 1 } } } } }),
    /POSIX environment variable/,
  )
  assert.throws(
    () => resolveRuntimeConfig({ nodeId: 'mac', stateDir: '/state', transport: { listen: { host: '127.0.0.1', port: 0 }, peers: { mac: { tokenRef: 'SELF' } } } }),
    /cannot configure itself/,
  )
  assert.throws(
    () => resolveRuntimeConfig({ nodeId: 'mac', stateDir: '/state', transport: { peers: { win: { tokenRef: 'WIN_TOKEN', connect: { host: '127.0.0.1', port: 0 } } } }, links: [link] }),
    /connect port/,
  )
  assert.throws(
    () => resolveRuntimeConfig({ nodeId: 'mac', stateDir: '/state', transport: { peers: { win: { tokenRef: 'WIN_TOKEN' } } }, links: [link] }),
    /without a listener/,
  )
})
