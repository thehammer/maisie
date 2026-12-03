import { Hono } from "hono";

/** Reads DASHBOARD_MQTT_USER and DASHBOARD_MQTT_PASSWORD; accepts process.env or a test stand-in. */
export type DashboardMqttEnv = Record<string, string | undefined>;

/**
 * Hands the dashboard the credentials of its read-only Mosquitto account.
 *
 * The dashboard uses MQTT only as a "something changed, refetch now" nudge and never
 * publishes. Its account (`dashboard` in config/mosquitto.passwd) is limited by
 * config/mosquitto.acl to subscribing to exactly those nudge topics, so these
 * credentials cannot publish or reach control topics. They are served at runtime
 * instead of being baked into the JavaScript bundle.
 *
 * When not configured (for example local dev with an open broker) the route answers
 * 404 and the dashboard falls back to connecting without credentials.
 */
export function createMqttRouter(env: DashboardMqttEnv = process.env) {
  const router = new Hono();

  router.get("/mqtt/dashboard-credentials", (c) => {
    c.header("Cache-Control", "no-store");

    // The API allows cross-origin reads (cors() is open app-wide), so without this a web page
    // the user merely visits could fetch these credentials from the LAN. Browsers label every
    // request with Sec-Fetch-Site; refuse anything that is not the dashboard itself. Requests
    // without the header (curl, server-side proxies) are not browsers and are allowed.
    const site = c.req.header("Sec-Fetch-Site");
    if (site && site !== "same-origin" && site !== "none") {
      return c.json({ error: "forbidden" }, 403);
    }

    const username = env.DASHBOARD_MQTT_USER;
    const password = env.DASHBOARD_MQTT_PASSWORD;
    if (!username || !password) {
      return c.json({ configured: false }, 404);
    }
    return c.json({ configured: true, username, password });
  });

  return router;
}
