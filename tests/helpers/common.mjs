import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** Run a test body with a unique temporary directory and always remove it. */
export async function withTempDir(prefix, body) {
  const directory = await mkdtemp(join(tmpdir(), prefix))
  try {
    return await body(directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

/** Wait for an async condition using bounded polling. */
export async function waitFor(predicate, { timeoutMs = 3000, intervalMs = 5 } = {}) {
  const started = Date.now()
  let lastError
  while (Date.now() - started < timeoutMs) {
    try {
      if (await predicate()) return
    } catch (error) {
      lastError = error
    }
    await new Promise(resolve => setTimeout(resolve, intervalMs))
  }
  throw lastError instanceof Error ? lastError : new Error('timed out waiting for condition')
}

/** Create a logger that retains messages for assertions. */
export function memoryLogger() {
  const messages = []
  return {
    messages,
    logger: {
      info: message => messages.push(`info: ${message}`),
      warn: message => messages.push(`warn: ${message}`),
      error: message => messages.push(`error: ${message}`),
    },
  }
}

/** Reserve an ephemeral loopback port and release it for the caller to configure. */
export async function getFreePort(host = '127.0.0.1') {
  const server = createServer()
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen({ host, port: 0 }, () => resolve())
    })
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('no TCP address')
    return address.port
  } finally {
    await new Promise(resolve => server.close(() => resolve()))
  }
}

/** Prove that a loopback port can be bound, then release it. */
export async function assertPortAvailable(host, port) {
  const server = createServer()
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen({ host, port }, () => resolve())
    })
  } finally {
    await new Promise(resolve => server.close(() => resolve()))
  }
}
