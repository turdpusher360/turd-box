# Wave workflow: the script for one session-tasking wave

The lead passes the fenced script at the end of this file, unchanged, as the Workflow
tool's `script`, and the wave as `args`. One call runs one wave. The script starts one
contained teammate per bundle and returns what each one reported. It decides nothing
else: the lead builds the bundles, harvests between waves and verifies every lane.

Change the script only here, together with its tests. A run never edits it.

## Args

```
{
  wave: 1,                          // whole number, 1 or more
  maxConcurrent: 16,                // required; 1 to 16; count helpers already running
  bundles: [
    {
      label: "fix-auth-bundle",     // unique in the wave; shown in the progress tree
      agentType: "sonnet-execute",  // sonnet-execute | sonnet-research | opus-review (bare, or with the 4ge: prefix)
      model: "claude-opus-5-6",     // an exact id from the script's model list
      scarceTierAsk: "<the operator's ask>", // required with a scarce-tier model;
                                             // any other model: not checked, returned
                                             // as given in `requested`
      effort: "high",               // low | medium | high | xhigh | max; the operator's pick
      isolation: true,              // true when the bundle edits tracked files
      prompt: "<the teammate contract template, filled in>"
    }
  ]
}
```

Pass `args` as a JSON value, never as a JSON-encoded string. A `4ge:` prefix selects the
plugin's copy of the agent file, which can differ from the rig's copy (model line,
tools).

## What it refuses

The whole wave is refused, before any teammate starts, when:

- `args` is not an object, `wave` is not a whole number of 1 or more, or `bundles` is
  not a non-empty array;
- `maxConcurrent` is missing or is not a whole number from 1 to 16 (the skill's
  budget);
- a bundle is not an object, its `label`, `model` or `prompt` is not a non-empty string,
  or two bundles share a label;
- a bundle's `model` is on neither of the script's lists (`MODELS`, `SCARCE_MODELS`). An
  alias (`opus`, `best`), `inherit`, a retired or banned id and a mistyped id are all
  refused, because none of them is on a list;
- a bundle's `model` is a scarce-tier id (`SCARCE_MODELS`) and the bundle carries no
  `scarceTierAsk`;
- a bundle's `agentType` is not one of the three approved teammate types, bare or with
  the `4ge:` prefix;
- a bundle's `effort` is not one of the five levels;
- a bundle's `isolation` is not `true` or `false`;
- a bundle's `prompt` does not carry the teammate contract's spawn ban, word for word.

The model list is exact because a teammate started with no model, with `inherit`, or
with an id the harness does not accept can run on the session's own model: that is how
a fan-out lands on the most expensive tier without anyone choosing it. `scarceTierAsk`
is a declaration by whoever builds the args: the operator's ask for that tier, in the
operator's words. The script cannot check that it is true. It only refuses a
scarce-tier bundle that declares none. When the models in use change, change `MODELS`
and `SCARCE_MODELS` here, together with the tests. Fix the args after a refusal. Never
answer one with a hand-written script.

## What it does not check

The rig's dispatch checks (among them approved type, process cap, model required, rig
mode) are wired to the Agent tool, most of them to the Task tool as well. A teammate
that the Workflow tool starts does not pass through them. The one wired guard that
matches the Workflow call reads only the script text (`tool_input.script`). No wired
hook reads the bundles in `args`. The script holds the checks a script can hold: the
three types, an exact model list, the effort levels, the spawn-ban sentence and at most
16 teammates at once.

- Nothing checks that the `script` handed to the tool is this script. The lead copies
  the block unchanged. An edited or hand-written script skips every check above, and
  the wired guard does not compare it.
- It cannot read files. It cannot see the rig's helper policy, a usage ceiling or a
  process cap: the lead checks those before the wave (SKILL.md, rig defaults).
- It limits how many teammates run at once, not how many a wave holds. The launch
  gate's announced budget is that limit.
