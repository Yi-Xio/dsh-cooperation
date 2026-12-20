import test from 'node:test'
import assert from 'node:assert/strict'
import { connect, createServer } from 'node:net'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createNonce, createProof } from '../../lib/auth/proof.js'
import { resolveRuntimeConfig } from '../../lib/config.js'
import { FrameDecoder, encodeFrame } from '../../lib/transport/frame-codec.js'
import { PeerConnection } from '../../lib/transport/connection.js'
import { TransportManager } from '../../lib/transport/manager.js'
import { assertPortAvailable, getFreePort, memoryLogger, waitFor } from '../helpers/common.mjs'

const STATE_DIR = join(tmpdir(), 'dsh-review-collab-transport-test')
const TOKEN_A = 'a'.repeat(32)
const TOKEN_B = 'b'.repeat(32)
const TIMING = {
  connectTimeoutMs: 500,
  handshakeTimeoutMs: 500,
  heartbeatIntervalMs: 100,
  idleTimeoutMs: 500,
  ackTimeoutMs: 2000,
  maxMessagesPerMinute: 1000,
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function targetPeer(port) {
  return {
    tokenRef: 'PEER_TOKEN',
    ...(port === undefined ? {} : { connect: { host: '127.0.0.1', port } }),
  }
}

function nodeConfig(nodeId, { listenPort, peers, timing = {} }) {
  return resolveRuntimeConfig({
    stateDir: STATE_DIR,
    nodeId,
    transport: {
      ...(listenPort === undefined ? {} : { listen: { host: '127.0.0.1', port: listenPort } }),
      peers,
      ...TIMING,
      ...timing,
    },
  })
}

function makeEnvelope(messageId, from, to) {
  const endpoint = nodeId => ({ nodeId, sessionId: `${nodeId}-session` })
  return {
    v: 2,
    linkId: 'lnk-1',
    messageId,
    sender: endpoint(from),
    target: endpoint(to),
    content: 'transport test message',
    sentAt: '2026-12-18T00:00:00.000Z',
  }
}

function handlersFor(label, events) {
  return {
    async handleEnvelope(peerNodeId, raw) {
      events.push(`${label}:envelope:${peerNodeId}:${raw.messageId}`)
      return {
        messageId: raw.messageId,
        linkId: raw.linkId,
        status: 'accepted',
        receipt: {
          linkId: raw.linkId,
          messageId: raw.messageId,
          targetSessionId: raw.target.sessionId,
          deliveredMessageId: `dsh-${label}-${raw.messageId}`,
        },
      }
    },
    handleAck(peerNodeId, ack) {
      events.push(`${label}:ack:${peerNodeId}:${ack.messageId}`)
    },
    handlePeerDisconnected(peerNodeId) {
      events.push(`${label}:disconnected:${peerNodeId}`)
    },
  }
}

function makeManager(config, label, events, token) {
  const logs = memoryLogger()
  const manager = new TransportManager({
    nodeId: config.nodeId,
    transport: config.transport,
    resolveToken: async peerNodeId => (
      peerNodeId in config.transport.peers ? token : undefined
    ),
    handlers: handlersFor(label, events),
    logger: logs.logger,
  })
  return { label, manager, logs }
}

async function startPair(t, {
  aId = 'mac',
  bId = 'win',
  aTarget = true,
  bTarget = true,
  aToken = TOKEN_A,
  bToken = aToken,
  aTiming = {},
  bTiming = {},
} = {}) {
  const portA = await getFreePort()
  const portB = await getFreePort()
  const events = []
  const configA = nodeConfig(aId, {
    listenPort: portA,
    peers: { [bId]: targetPeer(aTarget ? portB : undefined) },
    timing: aTiming,
  })
  const configB = nodeConfig(bId, {
    listenPort: portB,
    peers: { [aId]: targetPeer(bTarget ? portA : undefined) },
    timing: bTiming,
  })
  const a = makeManager(configA, aId, events, aToken)
  const b = makeManager(configB, bId, events, bToken)
  t.after(async () => {
    await b.manager.stop()
    await a.manager.stop()
  })
  await a.manager.start()
  await b.manager.start()
  return { a, b, portA, portB, events, configA, configB }
}

async function sendAndExpect(sender, { from, to, messageId, receiverLabel, events }) {
  await sender.manager.sendEnvelope(to, makeEnvelope(messageId, from, to))
  await waitFor(() => events.includes(`${receiverLabel}:envelope:${from}:${messageId}`))
  await waitFor(() => events.includes(`${sender.label}:ack:${to}:${messageId}`))
}

test('starting a node only listens; a configured connect target never dials automatically', async (t) => {
  let attempts = 0
  const probe = createServer((socket) => {
    attempts += 1
    socket.destroy()
  })
  await new Promise((resolve, reject) => {
    probe.once('error', reject)
    probe.listen({ host: '127.0.0.1', port: 0 }, () => resolve())
  })
  const probeAddress = probe.address()
  assert.ok(probeAddress !== null && typeof probeAddress !== 'string')
  t.after(() => new Promise(resolve => probe.close(() => resolve())))

  const events = []
  const config = nodeConfig('mac', {
    listenPort: 0,
    peers: { win: targetPeer(probeAddress.port) },
  })
  const node = makeManager(config, 'mac', events, TOKEN_A)
  t.after(() => node.manager.stop())
  await node.manager.start()

  const initial = node.manager.status()
  assert.ok(initial.listening !== undefined)
  assert.notEqual(initial.listening.port, 0)
  assert.equal(initial.peers[0].state, 'waiting')
  assert.equal(initial.peers[0].connected, false)
  await sleep(150)
  assert.equal(attempts, 0)
  assert.equal(node.manager.hasConnection('win'), false)

  const port = initial.listening.port
  await node.manager.stop()
  assert.equal(node.manager.status().listening, undefined)
  assert.equal(node.manager.status().peers[0].state, 'stopped')
  assert.equal(node.logs.messages.some(message => message.includes(TOKEN_A)), false)
  await assertPortAvailable('127.0.0.1', port)
})

test('a dialer without a listener connects on demand and replies travel over the same socket', async (t) => {
  const portA = await getFreePort()
  const events = []
  const listenerConfig = nodeConfig('mac', {
    listenPort: portA,
    peers: { win: targetPeer(undefined) },
  })
  const dialerConfig = nodeConfig('win', {
    listenPort: undefined,
    peers: { mac: targetPeer(portA) },
  })
  const listener = makeManager(listenerConfig, 'mac', events, TOKEN_A)
  const dialer = makeManager(dialerConfig, 'win', events, TOKEN_A)
  t.after(async () => {
    await dialer.manager.stop()
    await listener.manager.stop()
  })
  await listener.manager.start()
  await dialer.manager.start()

  assert.equal(dialer.manager.status().listening, undefined)
  assert.equal(listener.manager.hasConnection('win'), false)
  assert.equal(dialer.manager.hasConnection('mac'), false)
  await assert.rejects(listener.manager.ensureConnection('win'), /no loopback connect target/)

  await dialer.manager.ensureConnection('mac', new AbortController().signal)
  await waitFor(() => dialer.manager.hasConnection('mac') && listener.manager.hasConnection('win'))
  assert.equal(dialer.manager.connections.size, 1)
  assert.equal(listener.manager.connections.size, 1)
  assert.equal(dialer.manager.active.get('mac').initiatorNodeId, 'win')
  assert.equal(listener.manager.active.get('win').initiatorNodeId, 'win')
  assert.equal(listener.manager.status().listening.port, portA)

  await sendAndExpect(dialer, {
    from: 'win', to: 'mac', messageId: 'msg-win', receiverLabel: 'mac', events,
  })
  await sendAndExpect(listener, {
    from: 'mac', to: 'win', messageId: 'msg-mac', receiverLabel: 'win', events,
  })

  await dialer.manager.stop()
  await listener.manager.stop()
  assert.equal(dialer.manager.hasConnection('mac'), false)
  assert.equal(listener.manager.hasConnection('win'), false)
  assert.equal(listener.logs.messages.some(message => message.includes(TOKEN_A)), false)
  assert.equal(dialer.logs.messages.some(message => message.includes(TOKEN_A)), false)
  await assertPortAvailable('127.0.0.1', portA)
})

test('a peer without a dial target fails clearly when no inbound connection exists', async (t) => {
  const { a, b } = await startPair(t, { aTarget: false, bTarget: true })
  await assert.rejects(a.manager.ensureConnection('win'), /no loopback connect target/)
  assert.equal(a.manager.hasConnection('win'), false)
  assert.equal(a.manager.status().peers[0].state, 'waiting')
  assert.equal(b.manager.hasConnection('mac'), false)
})

test('a failed on-demand dial reports the error and a later ensure starts a fresh attempt', async (t) => {
  const portA = await getFreePort()
  const portB = await getFreePort()
  const events = []
  const configA = nodeConfig('mac', {
    listenPort: portA,
    peers: { win: targetPeer(portB) },
  })
  const a = makeManager(configA, 'mac', events, TOKEN_A)
  t.after(() => a.manager.stop())
  await a.manager.start()
  await assert.rejects(a.manager.ensureConnection('win'), /connection failed|connection timed out/)
  const failed = a.manager.status().peers[0]
  assert.equal(failed.state, 'waiting')
  assert.equal(failed.connected, false)
  assert.match(failed.lastError, /connection failed|connection timed out/)

  const configB = nodeConfig('win', {
    listenPort: portB,
    peers: { mac: targetPeer(undefined) },
  })
  const b = makeManager(configB, 'win', events, TOKEN_A)
  t.after(() => b.manager.stop())
  await b.manager.start()
  await a.manager.ensureConnection('win')
  await waitFor(() => a.manager.hasConnection('win') && b.manager.hasConnection('mac'))
  const recovered = a.manager.status().peers[0]
  assert.equal(recovered.state, 'connected')
  assert.equal(recovered.connected, true)
  assert.equal(recovered.lastError, undefined)
  await sendAndExpect(a, {
    from: 'mac', to: 'win', messageId: 'msg-after-retry', receiverLabel: 'win', events,
  })
})

test('mismatched tokens reject on-demand authentication without exposing either token', async (t) => {
  const portA = await getFreePort()
  const events = []
  const configA = nodeConfig('mac', {
    listenPort: portA,
    peers: { win: targetPeer(undefined) },
  })
  const configB = nodeConfig('win', {
    listenPort: undefined,
    peers: { mac: targetPeer(portA) },
  })
  const a = makeManager(configA, 'mac', events, TOKEN_A)
  const b = makeManager(configB, 'win', events, TOKEN_B)
  t.after(async () => {
    await b.manager.stop()
    await a.manager.stop()
  })
  await a.manager.start()
  await b.manager.start()

  await assert.rejects(b.manager.ensureConnection('mac'), /AUTHENTICATION_FAILED|HANDSHAKE_FAILED/)
  await waitFor(() => a.manager.status().peers[0].lastError?.includes('AUTHENTICATION_FAILED') === true)
  assert.equal(a.manager.hasConnection('win'), false)
  assert.equal(b.manager.hasConnection('mac'), false)
  for (const manager of [a, b]) {
    for (const token of [TOKEN_A, TOKEN_B]) {
      assert.equal(manager.logs.messages.some(message => message.includes(token)), false)
    }
  }
})

test('connection loss stays idle; the next ensure reconnects after the listener restarts', async (t) => {
  const { a, b, portA, portB, events, configA } = await startPair(t)
  await b.manager.ensureConnection('mac')
  await waitFor(() => a.manager.hasConnection('win') && b.manager.hasConnection('mac'))
  assert.equal(b.manager.active.get('mac').initiatorNodeId, 'win')
  assert.equal(a.manager.active.get('win').initiatorNodeId, 'win')
  assert.equal(a.manager.connections.size, 1)
  assert.equal(b.manager.connections.size, 1)

  await a.manager.stop()
  await waitFor(() => b.manager.hasConnection('mac') === false)
  assert.equal(b.manager.status().peers[0].state, 'waiting')

  const replacement = makeManager(configA, 'mac', events, TOKEN_A)
  t.after(() => replacement.manager.stop())
  await replacement.manager.start()
  await sleep(150)
  assert.equal(replacement.manager.hasConnection('win'), false)
  assert.equal(b.manager.hasConnection('mac'), false)

  await b.manager.ensureConnection('mac')
  await waitFor(() => replacement.manager.hasConnection('win') && b.manager.hasConnection('mac'))
  await sendAndExpect(b, {
    from: 'win', to: 'mac', messageId: 'msg-reconnect-win', receiverLabel: 'mac', events,
  })
  await sendAndExpect(replacement, {
    from: 'mac', to: 'win', messageId: 'msg-reconnect-mac', receiverLabel: 'win', events,
  })
  await replacement.manager.stop()
  await b.manager.stop()
  await assertPortAvailable('127.0.0.1', portA)
  await assertPortAvailable('127.0.0.1', portB)
})

test('simultaneous on-demand dials converge on the connection initiated by the smaller node id', async (t) => {
  const { a, b, portA, portB, events } = await startPair(t, { aId: 'alpha', bId: 'beta' })
  assert.equal(a.manager.hasConnection('beta'), false)
  assert.equal(b.manager.hasConnection('alpha'), false)

  await Promise.all([a.manager.ensureConnection('beta'), b.manager.ensureConnection('alpha')])
  await waitFor(() => (
    a.manager.connections.size === 1
    && b.manager.connections.size === 1
    && a.manager.hasConnection('beta')
    && b.manager.hasConnection('alpha')
  ))
  assert.equal(a.manager.active.get('beta').initiatorNodeId, 'alpha')
  assert.equal(b.manager.active.get('alpha').initiatorNodeId, 'alpha')

  await sleep(120)
  assert.equal(a.manager.connections.size, 1)
  assert.equal(b.manager.connections.size, 1)
  assert.equal(a.manager.active.get('beta').initiatorNodeId, 'alpha')
  assert.equal(b.manager.active.get('alpha').initiatorNodeId, 'alpha')
  await sendAndExpect(a, {
    from: 'alpha', to: 'beta', messageId: 'race-alpha', receiverLabel: 'beta', events,
  })
  await sendAndExpect(b, {
    from: 'beta', to: 'alpha', messageId: 'race-beta', receiverLabel: 'alpha', events,
  })

  await a.manager.stop()
  await b.manager.stop()
  await assertPortAvailable('127.0.0.1', portA)
  await assertPortAvailable('127.0.0.1', portB)
})

test('cancelling one ensure caller detaches only that wait; stopping rejects the remaining caller and closes the dial', async (t) => {
  let accepted = 0
  const sockets = new Set()
  const blackhole = createServer((socket) => {
    accepted += 1
    sockets.add(socket)
    socket.resume()
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => {})
  })
  await new Promise((resolve, reject) => {
    blackhole.once('error', reject)
    blackhole.listen({ host: '127.0.0.1', port: 0 }, () => resolve())
  })
  const blackholeAddress = blackhole.address()
  assert.ok(blackholeAddress !== null && typeof blackholeAddress !== 'string')
  t.after(() => new Promise((resolve) => {
    for (const socket of sockets) socket.destroy()
    blackhole.close(() => resolve())
  }))

  const events = []
  const config = nodeConfig('mac', {
    listenPort: 0,
    peers: { win: targetPeer(blackholeAddress.port) },
  })
  const node = makeManager(config, 'mac', events, TOKEN_A)
  t.after(() => node.manager.stop())
  await node.manager.start()

  const firstController = new AbortController()
  const first = node.manager.ensureConnection('win', firstController.signal)
  const second = node.manager.ensureConnection('win')
  await waitFor(() => accepted === 1)
  assert.equal(node.manager.status().peers[0].state, 'connecting')

  firstController.abort()
  await assert.rejects(first, /cancelled/)
  assert.equal(node.manager.status().peers[0].state, 'connecting')
  const secondOutcome = assert.rejects(second, /stopped/)
  await node.manager.stop()
  await secondOutcome
  await waitFor(() => sockets.size === 0)
  assert.equal(node.manager.status().peers[0].state, 'stopped')
  assert.equal(node.manager.hasConnection('win'), false)
})

