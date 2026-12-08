# Plan: Synthetic Plugin Package

## Goal

Create `packages/plugin-synthetic/` — a fake plugin in a non-home-automation domain that
proves the three-layer model (type system + function library + component system) is
domain-agnostic. Three fake integrations inside one package: task tracker, CI/CD build
system, and project metrics.

Every action must use `defineAction`, `field()`, and `zodToTypeExpr` exactly as real plugins
do. A test file asserts structural contracts without any live services.

---

## Domain

Software project tracker. The three sub-integrations:
1. **plugin-synthetic-tasks** — task tracker (create, list, get by ID, update status)
2. **plugin-synthetic-builds** — CI/CD build system (list builds, get status, trigger build)
3. **plugin-synthetic-metrics** — project metrics (code coverage %, open issues count, deploy frequency)

These are fake — `execute()` functions return in-memory stub data. No external network calls.

---

## File Structure to Create

```
packages/plugin-synthetic/
  package.json
  src/
    index.ts            # exports three MaisiePlugin instances as named exports + default array
    tasks/
      actions.ts        # PluginAction definitions for task tracker
      index.ts          # MaisiePlugin export for task tracker
    builds/
      actions.ts        # PluginAction definitions for build system
      index.ts          # MaisiePlugin export for build system
    metrics/
      actions.ts        # PluginAction definitions for project metrics
      index.ts          # MaisiePlugin export for project metrics
    __tests__/
      synthetic.test.ts # structural + zodToTypeExpr assertions
```

---

## `package.json`

```json
{
  "name": "@maisie/plugin-synthetic",
  "version": "0.1.0",
  "description": "Synthetic plugin — domain-agnostic proof of the three-layer model",
  "main": "src/index.ts",
  "maisie": {
    "plugin": true,
    "capabilities": [],
    "minCoreVersion": "0.1.0"
  },
  "scripts": {
    "test": "bun test",
    "lint": "tsc --noEmit"
  },
  "dependencies": {
    "@maisie/shared": "workspace:*",
    "zod": "^4.3.6"
  }
}
```

---

## `src/tasks/actions.ts`

Use `defineAction`, `field()`, `z` from `zod`, `zodToTypeExpr` from `@maisie/shared`.