- The spawn-ban check proves only that the prompt carries the sentence. A prompt that
  also says the opposite still passes. The stronger guard is in the agent files: none
  of the three teammate types has an Agent, Task or Workflow tool in its `tools:` list,
  and a test holds that. On live Workflow lanes (CC 2.1.326) the served tools held no
  Agent, Task or Workflow tool. The harness added tools of its own: `StructuredOutput`,
  `advisor` and, on a `4ge:` type, Write and Edit, which the plugin file does not list.
  The tool lists stop the spawn tools only: every type has Bash, which can start a CLI,
  and only the contract's ban speaks to that.
- Every other contract rule is prompt text: stage-only, no secrets, never wait for
  input, review-only. The script checks none of them. It does not check the shape of a
  result either (the schema handed to `agent()` is the harness's to enforce), and it
  does not require isolation for a writing type: the lead sets `isolation`.
- The Workflow harness can relay the operator's latest typed message, word for word,
  and tells the teammates of such a run that this message outranks the bundle prompt
  (seen on CC 2.1.326). The harness calls it the user request that triggered the run:
  on two runs that was the operator's latest typed message, and the two lanes of a
  third run carried no relay. The script cannot see or change that. The contract's
  bullet about a relayed message asks the teammate to act only through its items; the
  harness ranks the relayed message above it, so that bullet is a request, not a guard.
  The lead reads that message as a teammate would before the wave (SKILL.md, dispatch),
  and sends the wave through the Agent tool when a teammate must not see it.

## What it returns

```
{
  wave, launched, returned, failed,
  lanes: [
    { label, requested: { agentType, model, effort, isolation, scarceTierAsk? },
      status: "returned",
      result: { summary, outputs, worktree, branch, assumptions, pending_approvals } },
    { label, requested: { ... }, status: "failed", reason }
  ]
}
```

`lanes` keeps the order of `bundles`. `launched` counts the wave's bundles: a bundle
whose teammate never started is in that count, as `failed`. `requested` is what the lead
asked for, not what was served: the lead still verifies the served model and effort on
each lane's own transcript. A lane that returned nothing, was skipped, died or threw is
`failed` with its reason. The script never retries a lane and never starts a second one
in its place.

## Script

```js
export const meta = {
  name: 'session-tasking-wave',
  description: 'Run one approved session-tasking wave: one contained teammate per bundle',
  phases: [{ title: 'Wave', detail: 'one teammate per bundle, at most 16 at once' }],
}

const AGENT_TYPES = ['sonnet-execute', 'sonnet-research', 'opus-review']
const AGENT_PREFIX = '4ge:'
const MODELS = ['claude-opus-5-5', 'claude-opus-5-6', 'claude-sonnet-5-5', 'claude-sonnet-5-6', 'claude-haiku-5-5']
const SCARCE_MODELS = ['claude-fable-5-2', 'claude-mythos-5-2']
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']
const MAX_CONCURRENT = 16
const SPAWN_BAN = 'Do NOT call the Agent, Task, or Workflow tools'
const RESULT_SCHEMA = {
  type: 'object',
  properties: {
    summary: { type: 'string' },
    outputs: { type: 'array', items: { type: 'string' } },
    worktree: { type: 'string' },
    branch: { type: 'string' },
    assumptions: { type: 'array', items: { type: 'string' } },
    pending_approvals: { type: 'array', items: { type: 'string' } },
  },
  required: ['summary', 'outputs', 'worktree', 'branch', 'assumptions', 'pending_approvals'],
}

function refuse(reason) {
  throw new Error(`session-tasking wave refused: ${reason}`)
}

function bareType(type) {
  return typeof type === 'string' && type.startsWith(AGENT_PREFIX) ? type.slice(AGENT_PREFIX.length) : type
}

function checkWave(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    refuse('args must be an object { wave, bundles, maxConcurrent }')
  }
  if (!Number.isInteger(input.wave) || input.wave < 1) refuse('wave must be a whole number, 1 or more')
  const cap = input.maxConcurrent
  if (cap === undefined) {
    refuse(`maxConcurrent is required: a whole number from 1 to ${MAX_CONCURRENT} (count the helpers already running)`)
  }
  if (!Number.isInteger(cap) || cap < 1 || cap > MAX_CONCURRENT) {
    refuse(`maxConcurrent must be a whole number from 1 to ${MAX_CONCURRENT}`)
  }
  const list = input.bundles
  if (!Array.isArray(list) || list.length === 0) refuse('bundles must be a non-empty array')
  const labels = new Set()
  list.forEach((b, i) => {
    const at = `bundle ${i}`
    if (!b || typeof b !== 'object' || Array.isArray(b)) refuse(`${at}: must be an object`)
    for (const key of ['label', 'model', 'prompt']) {
      if (typeof b[key] !== 'string' || !b[key].trim()) refuse(`${at}: ${key} must be a non-empty string`)
    }
    if (labels.has(b.label)) refuse(`${at}: label "${b.label}" is used twice`)
    labels.add(b.label)
    if (SCARCE_MODELS.includes(b.model)) {
      if (typeof b.scarceTierAsk !== 'string' || !b.scarceTierAsk.trim()) {
        refuse(`${at}: model "${b.model}" is the scarce tier and needs scarceTierAsk, the operator's ask for it`)
      }
    } else if (!MODELS.includes(b.model)) {
      refuse(`${at}: model "${b.model}" is not on the model list (${MODELS.join(', ')})`)
    }
    if (!AGENT_TYPES.includes(bareType(b.agentType))) refuse(`${at}: agentType must be one of ${AGENT_TYPES.join(', ')}, bare or with the ${AGENT_PREFIX} prefix`)
    if (!EFFORTS.includes(b.effort)) refuse(`${at}: effort must be one of ${EFFORTS.join(', ')}`)
    if (typeof b.isolation !== 'boolean') refuse(`${at}: isolation must be true or false`)
    if (!b.prompt.includes(SPAWN_BAN)) refuse(`${at}: prompt does not carry the teammate contract's spawn ban`)
  })
  return { wave: input.wave, cap, bundles: list }
}

