import type { Context } from '@deepseek-ai/cordis';
import type { SkillRegistration } from '@deepseek-ai/dsh-skill';
/**
 * Read and validate one package-local skill directory.
 * @param skillDir - absolute directory containing SKILL.md and optional references.
 * @returns a runtime skill registration.
 */
export declare function loadSkillDefinition(skillDir: string): Promise<SkillRegistration>;
/**
 * Load and register the package-local skill on the plugin's context.
 * @param ctx - plugin context owning the registration effect.
 * @param skillDir - package-local skill directory.
 * @returns the registration disposer while useful for tests.
 */
export declare function registerSkill(ctx: Context, skillDir: string): Promise<() => void>;
