/**
 * Publish the private state directory location for a remote SSH helper running
 * as the same operating-system user. The locator contains no credentials.
 * @param locatorDir - stable discovery directory under the user home or isolated test root.
 * @param stateDir - plugin private state directory.
 */
export declare function publishLocator(locatorDir: string, stateDir: string): Promise<void>;
/**
 * Remove only this installation's locator if it still points at its stateDir.
 * @param locatorDir - discovery directory.
 * @param stateDir - owning plugin private state directory.
 */
export declare function withdrawLocator(locatorDir: string, stateDir: string): Promise<void>;
