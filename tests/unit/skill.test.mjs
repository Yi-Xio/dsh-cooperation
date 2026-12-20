import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadSkillDefinition, registerSkill } from '../../lib/skill/register.js'
import { withTempDir } from '../helpers/common.mjs'

const packageRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)))
const skillDir = join(packageRoot, 'skill', 'review-execution-collaboration')

test('packaged skill exposes a runtime registration with its resource base', async () => {
  const skill = await loadSkillDefinition(skillDir)
  assert.equal(skill.name, 'review-execution-collaboration')
  assert.match(skill.description, /审核侧与执行侧/)
  assert.equal(skill.invocation?.modelInvocable, true)
  assert.equal(skill.invocation?.userInvocable, true)
  assert.equal(skill.resourceBase?.kind, 'directory')
  assert.equal(skill.resourceBase?.path, skillDir)
  assert.equal(skill.path, join(skillDir, 'SKILL.md'))
  assert.match(skill.content, /session_send_message/)
  assert.match(skill.content, /session_remote_send/)
  assert.match(skill.content, /session_remote_connect/)
  assert.match(skill.content, /session_remote_remove/)
  assert.match(skill.content, /PAIRING_BUSY/)
  assert.match(skill.content, /不理解也不强制/)
  assert.match(skill.content, /都是模型应遵守的协作规则/)
  assert.match(skill.content, /不调用 `connect`，不换链接/)
  assert.match(skill.content, /link_id/)
  assert.equal(skill.content.includes('review_collaboration_'), false)
})

test('shipped references keep recommendation-only workflow labels separate from generic transport', async () => {
  const directory = join(skillDir, 'references')
  const files = (await readdir(directory)).filter(name => name.endsWith('.md'))
  assert.deepEqual(files.sort(), ['delivery-and-status.md', 'message-types.md', 'security-and-authority.md'])
  const text = (await Promise.all(files.map(name => readFile(join(directory, name), 'utf8')))).join('\n')
  assert.equal(text.includes('review_collaboration_'), false)
  assert.match(text, /业务阶段/)
  assert.match(text, /不会因角色与标签不符而拒绝/)
  assert.match(text, /不接收、校验或执行/)
  assert.match(text, /session_remote_remove/)
  assert.match(text, /轮换/)
  assert.match(text, /双端完成/)
  assert.match(text, /不能因此获得本侧授权/)
})

test('skill registration returns the provider disposer and passes the definition through', async () => {
  let registered
  const disposers = []
  const ctx = {
    skills: {
      register(skill) {
        registered = skill
        return () => disposers.push('disposed')
      },
    },
  }
  const dispose = await registerSkill(ctx, skillDir)
  assert.equal(registered.name, 'review-execution-collaboration')
  assert.equal(typeof dispose, 'function')
  dispose()
  assert.deepEqual(disposers, ['disposed'])
})

test('skill loader rejects missing, malformed, duplicate, and unsupported frontmatter', async () => {
  await withTempDir('dsh-review-collab-skill-', async (directory) => {
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'SKILL.md'), '# no frontmatter', 'utf8')
    await assert.rejects(() => loadSkillDefinition(directory), /must start with YAML frontmatter/)

    await writeFile(
      join(directory, 'SKILL.md'),
      '---\nname: review-execution-collaboration\ndescription: test\nname: duplicate\n---\nbody\n',
      'utf8',
    )
    await assert.rejects(() => loadSkillDefinition(directory), /duplicated/)

    await writeFile(
      join(directory, 'SKILL.md'),
      '---\nname: review-execution-collaboration\ndescription: test\nowner: someone\n---\nbody\n',
      'utf8',
    )
    await assert.rejects(() => loadSkillDefinition(directory), /not supported/)

    await writeFile(
      join(directory, 'SKILL.md'),
      '---\nname: Review Execution\ndescription: test\n---\nbody\n',
      'utf8',
    )
    await assert.rejects(() => loadSkillDefinition(directory), /kebab-case/)

    await writeFile(
      join(directory, 'SKILL.md'),
      '---\nname: review-execution-collaboration\ndescription: test\n---\n',
      'utf8',
    )
    await assert.rejects(() => loadSkillDefinition(directory), /no instruction body/)
  })
})