const { wave, cap, bundles } = checkWave(args)

function requestedOf(b) {
  const requested = { agentType: b.agentType, model: b.model, effort: b.effort, isolation: b.isolation }
  if (b.scarceTierAsk !== undefined) requested.scarceTierAsk = b.scarceTierAsk
  return requested
}

async function runLane(b) {
  const lane = { label: b.label, requested: requestedOf(b) }
  const opts = { label: b.label, phase: 'Wave', schema: RESULT_SCHEMA, agentType: b.agentType, model: b.model, effort: b.effort }
  if (b.isolation) opts.isolation = 'worktree'
  try {
    const result = await agent(b.prompt, opts)
    if (!result) return { ...lane, status: 'failed', reason: 'no result: the lane was skipped or it died' }
    return { ...lane, status: 'returned', result }
  } catch (err) {
    return { ...lane, status: 'failed', reason: String((err && err.message) || err) }
  }
}

phase('Wave')
log(`wave ${wave}: ${bundles.length} bundle(s), at most ${cap} at once`)

const lanes = new Array(bundles.length)
let next = 0
async function worker() {
  while (next < bundles.length) {
    const i = next
    next += 1
    lanes[i] = await runLane(bundles[i])
  }
}
await parallel(Array.from({ length: Math.min(cap, bundles.length) }, () => worker))

for (let i = 0; i < lanes.length; i += 1) {
  if (!lanes[i]) {
    lanes[i] = { label: bundles[i].label, requested: requestedOf(bundles[i]), status: 'failed', reason: 'no result was recorded for this lane' }
  }
}
const failed = lanes.filter((lane) => lane.status === 'failed')
for (const lane of failed) log(`FAILED ${lane.label}: ${lane.reason}`)

return { wave, launched: lanes.length, returned: lanes.length - failed.length, failed: failed.length, lanes }
```
