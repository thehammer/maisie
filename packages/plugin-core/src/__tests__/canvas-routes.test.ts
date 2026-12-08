/**
 * Tests for canvas document CRUD routes.
 *
 * Uses an in-memory mock store — no SQLite needed.
 */

import { describe, it, expect, beforeEach } from 'bun:test'
import { createCanvasRouter } from '../canvas-routes'
import type { CanvasDocumentStore } from '../canvas-document-store'

// ── In-memory store ───────────────────────────────────────────────────────────

function makeMemoryStore(): CanvasDocumentStore {
  const data = new Map<string, unknown>()
  return {
    async save(id, document) { data.set(id, document) },
    async load(id) { return data.get(id) ?? null },
    async clear(id) { data.delete(id) },
  }
}

function makeDoc(overrides: Record<string, unknown> = {}) {
  return { version: 1, placements: [], wires: [], ...overrides }
}

// ── Helper: make a request to the router ─────────────────────────────────────

async function req(
  router: ReturnType<typeof createCanvasRouter>,
  method: string,
  path: string,
  body?: unknown,
) {
  const init: RequestInit = { method, headers: { 'Content-Type': 'application/json' } }
  if (body !== undefined) init.body = JSON.stringify(body)
  const res = await router.request(path, init)
  return { status: res.status, body: await res.json() as unknown }
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('Canvas routes', () => {
  let store: CanvasDocumentStore
  let router: ReturnType<typeof createCanvasRouter>

  beforeEach(() => {
    store = makeMemoryStore()
    router = createCanvasRouter(store)
  })

  // ── GET /canvas/:id ──────────────────────────────────────────────────────────

  it('GET /canvas/default returns 404 when no document saved', async () => {
    const { status } = await req(router, 'GET', '/canvas/default')
    expect(status).toBe(404)
  })

  it('GET /canvas/default returns the document after save', async () => {
    const doc = makeDoc()
    await store.save('default', doc)
    const { status, body } = await req(router, 'GET', '/canvas/default')
    expect(status).toBe(200)
    expect((body as { document: unknown }).document).toEqual(doc)
  })

  // ── PUT /canvas/:id ──────────────────────────────────────────────────────────

  it('PUT /canvas/default returns 200 and saves document', async () => {
    const doc = makeDoc({ placements: [{ id: 'p1', kind: 'entity', targetName: 'foo', position: { x: 0, y: 0 } }] })
    const { status, body } = await req(router, 'PUT', '/canvas/default', { document: doc })
    expect(status).toBe(200)
    expect((body as { ok: boolean }).ok).toBe(true)

    const loaded = await store.load('default')
    expect(loaded).toEqual(doc)
  })

  it('PUT /canvas/default returns 400 when document is missing', async () => {
    const { status } = await req(router, 'PUT', '/canvas/default', {})
    expect(status).toBe(400)
  })

  it('PUT /canvas/default returns 400 on invalid JSON body', async () => {
    const res = await router.request('/canvas/default', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: 'not-json',
    })
    expect(res.status).toBe(400)
  })

  // ── DELETE /canvas/:id ───────────────────────────────────────────────────────

  it('DELETE /canvas/default clears the document', async () => {
    await store.save('default', makeDoc())
    const { status } = await req(router, 'DELETE', '/canvas/default')
    expect(status).toBe(200)

    const loaded = await store.load('default')
    expect(loaded).toBeNull()
  })

  it('DELETE /canvas/default on empty store returns 200', async () => {
    const { status } = await req(router, 'DELETE', '/canvas/default')
    expect(status).toBe(200)
  })

  // ── Key isolation ─────────────────────────────────────────────────────────────

  it('different ids are stored independently', async () => {
    const docA = makeDoc({ placements: [{ id: 'a', kind: 'entity', targetName: 'A', position: { x: 0, y: 0 } }] })
    const docB = makeDoc({ placements: [{ id: 'b', kind: 'component', targetName: 'B', position: { x: 0, y: 0 } }] })

    await req(router, 'PUT', '/canvas/user-1', { document: docA })
    await req(router, 'PUT', '/canvas/user-2', { document: docB })

    const r1 = await req(router, 'GET', '/canvas/user-1')
    const r2 = await req(router, 'GET', '/canvas/user-2')
    expect((r1.body as { document: unknown }).document).toEqual(docA)
    expect((r2.body as { document: unknown }).document).toEqual(docB)
  })
})
