import { describe, expect, test } from "bun:test";
import { EventEmitter } from "events";
import { createBambuClient } from "../bambu-client";

class FakeMqtt extends EventEmitter {
  ended = false;
  subscribe(_topic: string, cb: (err?: Error) => void) {
    cb();
  }
  publish() {}
  end(_force?: boolean) {
    this.ended = true;
  }
}

function setup() {
  const clients: FakeMqtt[] = [];
  const mqttConnect = ((_url: string) => {
    const c = new FakeMqtt();
    clients.push(c);
    return c;
  }) as any;
  const bambu = createBambuClient({ host: "10.0.0.1", serial: "S", accessCode: "x", mqttConnect });
  return { clients, bambu };
}

describe("bambu client connection lifecycle", () => {
  test("repeated failed connects leave no live clients behind", async () => {
    const { clients, bambu } = setup();
    for (let i = 0; i < 5; i++) {
      const p = bambu.connect();
      clients[i].emit("error", new Error("ECONNREFUSED"));
      await expect(p).rejects.toThrow("ECONNREFUSED");
    }
    expect(clients).toHaveLength(5);
    expect(clients.every((c) => c.ended)).toBe(true);
  });

  test("connecting again ends the previous client", async () => {
    const { clients, bambu } = setup();
    const p1 = bambu.connect();
    clients[0].emit("connect");
    await p1;
    const p2 = bambu.connect();
    expect(clients[0].ended).toBe(true);
    clients[1].emit("connect");
    await p2;
    expect(clients.filter((c) => !c.ended)).toHaveLength(1);
  });

  test("disconnect ends the live client", async () => {
    const { clients, bambu } = setup();
    const p = bambu.connect();
    clients[0].emit("connect");
    await p;
    bambu.disconnect();
    expect(clients[0].ended).toBe(true);
  });

  test("timeout ends the attempt's client", async () => {
    const { clients, bambu } = setup();
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((fn: () => void) => realSetTimeout(fn, 1)) as any;
    try {
      await expect(bambu.connect()).rejects.toThrow("Connection timeout");
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
    expect(clients[0].ended).toBe(true);
  });

  test("status callbacks keep working across reconnects without duplication", async () => {
    const { clients, bambu } = setup();
    const seen: string[] = [];
    bambu.onStatus((s) => seen.push(s.state));
    for (let i = 0; i < 2; i++) {
      const p = bambu.connect();
      clients[i].emit("connect");
      await p;
    }
    clients[1].emit("message", "t", Buffer.from(JSON.stringify({ print: { gcode_state: "IDLE" } })));
    expect(seen).toEqual(["IDLE"]);
  });
});
