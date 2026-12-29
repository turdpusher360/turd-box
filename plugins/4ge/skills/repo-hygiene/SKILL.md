---
name: repo-hygiene
description: "Repository cleanup scan with 100-point scoring — branches, orphans, config drift, dead code"
tools: Bash, Read, Glob, Grep
disable-model-invocation: true
---

# repo-hygiene — Repository Hygiene Scorer

Scans 5 categories of maintenance debt, scores each 0-20 points, outputs a 100-point hygiene report.

Scan what git tracks, not the disk. `git ls-files`, `git ls-tree` and `git grep` skip `node_modules/`, linked worktrees under `.worktrees/`, nested repositories and ignored folders such as `_runs/`. A `find .` or `grep -r .` from the repository root reads all of them, and in a repository with many worktrees it counts each tracked file once per worktree.

## Parse $ARGUMENTS

| Pattern | Action |
|---------|--------|
| `--fix` | After scoring, offer specific fix commands for each deduction |
| `--category <name>` | Run only the named category (branches/orphans/config/deadcode/debt) |
| (empty) | Full scan, all 5 categories |

## Category 1: Stale Branches (20 pts)

Check local branches for staleness:

```bash
# Merged into main. "+" = checked out in a linked worktree, "*" = this checkout.
git branch --merged main 2>/dev/null | grep -v -E '^[*+ ] +(main|master|develop)$'

# Gone remote tracking branches
git branch -vv | grep ': gone]'

# Branches with no commit in 30+ days (by timestamp, not by "N weeks ago" text)
now=$(date +%s)
git for-each-ref refs/heads/ --format='%(committerdate:unix) %(refname:short)' \
  | awk -v now="$now" '(now - $1) / 86400 >= 30 { printf "%s %dd\n", $2, (now - $1) / 86400 }' \
  | grep -v -E '^(main|master|develop) '
```

Score deductions:
- Merged branches not deleted: -2 pts each (max -10)
- Gone remote branches: -2 pts each (max -6)
- Branches older than 30 days with no recent commits: -2 pts each (max -4)

Say how many merged branches carry `+`: `git branch -d` refuses a branch that a worktree has checked out.

## Category 2: Orphaned Files (20 pts)

Scan for tracked files that shouldn't exist or are forgotten:

```bash
# Empty tracked files (excluding intentional ones like .gitkeep)
git ls-tree -r -l HEAD | awk -F'\t' '{ split($1, a, " "); if (a[2] == "blob" && a[4] == 0) print $2 }' \
  | grep -v -E '(^|/)\.(gitkeep|keep)$' | head -20

# Temp/backup files: tracked, or untracked and not ignored
git ls-files -- '*.tmp' '*.bak' '*.orig' '*.rej' '*.log' | head -20
git ls-files --others --exclude-standard -- '*.tmp' '*.bak' '*.orig' '*.rej' '*.log' | head -20

# Tracked files larger than 1MB (potential accidents)
git ls-tree -r -l HEAD | awk -F'\t' '{ split($1, a, " "); if (a[2] == "blob" && a[4] > 1048576) print a[4], $2 }' \
  | sort -rn | head -10
```

Score deductions:
- Empty files (non-intentional): -1 pt each (max -5)
- Temp/backup files tracked or not ignored: -2 pts each (max -8)
- Large tracked files (>1MB, non-asset): -3 pts each (max -7)

## Category 3: Config Drift (20 pts)

Check for inconsistency between config files:

```bash
# Tracked environment templates only. Do not read .env or .env.* secret files.
git ls-files --error-unmatch .env >/dev/null 2>&1 && echo ".env is tracked"
find . -maxdepth 2 -type f \( -name '.env.example' -o -name '.env.tpl' -o -name '.env.template' \) \
  -not -path '*/node_modules/*' -print 2>/dev/null

# package.json engines vs .nvmrc/.node-version
node_req=$(node -e "const p=require('./package.json'); console.log(p.engines?.node||'')" 2>/dev/null)
nvmrc=$(cat .nvmrc 2>/dev/null || cat .node-version 2>/dev/null || echo "")
echo "engines.node: $node_req | .nvmrc: $nvmrc"

# tsconfig strict flags (detect if strictness was silently disabled)
grep -E '"strict"|"noImplicitAny"|"strictNullChecks"' tsconfig.json 2>/dev/null
```

Score deductions:
- .env tracked by git: -15 pts
- Missing tracked env template for an app that documents required env: -3 pts each (max -6)
- Node version mismatch (engines vs .nvmrc): -3 pts
- TypeScript strictness disabled without comment: -2 pts

## Category 4: Dead Code (20 pts)

Scan tracked code for code that is no longer needed. Command-line programs print by design: files under `bin/` or `scripts/` and files that start with a shebang (`#!`) are entry points, not dead code.

