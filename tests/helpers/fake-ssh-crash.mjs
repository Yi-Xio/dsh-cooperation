#!/usr/bin/env node
// Deterministic stand-in for OpenSSH in the crash-recovery integration test.
// Relay mode runs the packaged helper for the remote DSH_HOME. Tunnel mode
// emulates the two loopback forwards and drops tunnel-reply frames after the
// first outbound message, keeping that send in flight for the forced kill.
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { createConnection, createServer } from 'node:net'

const EXPECTED_HOST = '__EXPECTED_HOST__'
const REMOTE_HOME = '__REMOTE_HOME__'
const args = process.argv.slice(2)
const tunnelMode = args.includes('-N')
const host = tunnelMode ? args.at(-1) : args.at(-2)
if (host !== EXPECTED_HOST) process.exit(3)

if (!tunnelMode) {
  const remoteCommand = args.at(-1)
  const result = spawnSync('/bin/sh', ['-c', remoteCommand], {
    stdio: 'inherit',
    env: { ...process.env, DSH_HOME: REMOTE_HOME },
  })
  process.exit(result.status ?? 1)
}

const forwardArgs = []
for (const flag of ['-L', '-R']) {
  const index = args.indexOf(flag)
  if (index < 0 || args[index + 1] === undefined) process.exit(4)
  const parts = args[index + 1].split(':')
  if (parts.length !== 4 || parts[0] !== '127.0.0.1' || parts[2] !== '127.0.0.1') process.exit(4)
  const bindPort = Number(parts[1])
  const targetPort = Number(parts[3])
  if (!Number.isInteger(bindPort) || !Number.isInteger(targetPort) || bindPort <= 0 || targetPort <= 0) process.exit(4)
  forwardArgs.push({ bindPort, targetPort })
}

const statsPath = process.env.REVIEW_CRASH_PROXY_STATS
let previousStats
if (typeof statsPath === 'string' && statsPath.length > 0) {
  try { previousStats = JSON.parse(readFileSync(statsPath, 'utf8')) } catch { /* first tunnel process */ }
}
const stats = {
  messageFrames: typeof previousStats?.messageFrames === 'number' ? previousStats.messageFrames : 0,
  droppedReplyBytes: typeof previousStats?.droppedReplyBytes === 'number' ? previousStats.droppedReplyBytes : 0,
}
function flushStats() {
  if (typeof statsPath === 'string' && statsPath.length > 0) {
    try { writeFileSync(statsPath, JSON.stringify(stats)) } catch { /* next event retries */ }
  }
}

const servers = []
const sockets = new Set()
function closeAll() {
  for (const socket of sockets) socket.destroy()
  for (const server of servers) server.close()
}

for (const { bindPort, targetPort } of forwardArgs) {
  const server = createServer((client) => {
    const upstream = createConnection({ host: '127.0.0.1', port: targetPort })
    sockets.add(client)
    sockets.add(upstream)
    let pending = Buffer.alloc(0)
    let blockReplies = false
    const destroyBoth = () => {
      client.destroy()
      upstream.destroy()
    }
    client.on('data', (chunk) => {
      pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk])
      while (pending.length >= 4) {
        const length = pending.readUInt32BE(0)
        if (length < 2 || length > 8 * 1024 * 1024 || pending.length < 4 + length) break
        const payload = pending.subarray(4, 4 + length)
        pending = pending.subarray(4 + length)
        try {
          const frame = JSON.parse(payload.toString('utf8'))
          if (frame.frame === 'message') {
            stats.messageFrames += 1
            if (stats.messageFrames === 1) blockReplies = true
            flushStats()
          }
        } catch {
          // Complete non-JSON frames still pass through unchanged.
        }
      }
      upstream.write(chunk)
    })
    upstream.on('data', (chunk) => {
      if (blockReplies) {
        stats.droppedReplyBytes += chunk.length
        flushStats()
        return
      }
      client.write(chunk)
    })
    client.on('error', destroyBoth)
    upstream.on('error', destroyBoth)
    client.on('close', () => { sockets.delete(client); upstream.destroy() })
    upstream.on('close', () => { sockets.delete(upstream); client.destroy() })
  })
  server.on('error', () => {
    closeAll()
    process.exit(2)
  })
  server.listen(bindPort, '127.0.0.1')
  servers.push(server)
}

const stop = () => {
  closeAll()
  process.exit(0)
}
process.on('SIGTERM', stop)
process.on('SIGINT', stop)
await new Promise(() => {})
