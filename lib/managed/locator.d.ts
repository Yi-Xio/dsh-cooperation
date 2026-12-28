/**
 * Default discovery directory for a running instance, under the DSH home's
 * state category. Tests and isolated acceptance may redirect it explicitly.
 * @returns absolute locator directory derived from the effective DSH home.
 */
export declare function defaultLocatorDir(): string;
/**
 * Publish the private state directory location for a remote SSH helper running
 * as the same operating-system user. The locator contains no credentials.
 * @param locatorDir - DSH state directory for this plugin or an isolated test root.
 * @param stateDir - plugin private state directory.
 */
export declare function publishLocator(locatorDir: string, stateDir: string): Promise<void>;
/**
 * Remove only this installation's locator if it still points at its stateDir.
 * @param locatorDir - discovery directory.
 * @param stateDir - owning plugin private state directory.
 */
export declare function withdrawLocator(locatorDir: string, stateDir: string): Promise<void>;
