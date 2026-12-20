import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-session-query'
import type {} from '@deepseek-ai/dsh-workspace'
import { Config, resolveConfig, type Config as ConfigType } from './config.js'
import { ManagedCollaboration } from './managed/service.js'
import type { CollaborationLogger } from './runtime/collaboration.js'
import { registerSkill } from './skill/register.js'
import { createConnectTool } from './tools/connect.js'
import { createRetryTool } from './tools/retry.js'
import { createRemoveTool } from './tools/remove.js'
import { createSendTool } from './tools/send.js'
import { createStatusTool } from './tools/status.js'

/** Cordis plugin name. */
export const name = 'dsh-cooperation'

/** Host services required before this plugin can run. */
export const inject = [
  'tools',
  'skills',
  'agents',
  'sessionController',
  'workspaceRegistry',
  'sessionQuery',
  'credentials',
]

export { Config }

function loggerFor(ctx: Context): CollaborationLogger {
  return {
    info: message => ctx.logger.info(message),
    warn: message => ctx.logger.warn(message),
    error: message => ctx.logger.error(message),
  }
}

/**
 * Register the packaged review-execution collaboration skill and generic
 * cross-machine Session communication tools with automatic provisioning.
 * @param ctx - plugin context.
 * @param config - loader-validated plugin configuration.
 */
export async function apply(ctx: Context, config: ConfigType): Promise<void> {
  const resolved = resolveConfig(config)
  const logger = loggerFor(ctx)
  const managed = new ManagedCollaboration({
    ctx,
    stateDir: resolved.stateDir,
    baseConfig: resolved,
    logger,
    locatorDir: process.env.DSH_REVIEW_COLLAB_TEST_LOCATOR_DIR
      ?? join(homedir(), '.dsh', 'dsh-cooperation'),
    ...(process.env.DSH_REVIEW_COLLAB_TEST_SSH_COMMAND === undefined
      ? {}
      : { sshCommand: process.env.DSH_REVIEW_COLLAB_TEST_SSH_COMMAND }),
    ...(process.env.DSH_REVIEW_COLLAB_TEST_REMOTE_STATE_DIR === undefined
      ? {}
      : { remoteStateDir: process.env.DSH_REVIEW_COLLAB_TEST_REMOTE_STATE_DIR }),
    ...(process.env.DSH_REVIEW_COLLAB_TEST_REMOTE_LOCATOR_DIR === undefined
      ? {}
      : { remoteLocatorDir: process.env.DSH_REVIEW_COLLAB_TEST_REMOTE_LOCATOR_DIR }),
  })
  ctx.effect(() => () => managed.stop(), 'dsh-cooperation managed resources')
  let unregisterSkill: (() => void) | undefined
  try {
    await managed.start()
    const skillDirectory = fileURLToPath(
      new URL('../skill/review-execution-collaboration/', import.meta.url),
    )
    unregisterSkill = await registerSkill(ctx, skillDirectory)
    ctx.tools.register(createConnectTool(managed))
    ctx.tools.register(createSendTool(managed))
    ctx.tools.register(createRetryTool(managed))
    ctx.tools.register(createStatusTool(managed))
    ctx.tools.register(createRemoveTool(managed))
    logger.info('dsh-cooperation: activated generic remote Session messaging and collaboration skill')
  } catch (error) {
    unregisterSkill?.()
    await managed.stop()
    throw error
  }
}
