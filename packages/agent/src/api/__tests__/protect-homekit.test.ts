/**
 * GET /protect/homekit proxies the HomeKit bridge's health endpoint for the dashboard card.
 * Fetch is mocked at the boundary; the router is exercised through its HTTP surface.
 */

import { describe, test, expect } from "bun:test";
import { createProtectRouter } from "../protect";

const health = {
  status: "ok",
  protect: { state: "ok", cooldownSeconds: 0 },
  hap: { paired: true, port: 51830 },
  accessories: 13,
  accessoriesNotResponding: 0,
  activeStreams: 0,
};

function routerWith(fetchImpl: typeof fetch) {
  return createProtectRouter({ protect: undefined } as never, { fetch: fetchImpl, host: "192.168.1.10" });
}

describe("GET /protect/homekit", () => {
  test("passes the bridge's health through when it is up, calling its health port on the LAN host", async () => {
    let requested = "";
    const router = routerWith((async (url: string) => {
      requested = url;
      return new Response(JSON.stringify(health), { status: 200 });
    }) as never);
    const res = await router.request("/protect/homekit");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(health);
    expect(requested).toBe("http://192.168.1.10:5057/health");
  });

  test("answers { status: 'down' } when the bridge is unreachable", async () => {
    const router = routerWith((async () => {
      throw new Error("ECONNREFUSED");
    }) as never);
    const res = await router.request("/protect/homekit");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "down" });
  });

  test("answers { status: 'down' } when the bridge returns an error status", async () => {
    const router = routerWith((async () => new Response("nope", { status: 500 })) as never);
    expect(await (await router.request("/protect/homekit")).json()).toEqual({ status: "down" });
  });

  test("answers { status: 'down' } when the bridge does not answer within the timeout", async () => {
    const router = routerWith(((_url: string, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      })) as never);
    const res = await router.request("/protect/homekit");
    expect(await res.json()).toEqual({ status: "down" });
  }, 5000);
});
