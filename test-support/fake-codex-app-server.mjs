// A stand-in for `codex app-server`, for tests. Lists hooks with a trust status; `config/batchWrite` marks the named ones trusted.
import { createInterface } from 'node:readline'
import { writeFileSync } from 'node:fs'
const MODE = process.env.FAKE_MODE ?? 'normal'
const hooks = [
  { key: '/h/hooks.json:user_prompt_submit:0:0', command: ': orca-agent-hook-form=2; /bin/sh codex-hook.sh', currentHash: 'sha256:orca', trustStatus: 'trusted', isManaged: false },
  { key: '/h/hooks.json:user_prompt_submit:1:0', command: 'node "/x/.orca-secret/bin/orca-secret-guard"', currentHash: 'sha256:ours', trustStatus: MODE === 'already' ? 'trusted' : 'untrusted', isManaged: false },
  { key: '/h/hooks.json:stop:0:0', command: 'someone-elses-hook', currentHash: 'sha256:theirs', trustStatus: 'untrusted', isManaged: false }
]
const writes = []
if (MODE === 'silent') setInterval(() => {}, 1000)
else createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  if (m.id === undefined) return
  const reply = (result) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: m.id, result })}\n`)
  if (m.method === 'initialize') reply({})
  else if (m.method === 'hooks/list') reply({ data: [{ cwd: '/h', hooks }] })
  else if (m.method === 'config/batchWrite') {
    const value = m.params.edits[0].value
    writes.push(Object.keys(value))
    if (MODE !== 'refuses') for (const h of hooks) if (value[h.key] && value[h.key].trusted_hash === h.currentHash) h.trustStatus = 'trusted'
    if (process.env.FAKE_OUT) writeFileSync(process.env.FAKE_OUT, JSON.stringify(writes))
    reply({})
  } else process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'unknown' } })}\n`)
})