test('incremental peer updates keep unaffected live sockets and reset only a rotated peer', async (t) => {
  const { a, b, events, configA } = await startPair(t, { aId: 'alpha', bId: 'beta' })
  await a.manager.ensureConnection('beta')
  await waitFor(() => a.manager.hasConnection('beta') && b.manager.hasConnection('alpha'))
  await sendAndExpect(a, {
    from: 'alpha', to: 'beta', messageId: 'msg-before-update', receiverLabel: 'beta', events,
  })
  const original = a.manager.active.get('beta')
  const bOriginal = b.manager.active.get('alpha')
  assert.ok(original !== undefined && bOriginal !== undefined)

  const withGamma = {
    ...configA.transport,
    peers: {
      ...configA.transport.peers,
      gamma: { tokenRef: 'PEER_TOKEN', connect: { host: '127.0.0.1', port: 9 } },
    },
  }
  a.manager.updateConfig(withGamma)
  assert.equal(a.manager.active.get('beta'), original, 'adding a peer keeps the existing beta socket')
  assert.equal(a.manager.hasConnection('beta'), true)
  const status = a.manager.status()
  assert.equal(status.peers.find(peer => peer.peerId === 'beta')?.connected, true)
  assert.equal(status.peers.find(peer => peer.peerId === 'gamma')?.state, 'waiting')
  await sendAndExpect(a, {
    from: 'alpha', to: 'beta', messageId: 'msg-after-add', receiverLabel: 'beta', events,
  })

  assert.throws(() => a.manager.updateConfig({ ...withGamma, listen: { host: '127.0.0.1', port: 0 } }), /listener cannot change/)
  assert.equal(a.manager.active.get('beta'), original, 'rejected update does not disturb the live socket')
  assert.throws(() => a.manager.updateConfig({ ...withGamma, ackTimeoutMs: withGamma.ackTimeoutMs + 1 }), /timing and frame limits/)

  a.manager.updateConfig(withGamma, ['beta'])
  assert.equal(a.manager.hasConnection('beta'), false, 'rotating a peer detaches its old authenticated socket immediately')
  assert.equal(a.manager.status().peers.find(peer => peer.peerId === 'beta')?.state, 'waiting')
  await waitFor(() => !b.manager.hasConnection('alpha'))
  await a.manager.ensureConnection('beta')
  await waitFor(() => a.manager.hasConnection('beta') && b.manager.hasConnection('alpha'))
  assert.notEqual(a.manager.active.get('beta'), original, 're-authentication creates a new socket for the rotated peer')
  await sendAndExpect(a, {
    from: 'alpha', to: 'beta', messageId: 'msg-after-reset', receiverLabel: 'beta', events,
  })

  const withoutBeta = { ...withGamma, peers: { gamma: withGamma.peers.gamma } }
  const disconnectsBeforeRemoval = events.filter(event => event === 'alpha:disconnected:beta').length
  a.manager.updateConfig(withoutBeta)
  assert.equal(a.manager.hasConnection('beta'), false)
  assert.equal(
    events.filter(event => event === 'alpha:disconnected:beta').length,
    disconnectsBeforeRemoval + 1,
    'removing a peer reports its disconnected active socket so in-flight sends can settle',
  )
  assert.equal(a.manager.status().peers.some(peer => peer.peerId === 'beta'), false)
  await assert.rejects(a.manager.ensureConnection('beta'), /not configured/)
})