```typescript
import { z } from 'zod'
import { defineAction, field, zodToTypeExpr } from '@maisie/shared'

// ── Shared schemas ─────────────────────────────────────────────────────────────

const taskStatusEnum = z.enum(['todo', 'in_progress', 'done', 'blocked'])

const taskSchema = z.object({
  id: z.string(),
  title: z.string(),
  status: field(taskStatusEnum, 'status'),
  assignee: z.string().nullable(),
  dueDate: field(z.string().nullable(), 'timestamp'),
  createdAt: field(z.string(), 'timestamp'),
  priority: z.enum(['low', 'medium', 'high']),
})

// Verify zodToTypeExpr works on our output schemas at module load time.
// This is the proof that the type system can express this domain.
export const _taskTypeExpr = zodToTypeExpr(taskSchema)
export const _taskListTypeExpr = zodToTypeExpr(z.array(taskSchema))

// ── In-memory stub store ────────────────────────────────────────────────────────

const STUB_TASKS = [
  { id: 'T-001', title: 'Implement login page', status: 'done' as const,
    assignee: 'alice', dueDate: '2026-04-01T00:00:00Z',
    createdAt: '2026-03-01T10:00:00Z', priority: 'high' as const },
  { id: 'T-002', title: 'Write API docs', status: 'in_progress' as const,
    assignee: 'bob', dueDate: '2026-05-15T00:00:00Z',
    createdAt: '2026-03-15T09:00:00Z', priority: 'medium' as const },
  { id: 'T-003', title: 'Fix auth bug', status: 'todo' as const,
    assignee: null, dueDate: null,
    createdAt: '2026-04-20T14:00:00Z', priority: 'high' as const },
]

// ── Actions ────────────────────────────────────────────────────────────────────

export const listTasks = defineAction({
  name: 'list_tasks',
  description: 'List all tasks in the project tracker.',
  input: z.object({
    status: taskStatusEnum.optional(),
    limit: z.number().default(20),
  }),
  output: z.array(taskSchema),
  http: { method: 'GET' },
  ai: { tier: 'inform' },
  ui: { type: 'data', label: 'Task List', section: 'dev' },
  async execute(input) {
    let tasks = STUB_TASKS
    if (input.status) tasks = tasks.filter(t => t.status === input.status)
    return tasks.slice(0, input.limit)
  },
})

export const getTask = defineAction({
  name: 'get_task',
  description: 'Get a single task by ID.',
  input: z.object({ id: z.string() }),
  output: taskSchema,
  http: { method: 'GET' },
  ai: { tier: 'inform' },
  ui: { type: 'data', label: 'Task Detail', section: 'dev' },
  async execute(input) {
    const task = STUB_TASKS.find(t => t.id === input.id)
    if (!task) throw new Error(`Task not found: ${input.id}`)
    return task
  },
})

export const createTask = defineAction({
  name: 'invoke_create_task',
  description: 'Create a new task in the project tracker.',
  input: z.object({
    title: z.string(),
    assignee: z.string().optional(),
    priority: z.enum(['low', 'medium', 'high']).default('medium'),
  }),
  output: taskSchema,
  http: { method: 'POST' },
  ai: { tier: 'act', description: 'Creates a new task. Use when user asks to track new work.' },
  ui: { type: 'action', label: 'Create Task', section: 'dev' },
  async execute(input) {
    return {
      id: `T-${String(Date.now()).slice(-4)}`,
      title: input.title,
      status: 'todo' as const,
      assignee: input.assignee ?? null,
      dueDate: null,
      createdAt: new Date().toISOString(),
      priority: input.priority,
    }
  },
})

export const updateTaskStatus = defineAction({
  name: 'invoke_update_task_status',
  description: 'Update the status of an existing task.',
  input: z.object({
    id: z.string(),
    status: taskStatusEnum,
  }),
  output: taskSchema,
  http: { method: 'PATCH' },
  ai: { tier: 'advise', description: 'Updates task status. Requires confirmation before changing to done.' },
  ui: { type: 'action', label: 'Update Status', section: 'dev' },
  async execute(input) {
    const task = STUB_TASKS.find(t => t.id === input.id)
    if (!task) throw new Error(`Task not found: ${input.id}`)
    return { ...task, status: input.status }
  },
})
```

---

## `src/tasks/index.ts`

```typescript
import type { MaisiePlugin } from '@maisie/shared'
import * as actionDefs from './actions'

const plugin: MaisiePlugin = {
  name: 'synthetic-tasks',
  version: '0.1.0',
  description: 'Fake task tracker — domain-agnostic three-layer proof',
  capabilities: [],
  envVars: [],
  actions: Object.values(actionDefs).filter(
    (v): v is typeof actionDefs.listTasks => typeof v === 'object' && v !== null && 'execute' in v
  ),
  events: [],

  async init(_core) {
    // No setup needed — stub data only
  },

  async shutdown() {},

  async healthCheck() {
    return { status: 'healthy', lastCheck: new Date() }
  },
}

export default plugin
```

**Important**: `Object.values(actionDefs)` will include the `_taskTypeExpr` and
`_taskListTypeExpr` exports. Filter them out by checking for the `execute` property.

---

## `src/builds/actions.ts`

