import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { resolveRuntimeConfig } from '../../lib/config.js'
import { CollaborationRuntime } from '../../lib/runtime/collaboration.js'
import { MemoryStateStore, StateRepository } from '../../lib/state/store.js'
import { TransportManager } from '../../lib/transport/manager.js'
import { assertPortAvailable, getFreePort, memoryLogger } from '../helpers/common.mjs'

const STATE_DIR = join(tmpdir(), 'dsh-review-collab-runtime-transport-test')
const TOKEN = 'c'.repeat(32)

class RecordingGateway {
  constructor(label) {
    this.label = label
    this.deliveries = []
  }

  async deliver(request) {
    this.deliveries.push({
      envelope: structuredClone(request.envelope),
      allowResume: request.allowResume,
    })
    return {
      status: 'delivered',
      deliveredMessageId: `${this.label}-${this.deliveries.length}`,
    }
  }
}

function nodeConfig(nodeId, listenPort, peerId, peerPort) {
  return resolveRuntimeConfig({
    stateDir: STATE_DIR,
    nodeId,
    transport: {
      listen: { host: '127.0.0.1', port: listenPort },
      peers: {
        [peerId]: {
          tokenRef: 'PEER_TOKEN',
          connect: { host: '127.0.0.1', port: peerPort },
        },
      },
      connectTimeoutMs: 500,
      handshakeTimeoutMs: 500,
      heartbeatIntervalMs: 100,
      idleTimeoutMs: 500,
      ackTimeoutMs: 2000,
      maxMessagesPerMinute: 1000,
    },
    links: [
      {
        id: 'lnk-1',
        local: { nodeId, sessionId: nodeId === 'mac' ? 'mac-session' : 'win-session' },
        remote: { nodeId: peerId, sessionId: peerId === 'mac' ? 'mac-session' : 'win-session' },
        allowResume: false,
      },
    ],
  })
}

async function startNode(t, config, store, gateway, logs) {
  const repository = await StateRepository.open(store, { retentionDays: 30 })
  let manager
  const runtime = new CollaborationRuntime({
    config,
    repository,
    gateway,
    transportFactory: (handlers) => {
      manager = new TransportManager({
        nodeId: config.nodeId,
        transport: config.transport,
        resolveToken: async peerNodeId => (
          peerNodeId in config.transport.peers ? TOKEN : undefined
        ),
        handlers,
        logger: logs.logger,
      })
      return manager
    },
    logger: logs.logger,
  })
  t.after(() => runtime.stop())
  await runtime.start()
  assert.ok(manager !== undefined)
  return { runtime, repository, manager }
}

function sendInput(senderSessionId, message) {
  return {
    linkId: 'lnk-1',
    senderSessionId,
    message,
    signal: new AbortController().signal,
  }
}