test('repeated peer rotation and no-op updates keep one active socket per peer without growth', async (t) => {
  const { a, b, events, configA } = await startPair(t, { aId: 'alpha', bId: 'beta' })
  await a.manager.ensureConnection('beta')
  await waitFor(() => a.manager.hasConnection('beta') && b.manager.hasConnection('alpha'))
  let active = a.manager.active.get('beta')
  for (let round = 0; round < 12; round += 1) {
    if (round % 2 === 0) {
      // Rotation detaches this peer only; the following send re-authenticates.
      a.manager.updateConfig(configA.transport, ['beta'])
      assert.equal(a.manager.hasConnection('beta'), false)
      await waitFor(() => !b.manager.hasConnection('alpha'))
      await a.manager.ensureConnection('beta')
      await waitFor(() => a.manager.hasConnection('beta') && b.manager.hasConnection('alpha'))
      const next = a.manager.active.get('beta')
      assert.notEqual(next, active, `round ${round} replaced only the rotated socket`)
      active = next
    } else {
      // Refreshing equivalent generic peer configuration is a no-op for sockets.
      a.manager.updateConfig(configA.transport)
      assert.equal(a.manager.active.get('beta'), active, `round ${round} preserved the active socket`)
    }
    await sendAndExpect(a, {
      from: 'alpha', to: 'beta', messageId: `msg-soak-${round}`, receiverLabel: 'beta', events,
    })
    await waitFor(() => a.manager.connections.size === 1 && b.manager.connections.size === 1)
    assert.equal(a.manager.active.size, 1)
    assert.equal(b.manager.active.size, 1)
  }
  assert.equal(a.manager.connections.size, 1)
  assert.equal(b.manager.connections.size, 1)
  assert.equal(a.logs.messages.some(message => message.includes(TOKEN_A)), false)
  assert.equal(b.logs.messages.some(message => message.includes(TOKEN_B)), false)
})