```typescript
import { z } from 'zod'
import { defineAction, field, zodToTypeExpr } from '@maisie/shared'

const buildStatusEnum = z.enum(['pending', 'running', 'success', 'failed', 'cancelled'])

const buildSchema = z.object({
  id: z.string(),
  branch: z.string(),
  commit: z.string(),
  status: field(buildStatusEnum, 'status'),
  startedAt: field(z.string().nullable(), 'timestamp'),
  finishedAt: field(z.string().nullable(), 'timestamp'),
  durationSeconds: field(z.number().nullable(), 'duration'),
  triggeredBy: z.string(),
})

export const _buildTypeExpr = zodToTypeExpr(buildSchema)
export const _buildListTypeExpr = zodToTypeExpr(z.array(buildSchema))

const STUB_BUILDS = [
  { id: 'B-101', branch: 'main', commit: 'abc123f', status: 'success' as const,
    startedAt: '2026-05-09T22:00:00Z', finishedAt: '2026-05-09T22:04:30Z',
    durationSeconds: 270, triggeredBy: 'push' },
  { id: 'B-102', branch: 'feature/auth', commit: 'def456a', status: 'failed' as const,
    startedAt: '2026-05-10T08:15:00Z', finishedAt: '2026-05-10T08:17:00Z',
    durationSeconds: 120, triggeredBy: 'pull_request' },
  { id: 'B-103', branch: 'main', commit: 'ghi789b', status: 'running' as const,
    startedAt: '2026-05-10T10:00:00Z', finishedAt: null,
    durationSeconds: null, triggeredBy: 'push' },
]

export const listBuilds = defineAction({
  name: 'list_builds',
  description: 'List recent CI/CD builds, optionally filtered by branch.',
  input: z.object({
    branch: z.string().optional(),
    limit: z.number().default(10),
  }),
  output: z.array(buildSchema),
  http: { method: 'GET' },
  ai: { tier: 'inform' },
  ui: { type: 'data', label: 'Build History', section: 'dev' },
  async execute(input) {
    let builds = STUB_BUILDS
    if (input.branch) builds = builds.filter(b => b.branch === input.branch)
    return builds.slice(0, input.limit)
  },
})

export const getBuildStatus = defineAction({
  name: 'get_build_status',
  description: 'Get the current status of a specific build by ID.',
  input: z.object({ id: z.string() }),
  output: buildSchema,
  http: { method: 'GET' },
  ai: { tier: 'inform' },
  ui: { type: 'data', label: 'Build Status', section: 'dev' },
  async execute(input) {
    const build = STUB_BUILDS.find(b => b.id === input.id)
    if (!build) throw new Error(`Build not found: ${input.id}`)
    return build
  },
})

export const triggerBuild = defineAction({
  name: 'invoke_trigger_build',
  description: 'Trigger a new CI/CD build for a branch.',
  input: z.object({ branch: z.string() }),
  output: buildSchema,
  http: { method: 'POST' },
  ai: { tier: 'advise', description: 'Triggers a CI build. Confirm branch before proceeding.' },
  ui: { type: 'action', label: 'Trigger Build', section: 'dev' },
  async execute(input) {
    return {
      id: `B-${String(Date.now()).slice(-4)}`,
      branch: input.branch,
      commit: 'pending',
      status: 'pending' as const,
      startedAt: null,
      finishedAt: null,
      durationSeconds: null,
      triggeredBy: 'manual',
    }
  },
})
```

---

## `src/builds/index.ts`

Mirror the `tasks/index.ts` pattern exactly, referencing `actionDefs` from `./actions` and
filtering by `execute` property presence.

```typescript
import type { MaisiePlugin } from '@maisie/shared'
import * as actionDefs from './actions'

const plugin: MaisiePlugin = {
  name: 'synthetic-builds',
  version: '0.1.0',
  description: 'Fake CI/CD build system — domain-agnostic three-layer proof',
  capabilities: [],
  envVars: [],
  actions: Object.values(actionDefs).filter(
    (v): v is import('@maisie/shared').PluginAction => typeof v === 'object' && v !== null && 'execute' in v
  ),
  events: [],
  async init(_core) {},
  async shutdown() {},
  async healthCheck() { return { status: 'healthy', lastCheck: new Date() } },
}

export default plugin
```

---

## `src/metrics/actions.ts`

