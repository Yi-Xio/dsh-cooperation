#!/usr/bin/env node
// Test-only SSH-shaped child that records its PID and binds the two loopback
// forward ports. It lets the unit test kill it unexpectedly and observe the
// owning TunnelManager restart a fresh child.
import { writeFileSync } from 'node:fs'
import { createServer } from 'node:net'

const PID_FILE = '__PID_FILE__'
const ignoreTermination = '__IGNORE_SIGTERM__' === '1'
const args = process.argv.slice(2)
const forward = (flag) => {
  const index = args.indexOf(flag)
  if (index < 0) process.exit(4)
  const parts = args[index + 1].split(':')
  if (parts.length !== 4 || parts[0] !== '127.0.0.1' || parts[2] !== '127.0.0.1') process.exit(4)
  return Number(parts[1])
}
const ports = [forward('-L'), forward('-R')]
const servers = []
let ready = 0
let failed = false
function fail() {
  if (failed) return
  failed = true
  for (const server of servers) server.close()
  process.exit(2)
}
for (const port of ports) {
  const server = createServer(socket => socket.destroy())
  server.once('error', fail)
  server.listen({ host: '127.0.0.1', port }, () => {
    ready += 1
    if (ready === ports.length) writeFileSync(PID_FILE, String(process.pid), 'utf8')
  })
  servers.push(server)
}
const stop = () => {
  if (ignoreTermination) return
  for (const server of servers) server.close()
  process.exit(0)
}
process.on('SIGTERM', stop)
process.on('SIGINT', stop)
await new Promise(() => {})