test('peer rotation closes an in-flight handshake that already resolved the old token', async (t) => {
  const clientPort = await getFreePort()
  const serverPort = await getFreePort()
  let currentToken = TOKEN_A
  let resolveCalls = 0
  let firstCaptureStarted
  let releaseFirstResolve
  const captured = new Promise(resolveCapture => { firstCaptureStarted = resolveCapture })
  const release = new Promise(resolveGate => { releaseFirstResolve = resolveGate })
  const serverConnections = []
  const server = createServer((socket) => {
    const connection = new PeerConnection({
      socket,
      role: 'acceptor',
      localNodeId: 'beta',
      timing: { ...TIMING },
      resolveToken: async () => {
        resolveCalls += 1
        const chosen = currentToken
        if (resolveCalls === 1) {
          firstCaptureStarted()
          await release
        }
        return chosen
      },
      onAppFrame: () => {},
    })
    serverConnections.push(connection)
    void connection.ready.catch(() => {})
  })
  await new Promise(resolve => server.listen({ host: '127.0.0.1', port: serverPort }, resolve))
  const clientConfig = nodeConfig('alpha', {
    listenPort: clientPort,
    peers: { beta: targetPeer(serverPort) },
  })
  const manager = new TransportManager({
    nodeId: 'alpha',
    transport: clientConfig.transport,
    resolveToken: async peerNodeId => peerNodeId === 'beta' ? currentToken : undefined,
    handlers: handlersFor('alpha', []),
    logger: memoryLogger().logger,
  })
  t.after(async () => {
    await manager.stop().catch(() => {})
    for (const connection of serverConnections) connection.close('local-close')
    await new Promise(resolve => server.close(resolve))
  })
  await manager.start()

  const firstAttempt = manager.ensureConnection('beta')
  await captured
  assert.equal(manager.hasConnection('beta'), false)
  assert.equal(serverConnections[0].authenticated, false)

  // The acceptor has already read the old token and is paused before replying.
  // Rotating the peer must close that pending client handshake so it cannot
  // authenticate later with the superseded credential.
  currentToken = TOKEN_B
  manager.updateConfig(clientConfig.transport, ['beta'])
  await assert.rejects(firstAttempt)
  releaseFirstResolve()
  await waitFor(() => serverConnections[0].closed.then(() => true))
  assert.equal(manager.hasConnection('beta'), false)
  assert.equal(manager.connections.size, 0)

  // A fresh attempt resolves the new token on both ends and becomes active.
  await manager.ensureConnection('beta')
  await waitFor(() => manager.hasConnection('beta')
    && serverConnections.some(connection => connection.authenticated))
  assert.equal(resolveCalls, 2)
  assert.equal(serverConnections.at(-1).authenticated, true)
})

