/**
 * Tests for GET /mqtt/dashboard-credentials.
 *
 * The dashboard fetches its read-only broker account from here at runtime.
 * Behaviour covered: credentials returned when configured, a clean 404 when not
 * (so local dev can fall back to an open broker), and no caching of the secret.
 */

import { describe, test, expect } from "bun:test";
import { createMqttRouter } from "../mqtt";

describe("GET /mqtt/dashboard-credentials", () => {
  test("returns the configured read-only credentials", async () => {
    const router = createMqttRouter({ DASHBOARD_MQTT_USER: "dashboard", DASHBOARD_MQTT_PASSWORD: "s3cret" });
    const res = await router.request("/mqtt/dashboard-credentials");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ configured: true, username: "dashboard", password: "s3cret" });
  });

  test("is marked uncacheable so browsers and proxies do not store the secret", async () => {
    const router = createMqttRouter({ DASHBOARD_MQTT_USER: "dashboard", DASHBOARD_MQTT_PASSWORD: "s3cret" });
    const res = await router.request("/mqtt/dashboard-credentials");
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  test("answers 404 with configured:false when nothing is set", async () => {
    const router = createMqttRouter({});
    const res = await router.request("/mqtt/dashboard-credentials");
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ configured: false });
  });

  test("answers 404 when only half the credential is set", async () => {
    const onlyUser = createMqttRouter({ DASHBOARD_MQTT_USER: "dashboard" });
    expect((await onlyUser.request("/mqtt/dashboard-credentials")).status).toBe(404);
    const onlyPass = createMqttRouter({ DASHBOARD_MQTT_PASSWORD: "s3cret" });
    expect((await onlyPass.request("/mqtt/dashboard-credentials")).status).toBe(404);
  });

  test("serves the dashboard's own same-origin request", async () => {
    const router = createMqttRouter({ DASHBOARD_MQTT_USER: "dashboard", DASHBOARD_MQTT_PASSWORD: "s3cret" });
    const res = await router.request("/mqtt/dashboard-credentials", { headers: { "Sec-Fetch-Site": "same-origin" } });
    expect(res.status).toBe(200);
  });

  test("refuses a request a browser marks cross-site, without leaking the secret", async () => {
    const router = createMqttRouter({ DASHBOARD_MQTT_USER: "dashboard", DASHBOARD_MQTT_PASSWORD: "s3cret" });
    for (const site of ["cross-site", "same-site"]) {
      const res = await router.request("/mqtt/dashboard-credentials", { headers: { "Sec-Fetch-Site": site } });
      expect(res.status).toBe(403);
      expect(await res.text()).not.toContain("s3cret");
    }
  });

  test("never echoes the password for a not-configured response", async () => {
    const router = createMqttRouter({ DASHBOARD_MQTT_PASSWORD: "s3cret" });
    const body = await (await router.request("/mqtt/dashboard-credentials")).text();
    expect(body).not.toContain("s3cret");
  });
});
