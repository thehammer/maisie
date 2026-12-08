import { describe, expect, test, mock } from 'bun:test'
import { EventEmitter } from 'events'

// Mock at the mqtt boundary: every mqtt.connect() call yields a fake we can inspect.
const fakes: FakeMqtt[] = []

class FakeMqtt extends EventEmitter {
  ended = false
  subscribe(_t: string, cb: (err?: Error) => void) {
    cb()
  }
  publish() {}
  end() {
    this.ended = true
  }
}

mock.module('mqtt', () => {
  const connect = () => {
    const c = new FakeMqtt()
    fakes.push(c)
    queueMicrotask(() => c.emit('connect'))
    return c
  }
  return { default: { connect }, connect }
})

describe('plugin lifecycle', () => {
  test('shutdown disconnects the client created in init', async () => {
    process.env.BAMBU_HOST = 'h'
    process.env.BAMBU_SERIAL = 's'
    process.env.BAMBU_ACCESS_CODE = 'c'
    const { default: plugin } = await import('../index')
    await plugin.init({ log: () => {} } as any)
    expect(fakes).toHaveLength(1)
    expect(fakes[0].ended).toBe(false)
    await plugin.shutdown()
    expect(fakes).toHaveLength(1)
    expect(fakes[0].ended).toBe(true)
  })
})