test('pipelined frames wait for connection selection and losing duplicates dispatch nothing', async (t) => {
  const token = 'r'.repeat(32)
  const port = await getFreePort()
  const events = []
  const config = nodeConfig('beta', {
    listenPort: port,
    peers: { alpha: { tokenRef: 'PEER_TOKEN' } },
  })
  const node = makeManager(config, 'beta', events, token)
  t.after(async () => {
    await node.manager.stop()
  })
  await node.manager.start()

  const openRawInitiator = async () => {
    const socket = connect({ host: '127.0.0.1', port })
    const clientNonce = createNonce()
    let challengeResolve
    let challengeReject
    const challenge = new Promise((resolveChallenge, rejectChallenge) => {
      challengeResolve = resolveChallenge
      challengeReject = rejectChallenge
    })
    const decoder = new FrameDecoder(262144)
    socket.on('data', (chunk) => {
      try {
        for (const payload of decoder.push(chunk)) {
          const frame = JSON.parse(payload.toString('utf8'))
          if (frame.frame === 'challenge') challengeResolve(frame)
        }
      } catch (error) {
        challengeReject(error)
      }
    })
    socket.once('error', error => challengeReject(error))
    await new Promise((resolveConnect, rejectConnect) => {
      socket.once('connect', resolveConnect)
      socket.once('error', rejectConnect)
    })
    const hello = {
      v: 2,
      frame: 'hello',
      nodeId: 'alpha',
      nonce: clientNonce,
      proof: createProof(token, 'hello', {
        clientNodeId: 'alpha',
        serverNodeId: 'beta',
        clientNonce,
      }),
    }
    socket.write(encodeFrame(hello, 262144))
    const serverChallenge = await challenge
    return {
      socket,
      sendReadyAnd(appFrames = []) {
        const fields = {
          clientNodeId: 'alpha',
          serverNodeId: 'beta',
          clientNonce,
          serverNonce: serverChallenge.nonce,
        }
        const frames = [{
          v: 2,
          frame: 'ready',
          proof: createProof(token, 'ready', fields),
        }, ...appFrames]
        socket.write(Buffer.concat(frames.map(frame => encodeFrame(frame, 262144))))
      },
    }
  }

  const incumbent = await openRawInitiator()
  t.after(() => incumbent.socket.destroy())
  incumbent.sendReadyAnd()
  await waitFor(() => node.manager.hasConnection('alpha'))
  assert.equal(node.manager.connections.size, 1)

  const duplicate = await openRawInitiator()
  t.after(() => duplicate.socket.destroy())
  const duplicateClosed = new Promise(resolveClose => duplicate.socket.once('close', resolveClose))
  duplicate.sendReadyAnd([{
    v: 2,
    frame: 'message',
    envelope: makeEnvelope('msg-from-losing-duplicate', 'alpha', 'beta'),
  }])
  await duplicateClosed
  await new Promise(resolveDelay => setTimeout(resolveDelay, 20))
  assert.equal(events.some(event => event.includes('msg-from-losing-duplicate')), false)
  assert.equal(node.manager.hasConnection('alpha'), true)
  assert.equal(node.manager.connections.size, 1)

  // A winning connection with the same pipelined ready + message chunk must
  // still deliver its buffered application frame after selection activates it.
  incumbent.socket.destroy()
  await waitFor(() => !node.manager.hasConnection('alpha'))
  const winner = await openRawInitiator()
  t.after(() => winner.socket.destroy())
  winner.sendReadyAnd([{
    v: 2,
    frame: 'message',
    envelope: makeEnvelope('msg-from-winning-connection', 'alpha', 'beta'),
  }])
  await waitFor(() => events.includes('beta:envelope:alpha:msg-from-winning-connection'))
  assert.equal(node.manager.hasConnection('alpha'), true)
  assert.equal(node.manager.connections.size, 1)
})