```typescript
import { z } from 'zod'
import { defineAction, field, zodToTypeExpr } from '@maisie/shared'

const metricsSchema = z.object({
  projectName: z.string(),
  codeCoverage: field(z.number(), 'percentage'),       // 0–100
  openIssues: z.number(),
  openPrCount: z.number(),
  deployFrequency: field(z.number(), 'number'),        // deploys per week
  lastDeployedAt: field(z.string().nullable(), 'timestamp'),
  meanTimeToRestore: field(z.number().nullable(), 'duration'), // seconds
})

export const _metricsTypeExpr = zodToTypeExpr(metricsSchema)

export const getProjectMetrics = defineAction({
  name: 'get_project_metrics',
  description: 'Get current health metrics for the software project.',
  input: z.object({}),
  output: metricsSchema,
  http: { method: 'GET' },
  ai: { tier: 'inform' },
  ui: { type: 'data', label: 'Project Metrics', section: 'dev',
    componentHint: 'gauge' },
  async execute() {
    return {
      projectName: 'maisie',
      codeCoverage: 72,
      openIssues: 14,
      openPrCount: 3,
      deployFrequency: 3.5,
      lastDeployedAt: '2026-05-09T22:04:30Z',
      meanTimeToRestore: 1800,
    }
  },
})
```

---

## `src/metrics/index.ts`

Mirror the same plugin pattern. Name: `'synthetic-metrics'`.

---

## `src/index.ts`

```typescript
import tasksPlugin from './tasks/index'
import buildsPlugin from './builds/index'
import metricsPlugin from './metrics/index'

export { tasksPlugin, buildsPlugin, metricsPlugin }
export default [tasksPlugin, buildsPlugin, metricsPlugin]
```

---

## `src/__tests__/synthetic.test.ts`

```typescript
import { describe, it, expect } from 'bun:test'
import { zodToTypeExpr } from '@maisie/shared'
import type { MaisiePlugin, PluginAction } from '@maisie/shared'
import tasksPlugin from '../tasks/index'
import buildsPlugin from '../builds/index'
import metricsPlugin from '../metrics/index'
import * as taskActions from '../tasks/actions'
import * as buildActions from '../builds/actions'
import * as metricsActions from '../metrics/actions'

const ALL_PLUGINS: MaisiePlugin[] = [tasksPlugin, buildsPlugin, metricsPlugin]

// ── Structural: every plugin satisfies MaisiePlugin shape ──────────────────────

describe('plugin structure', () => {
  for (const plugin of ALL_PLUGINS) {
    describe(`${plugin.name}`, () => {
      it('has required top-level fields', () => {
        expect(typeof plugin.name).toBe('string')
        expect(typeof plugin.version).toBe('string')
        expect(typeof plugin.description).toBe('string')
        expect(Array.isArray(plugin.capabilities)).toBe(true)
        expect(Array.isArray(plugin.actions)).toBe(true)
        expect(Array.isArray(plugin.events)).toBe(true)
        expect(typeof plugin.init).toBe('function')
        expect(typeof plugin.shutdown).toBe('function')
        expect(typeof plugin.healthCheck).toBe('function')
      })

      it('has at least one action', () => {
        expect(plugin.actions.length).toBeGreaterThan(0)
      })

      it('every action has explicit http, ai, and ui declarations', () => {
        for (const action of plugin.actions) {
          expect(action.http).toBeDefined()
          expect(action.http.method).toMatch(/^(GET|POST|PATCH|DELETE)$/)

          // ai and ui must be explicitly false or an object — not undefined
          expect(action.ai !== undefined).toBe(true)
          expect(action.ui !== undefined).toBe(true)
        }
      })

      it('every action has a name, description, input, output, and execute', () => {
        for (const action of plugin.actions) {
          expect(typeof action.name).toBe('string')
          expect(action.name.length).toBeGreaterThan(0)
          expect(typeof action.description).toBe('string')
          expect(action.input).toBeDefined()
          expect(action.output).toBeDefined()
          expect(typeof action.execute).toBe('function')
        }
      })
    })
  }
})

// ── Type system: zodToTypeExpr succeeds on all output schemas ──────────────────

describe('zodToTypeExpr', () => {
  it('succeeds on task schema', () => {
    expect(() => taskActions._taskTypeExpr).not.toThrow()
    expect(taskActions._taskTypeExpr).toBeDefined()
  })

  it('succeeds on task list schema', () => {
    expect(() => taskActions._taskListTypeExpr).not.toThrow()
    expect(taskActions._taskListTypeExpr.kind).toBe('collection')
  })

  it('succeeds on build schema', () => {
    expect(buildActions._buildTypeExpr).toBeDefined()
  })

  it('succeeds on build list schema', () => {
    expect(buildActions._buildListTypeExpr.kind).toBe('collection')
  })

  it('succeeds on metrics schema', () => {
    expect(metricsActions._metricsTypeExpr).toBeDefined()
    expect(metricsActions._metricsTypeExpr.kind).toBe('record')
  })

  it('succeeds on all action output schemas', () => {
    for (const plugin of ALL_PLUGINS) {
      for (const action of plugin.actions) {
        expect(() => zodToTypeExpr(action.output)).not.toThrow()
      }
    }
  })
})

// ── Execute: happy path stub data ──────────────────────────────────────────────

const stubCtx = {
  log: () => {},
  emit: () => {},
  plugin: 'test',
  requestId: 'test-001',
}

describe('execute (stub data)', () => {
  it('listTasks returns array', async () => {
    const result = await taskActions.listTasks.execute({ limit: 10 }, stubCtx)
    expect(Array.isArray(result)).toBe(true)
    expect(result.length).toBeGreaterThan(0)
  })

  it('getTask returns single task', async () => {
    const result = await taskActions.getTask.execute({ id: 'T-001' }, stubCtx)
    expect(result.id).toBe('T-001')
  })

  it('getTask throws for unknown id', async () => {
    await expect(taskActions.getTask.execute({ id: 'UNKNOWN' }, stubCtx)).rejects.toThrow()
  })

  it('listBuilds returns array', async () => {
    const result = await buildActions.listBuilds.execute({ limit: 5 }, stubCtx)
    expect(Array.isArray(result)).toBe(true)
  })

  it('getProjectMetrics returns record with codeCoverage', async () => {
    const result = await metricsActions.getProjectMetrics.execute({}, stubCtx)
    expect(typeof result.codeCoverage).toBe('number')
    expect(result.codeCoverage).toBeGreaterThanOrEqual(0)
    expect(result.codeCoverage).toBeLessThanOrEqual(100)
  })
})
```

