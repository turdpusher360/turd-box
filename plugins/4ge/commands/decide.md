---
description: "Log a decision to the DCD enrichment file. Feeds into /respawn context extraction."
argument-hint: "<what you decided> -- chose <X> over <Y> because <reason>"
paths: ["_runs/**"]
---

# /decide

Append a structured decision entry to `_runs/.decisions.jsonl`.

> **Delivery rule (HARD):** If this command reaches a point where the operator must choose (ambiguous parse, confirmation), deliver it as a native AskUserQuestion picker — any `> _` example below is disk/CLI formatting only, never the interactive surface.

## Parse Arguments

Extract from $ARGUMENTS:
- **decision**: What was decided (the topic/question)
- **chose**: The option selected
- **over**: The alternative(s) rejected
- **reason**: Why this choice was made

The user may write naturally. Parse flexibly:
- `/decide fail-open for contamination guard -- chose fail-open over fail-closed because CI can't risk blocking on edge cases`
- `/decide chose JSONL over SQLite because append-only, no deps, grep-friendly`
- `/decide use two commands not one -- simpler UX over combined /dcd command because each has distinct fields`

If $ARGUMENTS is empty or fields can't be inferred, ask the user to clarify. Do not guess.

## Append Entry

Write a row file with the Write tool, for example `_runs/<date>/<who>/row.json`:

```json
{ "by": "<who ruled>", "topic": "<decision>", "decision": "chose <X> over <Y> because <reason>", "order": "open" }
```

`order` is needed when `by` starts with `operator`. It says what became of the order in this row:
`open`, `running: <who>`, `landed: <repo>@<commit>`, `done: <file or URL>` or `none: <why this row holds no order>`.
Leave it out for every other row. Then run via Bash:

```bash
node scripts/decide.cjs --who <lead-or-lane id> --sn <active frame number> < <row file>
```

The script stamps `ts` from the clock, derives `authority` from `by` (operator, lead, og, codex, desktop), mints the row id `S<sn>.<who>.<n>` and prints `<id> <ts>`.

To close an older order, write a row file with a mark for it:

```json
{ "by": "<your seat>", "topic": "close <id>", "decision": "done", "orders": [{ "id": "<id>", "state": "done", "proof": "<file or URL>" }] }
```

Never append with `echo`: a hand-typed or copied timestamp is exactly what the `decisions-ts-sanity` check fails on. `--sn` is the session's frame number (the S in its name or the newest decisions row).

## Confirm

Print a one-line confirmation using the id the script printed:

```
[DCD] Decision logged: <id> — <decision> (chose <X> over <Y>)
```

Do not print the full JSON. Do not summarize the reason.
