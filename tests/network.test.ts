// The plugin's promise: it never sends anything off the machine. The only request it can make of its own is the
// keep-warm fork, to Claude on the person's own account, and only with warm_cache switched on.
// scripts/check-network.sh holds the same line over the source, through what `claude plugin validate` reads.
import type { On } from 'claude-code'
import { expect, test, type Engine } from 'claude-code/testing'
import { DATA, OFFER_EXPLORE, PROMPT, SPAWN, START, chatLog, drain, world, type World } from './world.ts'

const DONE = { answer: 'done', durationMs: 1, isAborted: false, reason: 'answer' } as const
const PRESENTATION = { layout: 'main', columns: 100 } as never

/** Tool calls answered as the engine would: questions from `w.answers`, everything else ok. */
function tools(on: On, w: World): void {
  on('tool.call', (_, e) => {
    if (e.tool === 'AskUserQuestion') {
      const q = e.questions[0]?.question ?? ''
      w.asked.push(q)
      const a = w.answers.shift()
      if (a === undefined) throw new Error('no one to ask')
      return { result: { questions: e.questions, answers: { [q]: a } } }
    }
    if (e.tool === 'Bash') return { result: { stdout: 'ok', stderr: '' }, text: 'ok' }
    return { result: {}, text: 'ok' }
  })
}

/** A busy session: a big chat, a helper, a test run, every read-only command, the report's scan of the chat logs, and the pause keep warm acts on. */
async function busySession(w: World, $: Engine): Promise<void> {
  w.files.set('/cfg/projects/-repo/older.jsonl', chatLog('older chat', [{ min: 600, ask: 'hello' }, { min: 599, read: 300_000, tool: 'Read', file: '/repo/a.ts' }]))
  w.usage = { ...w.usage, context: { tokens: 320_000, window: 1_000_000 } }
  await $.session.start(START)
  await $.prompt.submit(PROMPT)
  await drain($.turn.step({ turnId: 't1', index: 0, model: 'claude-opus-5-5', messageCount: 1 }))
  await $.agent.offer(OFFER_EXPLORE)
  await $.agent.spawn(SPAWN)
  await $.tool.call({ tool: 'Bash', command: 'bun test', tool_use_id: 'toolu_2' } as never)
  await $.turn.complete({ ...DONE, turnId: 't1' })
  for (const args of ['', 'report', 'trace', 'done']) {
    // The report reads the chat logs between sleeps on the test clock: settle runs it to the end.
    const run = $.command.run({ command: 'pointsman', args, origin: { kind: 'sdk' }, presentation: PRESENTATION } as never)
    await w.clock.settle()
    await run
  }
  await w.clock.advance(10 * 60_000)
}

for (const [name, options, forks] of [
  ['defaults', { control_percent: 0 }, 0],
  ['everything on', { control_percent: 0, warm_cache: true }, 1],
  ['shadow', { control_percent: 0, warm_cache: true, mode: 'shadow' }, 0],
] as const) {
  test(`no network, ${name}: a busy session makes no web request, runs no program, calls no MCP server or model`, { options }, async ($, on) => {
    const w = world(on, 'session-a', { gaps: Array(25).fill(360_000) })
    tools(on, w)
    await busySession(w, $)
    expect(w.outbound).toEqual([])
    // Keep warm sends only its fixed prompt: nothing of the person's goes with it.
    for (const p of w.forks) expect(p).toBe('Reply with the single word: ok. Do not use tools or think it over.')
    if (forks !== undefined) expect(w.forks).toHaveLength(forks)
    // Everything kept stays in the plugin's own data folder.
    for (const path of w.files.keys()) {
      if (!path.startsWith('/cfg/projects/')) expect(path.startsWith(`${DATA}/`)).toBe(true)
    }
  })
}