```bash
# TODO/FIXME/HACK/XXX comments with counts
git grep -n -I -w -E 'TODO|FIXME|HACK|XXX' -- '*.ts' '*.tsx' '*.js' '*.cjs' '*.mjs' ':(exclude)_runs/**' | wc -l

# Modules that export nothing, are not tests, config, CLIs or hooks, and that no other tracked file names
NOEXP=$(git grep -L -E 'module\.exports|exports\.[A-Za-z_$]|^[[:space:]]*export[[:space:]]' -- '*.cjs' '*.js' '*.mjs' '*.ts' \
    ':!*.test.*' ':!*.spec.*' ':!*.config.*' ':!*.d.ts' ':!**/__tests__/**' ':!**/__mocks__/**' \
    ':!**/bin/**' ':!**/scripts/**' ':!scripts/**' ':!**/hooks/**' ':(exclude)_runs/**' \
  | while IFS= read -r f; do head -c 2 "$f" | grep -q '#!' || printf '%s\n' "$f"; done)
NAMES=$(printf '%s\n' "$NOEXP" | sed 's#.*/##; s#\.[^.]*$##' | grep . | sort -u)
[ -n "$NAMES" ] && comm -23 <(printf '%s\n' "$NAMES") <(git grep -h -o -F -f <(printf '%s\n' "$NAMES") | sort -u)

# console.log calls in library code (not tests, config, CLIs or _runs/)
git grep -c -E 'console\.log\(' -- '*.ts' '*.tsx' '*.cjs' ':!*.test.*' ':!*.spec.*' ':!*.config.*' \
    ':!**/__tests__/**' ':!**/__mocks__/**' ':!**/bin/**' ':!**/scripts/**' ':!scripts/**' ':(exclude)_runs/**' \
  | while IFS= read -r line; do head -c 2 "${line%:*}" | grep -q '#!' || printf '%s\n' "$line"; done \
  | awk -F: '{ s += $NF } END { print s + 0 }'
```

The block uses no `xargs`: a guard on this repo denies a command where `xargs` comes before `git`.

The no-export check prints the base names that no other tracked file mentions. A name another file mentions (a `<script src>`, a `require`, a settings entry, a doc) is not counted.

Score deductions:
- TODO/FIXME count: -1 pt per 5 items (max -8)
- Files with no exports that nothing names (dead modules): -2 pts each (max -6)
- console.log in library code: -1 pt per 3 instances (max -6)

## Category 5: Dependency Debt (20 pts)

Check for dependency maintenance debt. These commands read the root `package.json` only and need the npm registry.

```bash
# Major version outdated packages
npm outdated --depth=0 --json 2>/dev/null | node -e "
  let data = '';
  process.stdin.on('data', d => data += d);
  process.stdin.on('end', () => {
    try {
      const obj = JSON.parse(data || '{}');
      const majors = Object.entries(obj).filter(([,v]) => {
        const cur = parseInt(v.current); const want = parseInt(v.latest);
        return want > cur;
      });
      console.log('major-outdated: ' + majors.length);
    } catch(e) { console.log('major-outdated: UNKNOWN (parse error)'); }
  });
" 2>/dev/null

# High and critical audit findings
npm audit --audit-level=high --json 2>/dev/null | node -e "
  let data = '';
  process.stdin.on('data', d => data += d);
  process.stdin.on('end', () => {
    try {
      const v = JSON.parse(data).metadata.vulnerabilities;
      console.log('high-vulns: ' + (v.high || 0) + ' critical-vulns: ' + (v.critical || 0));
    } catch(e) { console.log('vulns: UNKNOWN (no audit result)'); }
  });
" 2>/dev/null

# Other manifests this category does not score
git ls-files -- '*/package.json' ':!**/node_modules/**' | head -20
```

If a line prints UNKNOWN, mark this category UNKNOWN in the report with the reason. Never award points for a check that did not run.

Score deductions:
- Major version outdated: -2 pts each (max -10)
- High severity vulnerabilities: -3 pts each (max -9)
- Critical vulnerabilities: -5 pts each (max -15, floor at 0)
- (Critical vulns can sink this category below 0, floor at 0)

List the other manifests as "not scored".

## Output Hygiene Report

Write full report to `_runs/repo-hygiene-[DATE].md`, then print summary inline. For the trend, read the newest earlier report: `ls -t _runs/repo-hygiene-*.md 2>/dev/null | head -1`.

```
# REPO HYGIENE REPORT — [DATE]

## Score: [TOTAL]/100 — [GRADE]

| Category          | Score | Max | Deductions                          |
|-------------------|-------|-----|-------------------------------------|
| Stale Branches    | [N]   | 20  | [list what cost points]             |
| Orphaned Files    | [N]   | 20  | [list what cost points]             |
| Config Drift      | [N]   | 20  | [list what cost points]             |
| Dead Code         | [N]   | 20  | [list what cost points]             |
| Dependency Debt   | [N or UNKNOWN] | 20 | [list what cost points, or why it did not run] |

## Grade: [A/B/C/D/F]
## Trend: [first run — no prior baseline / improved from X / declined from X]

## Fix Recommendations (highest impact first)

### Critical (fix before release)
[list items causing -3 or more pts]

### Standard (fix this sprint)
[list items causing -1 to -2 pts]

### Optional (nice to have)
[list cosmetic or low-impact items]
```

**Grade scale:**
- A: 90-100 pts
- B: 75-89 pts
- C: 55-74 pts
- D: 35-54 pts
- F: below 35 pts

With an UNKNOWN category, give the score out of the categories that ran (for example 64/80) and no letter grade.

If `--fix` flag provided, append concrete fix commands for each deduction:
- Stale branches: `git branch -d <name>` commands for branches without `+`; for a `+` branch, name its worktree (`git worktree list | grep <name>`) and leave its removal to the owner
- Temp files: `git rm --cached <path>` for tracked ones, `rm <path>` for untracked ones, plus the `.gitignore` line
- Config drift: specific env key additions
- TODOs: file locations with line numbers

## Memory Store

```
memory_store content="Repo hygiene scan [DATE]: [TOTAL]/100 ([GRADE]). Top deductions: [top 3 issues]. Prior: [prior score if known]." importance=0.5 tags=["hygiene","maintenance","quality"]
```
