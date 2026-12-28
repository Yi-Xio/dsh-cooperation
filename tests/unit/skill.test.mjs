import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadSkillDefinition, registerSkill } from '../../lib/skill/register.js'
import { SEND_OUTPUT } from '../../lib/tools/send-output.js'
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
  assert.match(skill.content, /session_remote_status/)
  assert.match(skill.content, /session_remote_retry/)
  assert.match(skill.content, /session_remote_remove/)
  assert.match(skill.content, /session_inspect/)
  assert.match(skill.content, /session_create/)
  assert.match(skill.content, /session_rename/)
  assert.match(skill.content, /查询是被动的/)
  assert.match(skill.content, /初始提示由运行时标明来自调用方 Agent Session，不是目标机用户输入/)
  assert.match(skill.content, /同一\*\*编号、\*\*完全相同\*\*的原始参数重试/)
  assert.match(skill.content, /显式撤销已登记的自动链接后，重试不会暗中重建链接/)
  assert.match(skill.content, /远端请求发出后超时、断线或取消可能已生效，须报告结果未知/)
  assert.match(skill.content, /仅当本次调用确认在标题提交前失败，且此前没有未确认的改名尝试时/)
  assert.match(skill.content, /创建确认成功时目标在 `target`，提供的标题阶段成功时实际标题在 `stages\.title\.title`/)
  assert.match(skill.content, /后来同编号重试遇到目标归档等确定拒绝，插件仍会保持对应阶段 `unknown` 和稳定未知码/)
  assert.match(skill.content, /即使直接改名的新一次调用返回确定错误，也不能据此声称此前未改名/)
  assert.match(skill.content, /`session_remote_send\/retry` 的 `status` 只有 `accepted`、`unknown`、`rejected`/)
  assert.match(skill.content, /`duplicate` 不是独立状态/)
  assert.match(skill.content, /本机原生 `session_send_message` 没有幂等编号/)
  assert.match(skill.content, /模型可见的错误文本以 `\[CODE\]` 标明稳定错误码/)
  assert.match(skill.content, /## 一、传输层使用/)
  assert.match(skill.content, /## 二、审核—执行业务分工/)
  assert.match(skill.content, /发送方 Session ID：/)
  assert.match(skill.content, /接收方 Session ID：/)
  assert.match(skill.content, /任务编号：/)
  assert.match(skill.content, /需要回复：是\/否/)
  assert.match(skill.content, /本 bundle 在 Web profile 中自动启用该原生工具/)
  assert.match(skill.content, /启用是 profile 级的/)
  assert.match(skill.content, /包括 subagent/)
  assert.match(skill.content, /任务编号是一次协作的稳定标识/)
  assert.match(skill.content, /需要执行侧回复时，审核侧必须在给执行侧的要求正文中明确说明完成工作后应回复什么/)
  assert.match(skill.content, /直接结束当前轮，不在本回合轮询、调用等待工具或重复查询状态/)
  assert.match(skill.content, /正文不设固定格式或模板/)
  assert.match(skill.content, /消息头缺失、取值或格式无效/)
  assert.match(skill.content, /不猜测补全、改写编号或自行归入其他任务/)
  assert.match(skill.content, /纯文本约定，插件不解析/)
  assert.match(skill.content, /实际来源 Session、链接和消息编号才是身份与路由的权威信息/)
  assert.match(skill.content, /用户纠正角色或换任务不需要重连或换凭据/)
  assert.equal(skill.content.includes('review_collaboration_'), false)
  assert.equal(skill.content.includes('message-types.md'), false)
  assert.doesNotMatch(skill.content, /`(?:instruction|handoff|revision|acceptance|supplement|pause|blocked|resume)`/)
})

test('shipped references split transport usage from review-execution duties without message labels', async () => {
  const directory = join(skillDir, 'references')
  const files = (await readdir(directory)).filter(name => name.endsWith('.md'))
  assert.deepEqual(files.sort(), ['review-execution.md', 'transport-usage.md'])
  const text = (await Promise.all(files.map(name => readFile(join(directory, name), 'utf8')))).join('\n')
  assert.equal(text.includes('review_collaboration_'), false)
  assert.equal(text.includes('message-types.md'), false)
  assert.match(text, /同一个 DSH Web Session 控制器/)
  assert.match(text, /插件不解析、不校验/)
  assert.match(text, /不受审核—执行角色或当前工作区限制/)
  assert.match(text, /正文没有固定格式或模板/)
  assert.match(text, /业务消息头由模型按主 skill 书写和核对/)
  assert.match(text, /session_remote_remove/)
  assert.match(text, /link_id/)
  assert.match(text, /轮换/)
  assert.match(text, /local_credential_revoked/)
  assert.match(text, /peer_notified:false/)
  assert.match(text, /持续授权/)
  assert.match(text, /实际观察或实际运行得到的结果写成事实/)
  assert.match(text, /审核侧不得只设置回复标记就结束回合/)
  assert.match(text, /Session 空闲后不会自行产生超时回合/)
  assert.match(text, /不返回完整历史或最后答复/)
  assert.match(text, /未加载时 `readable:false`/)
  assert.match(text, /原生实现会为改名加载冷会话/)
  assert.match(text, /truncated:true/)
  assert.match(text, /发送后超时、断线或取消/)
  assert.match(text, /不冒充目标机本地用户/)
  assert.match(text, /`LINK_REVOKED`/)
  assert.match(text, /`REMOTE_UNSUPPORTED`/)
  assert.match(text, /仅当本次调用确认在标题提交前失败，且此前没有未确认的改名尝试时/)
  assert.match(text, /空白、仅控制字符或规范化后无可见文本返回 `TITLE_INVALID`/)
  assert.match(text, /只证明这次尝试未提交，不能证明此前没有改名/)
  assert.match(text, /保持该阶段 `unknown` 和稳定未知码/)
  assert.match(text, /错误码要结合所在字段和阶段状态理解/)
  assert.deepEqual(SEND_OUTPUT.properties.status.enum, ['accepted', 'unknown', 'rejected'])
  assert.equal(SEND_OUTPUT.properties.duplicate.type, 'boolean')
  assert.match(text, /报错或取消不等于未发送/)
  assert.match(text, /`status: accepted` 且 `duplicate: true`/)
  assert.match(text, /`duplicate` 不是 `status` 的取值/)
  assert.match(text, /没有任何远端链接时会报错/)
  assert.match(text, /`links\[\]`：`id` 是链接编号/)
  assert.match(text, /不是独立的 `duplicate` 状态/)
  assert.match(text, /`LINK_REPLACED`/)
  assert.match(text, /抛出型错误文本为 `Error: \[CODE\] 说明`/)
  assert.equal(text.includes('委托'), false)
  assert.doesNotMatch(text, /`(?:instruction|handoff|revision|acceptance|supplement|pause|blocked|resume)`/)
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
