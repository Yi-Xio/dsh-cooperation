#!/usr/bin/env node
// Deterministic stand-in for the OpenSSH client in the same-machine managed
// integration test. Relay mode runs the packaged remote loader with the
// target host's DSH_HOME; -N mode emulates the two loopback TCP forwards.
import { spawnSync } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { createConnection, createServer } from 'node:net'
import { join } from 'node:path'

const EXPECTED_HOST = '__EXPECTED_HOST__'
const REMOTE_HOME = '__REMOTE_HOME__'
// Optional fault-injection markers are only substituted by isolated tests.
const FAIL_TUNNEL_MARKER = '__FAIL_TUNNEL_MARKER__'
const HANG_REMOVE_MARKER = '__HANG_REMOVE_MARKER__'
const HANG_REMOVE_PID_FILE = '__HANG_REMOVE_PID_FILE__'
const args = process.argv.slice(2)
const tunnelMode = args.includes('-N')
const host = tunnelMode ? args.at(-1) : args.at(-2)
if (host !== EXPECTED_HOST) process.exit(3)

function relayAction(remoteCommand) {
  const outer = /Buffer\.from\('([^']+)',\s*'base64'\)\.toString\(\)/.exec(remoteCommand)
  if (outer === null) return null
  try {
    const program = Buffer.from(outer[1], 'base64').toString('utf8')
    const inner = /Buffer\.from\('([^']+)',\s*'base64'\)/.exec(program)
    if (inner === null) return null
    const payload = JSON.parse(Buffer.from(inner[1], 'base64').toString('utf8'))
    return typeof payload?.req?.action === 'string' ? payload.req.action : null
  } catch {
    return null
  }
}

if (tunnelMode && FAIL_TUNNEL_MARKER !== '__FAIL_TUNNEL_MARKER__'
  && existsSync(FAIL_TUNNEL_MARKER)) {
  process.stderr.write('simulated SSH forwarding failure\n')
  process.exit(5)
}

if (!tunnelMode && HANG_REMOVE_MARKER !== '__HANG_REMOVE_MARKER__'
  && existsSync(HANG_REMOVE_MARKER)) {
  if (HANG_REMOVE_PID_FILE !== '__HANG_REMOVE_PID_FILE__') {
    writeFileSync(HANG_REMOVE_PID_FILE, String(process.pid))
  }
  setInterval(() => {}, 1000)
  await new Promise(() => {})
}

if (!tunnelMode) {
  const remoteCommand = args.at(-1)
  const action = relayAction(remoteCommand)
  const result = spawnSync('/bin/sh', ['-c', remoteCommand], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, DSH_HOME: REMOTE_HOME },
  })
  const dropOnce = process.env.DSH_TEST_FAKE_SSH_DROP_ONCE
  const dropState = process.env.DSH_TEST_FAKE_SSH_DROP_STATE
  if (typeof dropOnce === 'string' && dropOnce === action && typeof dropState === 'string') {
    const marker = join(dropState, `dropped-${action}`)
    if (!existsSync(marker)) {
      writeFileSync(marker, 'dropped once\n')
      process.exit(result.status ?? 1)
    }
  }
  if (result.stdout !== undefined) process.stdout.write(result.stdout)
  if (result.stderr !== undefined) process.stderr.write(result.stderr)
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

const servers = []
const sockets = new Set()
let failed = false

function closeAll() {
  for (const socket of sockets) socket.destroy()
  for (const server of servers) server.close()
}

for (const { bindPort, targetPort } of forwardArgs) {
  const server = createServer((client) => {
    sockets.add(client)
    const upstream = createConnection({ host: '127.0.0.1', port: targetPort })
    sockets.add(upstream)
    const destroyBoth = () => {
      client.destroy()
      upstream.destroy()
    }
    client.on('error', destroyBoth)
    upstream.on('error', destroyBoth)
    client.on('close', () => {
      sockets.delete(client)
      upstream.destroy()
    })
    upstream.on('close', () => {
      sockets.delete(upstream)
      client.destroy()
    })
    client.pipe(upstream)
    upstream.pipe(client)
  })
  server.on('error', () => {
    failed = true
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
