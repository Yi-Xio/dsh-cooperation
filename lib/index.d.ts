import type { Context } from '@deepseek-ai/cordis';
import { Config, type Config as ConfigType } from './config.js';
/** Cordis plugin name. */
export declare const name = "dsh-cooperation";
/** Host services required before this plugin can run. */
export declare const inject: string[];
export { Config };
/**
 * Register the packaged review-execution collaboration skill and generic
 * cross-machine Session communication tools with automatic provisioning.
 * @param ctx - plugin context.
 * @param config - loader-validated plugin configuration.
 */
export declare function apply(ctx: Context, config: ConfigType): Promise<void>;