---

## `field()` Usage Notes

`field()` from `@maisie/shared` wraps a Zod schema with a Maisie semantic annotation:

```typescript
// Signature (from packages/shared/src/field.ts:59):
export function field<T extends z.ZodTypeAny>(schema: T, type: MaisieFieldType): T
```

It returns the same Zod type with `.maisieFieldType` metadata attached. The framework reads
this annotation when generating UI affordances. The call does not alter runtime validation.

Use it on fields where the semantic type differs from the Zod primitive:
- ISO date strings → `field(z.string(), 'timestamp')`
- 0–100 numbers → `field(z.number(), 'percentage')`
- Second counts → `field(z.number(), 'duration')`

Do not use it on fields where the Zod type already encodes the semantics (e.g. `z.boolean()`
for a boolean field does not need `field(z.boolean(), 'boolean')`).

---

## Workspace Registration

The new package is at `packages/plugin-synthetic/`. The top-level `package.json` uses
`"workspaces": ["packages/*"]` — no registration change needed.

Run `bun install` from the repo root after creating the package to link the workspace.

---

## Testing

```bash
cd packages/plugin-synthetic
bun test
```

All tests should pass with stub data only. No Plex, no Docker, no Calibre required.

---

```yaml
suggested_config:
  cody:
    model: sonnet
    effort: high
    rationale: "New package with 6+ files, three plugin modules plus structural tests. Requires accurate use of defineAction, field(), zodToTypeExpr."
  redd:
    model: sonnet
    effort: high
    rationale: "Verify endpoint response shape and coverage-matrix entries are correct."
  marty:
    model: sonnet
    effort: medium
    rationale: "Standard refactor pass — ensure no stray hand-coded data fetching slipped in."
  perri:
    skip: true
    rationale: "Read-only ViewDef wiring. No new security surface."
```
