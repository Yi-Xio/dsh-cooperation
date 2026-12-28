import { randomBytes } from 'node:crypto'
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { dshPath } from '@deepseek-ai/dsh-home-paths'

interface LocatorDocument {
  version: 1
  stateDir: string
}

function locatorDirValid(value: string): boolean {
  return value.trim().length > 0
}

/**
 * Default discovery directory for a running instance, under the DSH home's
 * state category. Tests and isolated acceptance may redirect it explicitly.
 * @returns absolute locator directory derived from the effective DSH home.
 */
export function defaultLocatorDir(): string {
  return dshPath('state', 'dsh-cooperation')
}

/**
 * Publish the private state directory location for a remote SSH helper running
 * as the same operating-system user. The locator contains no credentials.
 * @param locatorDir - DSH state directory for this plugin or an isolated test root.
 * @param stateDir - plugin private state directory.
 */
export async function publishLocator(locatorDir: string, stateDir: string): Promise<void> {
  if (!locatorDirValid(locatorDir)) throw new Error('managed locator directory is invalid')
  await mkdir(locatorDir, { recursive: true, mode: 0o700 })
  const temp = join(locatorDir, `.locator-${process.pid}-${randomBytes(8).toString('hex')}.tmp`)
  let wrote = false
  try {
    const handle = await open(temp, 'w', 0o600)
    wrote = true
    try {
      const document: LocatorDocument = { version: 1, stateDir }
      await handle.writeFile(JSON.stringify(document))
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(temp, join(locatorDir, 'locator.json'))
    wrote = false
  } catch {
    if (wrote) await unlink(temp).catch(() => {})
    throw new Error('could not publish collaboration discovery locator')
  }
}

/**
 * Remove only this installation's locator if it still points at its stateDir.
 * @param locatorDir - discovery directory.
 * @param stateDir - owning plugin private state directory.
 */
export async function withdrawLocator(locatorDir: string, stateDir: string): Promise<void> {
  if (!locatorDirValid(locatorDir)) return
  const file = join(locatorDir, 'locator.json')
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8')) as Partial<LocatorDocument>
    if (parsed.stateDir !== stateDir) return
    await unlink(file)
  } catch {
    // Missing or replaced locator is not ours to remove.
  }
}
