import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const FRONTMATTER_KEY = /^([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/;
const KNOWN_KEYS = new Set(['name', 'description', 'whenToUse']);
function parseScalar(raw, key) {
    const value = raw.trim();
    if (value === '')
        throw new Error(`skill frontmatter field "${key}" must have a scalar value`);
    if (value.startsWith("'") && value.endsWith("'")) {
        return value.slice(1, -1).replace(/''/g, "'");
    }
    if (value.startsWith('"') && value.endsWith('"')) {
        let parsed;
        try {
            parsed = JSON.parse(value);
        }
        catch {
            throw new Error(`skill frontmatter field "${key}" has an invalid quoted string`);
        }
        if (typeof parsed !== 'string') {
            throw new Error(`skill frontmatter field "${key}" must be a string`);
        }
        return parsed;
    }
    if (value === '|' || value === '>') {
        throw new Error(`skill frontmatter field "${key}" must use a single-line scalar`);
    }
    return value;
}
function parseFrontmatter(text) {
    const normalized = text.replace(/\r\n/g, '\n');
    const lines = normalized.split('\n');
    if (lines[0] !== '---')
        throw new Error('skill document must start with YAML frontmatter');
    const end = lines.indexOf('---', 1);
    if (end === -1)
        throw new Error('skill frontmatter is not closed');
    const fields = new Map();
    for (let index = 1; index < end; index += 1) {
        const line = lines[index] ?? '';
        if (line.trim() === '' || line.trimStart().startsWith('#'))
            continue;
        const match = FRONTMATTER_KEY.exec(line);
        if (match === null)
            throw new Error(`skill frontmatter line ${index + 1} is not a key: value pair`);
        const key = match[1] ?? '';
        if (!KNOWN_KEYS.has(key))
            throw new Error(`skill frontmatter field "${key}" is not supported`);
        if (fields.has(key))
            throw new Error(`skill frontmatter field "${key}" is duplicated`);
        fields.set(key, parseScalar(match[2] ?? '', key));
    }
    const name = fields.get('name');
    const description = fields.get('description');
    if (name === undefined || description === undefined) {
        throw new Error('skill frontmatter requires name and description');
    }
    if (!SKILL_NAME.test(name))
        throw new Error('skill name must use kebab-case');
    const content = lines.slice(end + 1).join('\n').replace(/^\n+/, '');
    if (content.trim() === '')
        throw new Error('skill document has no instruction body');
    const whenToUse = fields.get('whenToUse');
    return {
        name,
        description,
        ...(whenToUse === undefined ? {} : { whenToUse }),
        content,
    };
}
/**
 * Read and validate one package-local skill directory.
 * @param skillDir - absolute directory containing SKILL.md and optional references.
 * @returns a runtime skill registration.
 */
export async function loadSkillDefinition(skillDir) {
    const directory = resolve(skillDir);
    const path = join(directory, 'SKILL.md');
    let text;
    try {
        text = await readFile(path, 'utf8');
    }
    catch {
        throw new Error('could not read the packaged review collaboration skill');
    }
    const parsed = parseFrontmatter(text);
    return {
        name: parsed.name,
        description: parsed.description,
        ...(parsed.whenToUse === undefined ? {} : { whenToUse: parsed.whenToUse }),
        content: parsed.content,
        path,
        source: 'runtime',
        invocation: { modelInvocable: true, userInvocable: true },
        resourceBase: { kind: 'directory', path: directory },
    };
}
/**
 * Load and register the package-local skill on the plugin's context.
 * @param ctx - plugin context owning the registration effect.
 * @param skillDir - package-local skill directory.
 * @returns the registration disposer while useful for tests.
 */
export async function registerSkill(ctx, skillDir) {
    const skill = await loadSkillDefinition(skillDir);
    return ctx.skills.register(skill);
}
//# sourceMappingURL=register.js.map