test('real runtime and transport connect on demand, exchange arbitrary text both ways, and reconnect after restart', async (t) => {
  const macPort = await getFreePort()
  const winPort = await getFreePort()
  const macConfig = nodeConfig('mac', macPort, 'win', winPort)
  const winConfig = nodeConfig('win', winPort, 'mac', macPort)
  const macStore = new MemoryStateStore()
  const winStore = new MemoryStateStore()
  const macGateway = new RecordingGateway('mac')
  const winGateway = new RecordingGateway('win')
  const macLogs = memoryLogger()
  const winLogs = memoryLogger()

  const mac = await startNode(t, macConfig, macStore, macGateway, macLogs)
  const win = await startNode(t, winConfig, winStore, winGateway, winLogs)
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(mac.manager.hasConnection('win'), false)
  assert.equal(win.manager.hasConnection('mac'), false)
  assert.equal(mac.manager.status().peers[0].state, 'waiting')
  assert.equal(win.manager.status().peers[0].state, 'waiting')
  assert.ok(mac.manager.status().listening !== undefined)
  assert.ok(win.manager.status().listening !== undefined)

  // Local Session on mac speaks first without a manually established connection.
  const instruction = await mac.runtime.send(
    sendInput('mac-session', 'Any plain text can be sent; the plugin does not classify it.'),
  )
  assert.equal(instruction.status, 'accepted')
  assert.equal(instruction.receipt?.targetSessionId, 'win-session')
  assert.equal(winGateway.deliveries.length, 1)
  assert.equal('type' in winGateway.deliveries[0].envelope, false)
  assert.equal(winGateway.deliveries[0].envelope.content, 'Any plain text can be sent; the plugin does not classify it.')
  assert.equal(mac.manager.hasConnection('win'), true)
  assert.equal(win.manager.hasConnection('mac'), true)
  assert.equal(mac.manager.connections.size, 1)
  assert.equal(win.manager.connections.size, 1)

  // The other side replies on the same connection; the listener side does not dial.
  const handoff = await win.runtime.send(
    sendInput('win-session', 'Plain reply text in the opposite direction.'),
  )
  assert.equal(handoff.status, 'accepted')
  assert.equal(handoff.receipt?.targetSessionId, 'mac-session')
  assert.equal(macGateway.deliveries.length, 1)
  assert.equal('type' in macGateway.deliveries[0].envelope, false)
  assert.equal(macGateway.deliveries[0].envelope.content, 'Plain reply text in the opposite direction.')
  assert.equal(mac.manager.connections.size, 1)
  assert.equal(win.manager.connections.size, 1)
  assert.equal(win.runtime.statusFor('win-session').peers[0].connected, true)
  assert.equal(mac.runtime.statusFor('mac-session').links[0].counts.outbox.accepted, 1)

  // Simulate both DSH hosts restarting: sockets disappear, durable message state stays.
  await win.runtime.stop()
  await mac.runtime.stop()
  assert.equal(mac.manager.hasConnection('win'), false)
  assert.equal(win.manager.hasConnection('mac'), false)

  const macAgain = await startNode(t, macConfig, macStore, macGateway, macLogs)
  const winAgain = await startNode(t, winConfig, winStore, winGateway, winLogs)
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(macAgain.manager.hasConnection('win'), false)
  assert.equal(winAgain.manager.hasConnection('mac'), false)
  assert.equal(macAgain.manager.status().peers[0].state, 'waiting')
  assert.equal(winAgain.manager.status().peers[0].state, 'waiting')

  // The remote-side Session resumes and auto-dials from the normally listening side.
  const followUp = await winAgain.runtime.send(
    sendInput('win-session', 'Resuming with a new plain-text message.'),
  )
  assert.equal(followUp.status, 'accepted')
  assert.equal(macGateway.deliveries.length, 2)
  assert.equal(macGateway.deliveries[1].envelope.content, 'Resuming with a new plain-text message.')
  assert.equal(macAgain.manager.hasConnection('win'), true)
  assert.equal(winAgain.manager.hasConnection('mac'), true)
  assert.equal(macAgain.manager.connections.size, 1)
  assert.equal(winAgain.manager.connections.size, 1)

  // The mac Session replies over the same socket.
  const acceptance = await macAgain.runtime.send(
    sendInput('mac-session', 'Another plain-text reply from mac.'),
  )
  assert.equal(acceptance.status, 'accepted')
  assert.equal(winGateway.deliveries.length, 2)
  assert.equal(winGateway.deliveries[1].envelope.content, 'Another plain-text reply from mac.')
  assert.equal(winAgain.manager.connections.size, 1)
  assert.equal(macAgain.manager.connections.size, 1)
  assert.equal(winAgain.runtime.statusFor('win-session').links[0].counts.inbox.delivered, 2)

  await winAgain.runtime.stop()
  await macAgain.runtime.stop()
  assert.equal(macAgain.manager.hasConnection('win'), false)
  assert.equal(winAgain.manager.hasConnection('mac'), false)
  assert.equal(macLogs.messages.some(message => message.includes(TOKEN)), false)
  assert.equal(winLogs.messages.some(message => message.includes(TOKEN)), false)
  await assertPortAvailable('127.0.0.1', macPort)
  await assertPortAvailable('127.0.0.1', winPort)
})

test('removing a peer settles an in-flight outbound send as unknown without waiting for ACK timeout', async (t) => {
  const macPort = await getFreePort()
  const winPort = await getFreePort()
  const macConfig = nodeConfig('mac', macPort, 'win', winPort)
  const winConfig = nodeConfig('win', winPort, 'mac', macPort)
  const macStore = new MemoryStateStore()
  const winStore = new MemoryStateStore()
  const macGateway = new RecordingGateway('mac')
  const winGateway = new RecordingGateway('win')
  const macLogs = memoryLogger()
  const winLogs = memoryLogger()

  const mac = await startNode(t, macConfig, macStore, macGateway, macLogs)
  const win = await startNode(t, winConfig, winStore, winGateway, winLogs)

  // Hold the target's inbox insertion so the sender stays in flight with no
  // acknowledgement while its link and peer are removed locally.
  const originalDeliver = winGateway.deliver.bind(winGateway)
  let deliveryStarted
  let releaseDelivery
  const started = new Promise((resolve) => { deliveryStarted = resolve })
  winGateway.deliver = async (request) => {
    const outcome = await originalDeliver(request)
    deliveryStarted()
    return await new Promise((resolve) => { releaseDelivery = () => resolve(outcome) })
  }

  const removedConfig = {
    ...macConfig,
    transport: { ...macConfig.transport, peers: {} },
    links: [],
  }
  let timer
  try {
    const sender = mac.runtime.send(sendInput('mac-session', 'In flight while the link is revoked.'))
    await started
    assert.equal(mac.manager.hasConnection('win'), true)

    mac.runtime.updateConfig(removedConfig)
    const result = await Promise.race([
      sender,
      new Promise((_resolve, reject) => {
        // The configured ACK timeout is 2000 ms; disconnect handling must be
        // immediate rather than waiting for that timer.
        timer = setTimeout(() => reject(new Error('in-flight send waited for ACK timeout after peer removal')), 750)
      }),
    ])
    assert.equal(result.status, 'unknown')
    assert.equal(result.error?.code, 'PEER_DISCONNECTED')
  } finally {
    clearTimeout(timer)
    releaseDelivery?.()
  }
  assert.equal(mac.manager.hasConnection('win'), false)
  assert.throws(
    () => mac.runtime.statusFor('mac-session'),
    /not the local endpoint of any configured link/,
  )
})
