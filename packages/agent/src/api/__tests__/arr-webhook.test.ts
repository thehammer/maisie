/**
 * The Sonarr/Radarr webhooks are reachable by anything on the LAN, so: the shared secret is enforced when configured, and a
 * payload path can never resolve outside the media library. Behaviour only: inputs in, decisions out, plus the routes over HTTP.
 */

import { describe, test, expect, afterEach } from "bun:test";
import { arrPathToHost, webhookAuthorized } from "../arr-webhook";
import { createMediaRouter } from "../media";

describe("arrPathToHost", () => {
  test("translates paths under each known mount", () => {
    expect(arrPathToHost("/tv/Show/S01E01.mkv")).toBe("/mnt/nas/plex-library/TV Shows/Show/S01E01.mkv");
    expect(arrPathToHost("/movies/Film (2020)/Film.mkv")).toBe("/mnt/nas/plex-library/Movies/Film (2020)/Film.mkv");
    expect(arrPathToHost("/media/TV Shows/Show/a.mkv")).toBe("/mnt/nas/plex-library/TV Shows/Show/a.mkv");
    expect(arrPathToHost("/media/Movies/Film/a.mkv")).toBe("/mnt/nas/plex-library/Movies/Film/a.mkv");
  });

  test("refuses paths that climb out of the library with ..", () => {
    expect(arrPathToHost("/tv/../../etc/passwd")).toBeNull();
    expect(arrPathToHost("/movies/../../../root/.ssh/id_ed25519")).toBeNull();
    expect(arrPathToHost("/tv/Show/../../../../etc/passwd")).toBeNull();
  });

  test("allows .. that stays inside the same mount", () => {
    expect(arrPathToHost("/tv/Show/../Other/a.mkv")).toBe("/mnt/nas/plex-library/TV Shows/Other/a.mkv");
  });

  test("refuses unknown prefixes and the bare mount itself", () => {
    expect(arrPathToHost("/etc/passwd")).toBeNull();
    expect(arrPathToHost("/tvshows/a.mkv")).toBeNull();
    expect(arrPathToHost("/tv/")).toBeNull();
  });

  test("refuses anything that is not a plain string", () => {
    expect(arrPathToHost(undefined)).toBeNull();
    expect(arrPathToHost(42)).toBeNull();
    expect(arrPathToHost({ path: "/tv/a.mkv" })).toBeNull();
    expect(arrPathToHost("/tv/a.mkv\0../../etc/passwd")).toBeNull();
  });
});

describe("webhookAuthorized", () => {
  test("allows everything while no secret is configured", () => {
    expect(webhookAuthorized(undefined, undefined, undefined)).toBe(true);
  });

  test("accepts the secret in X-Webhook-Secret", () => {
    expect(webhookAuthorized("s3cret", "s3cret", undefined)).toBe(true);
  });

  test("accepts the secret as the Basic auth password, with any username", () => {
    const basic = (user: string, pw: string) => `Basic ${Buffer.from(`${user}:${pw}`).toString("base64")}`;
    expect(webhookAuthorized("s3cret", undefined, basic("sonarr", "s3cret"))).toBe(true);
    expect(webhookAuthorized("s3cret", undefined, basic("", "s3cret"))).toBe(true);
  });

  test("rejects a missing, wrong or differently sized secret", () => {
    expect(webhookAuthorized("s3cret", undefined, undefined)).toBe(false);
    expect(webhookAuthorized("s3cret", "nope", undefined)).toBe(false);
    expect(webhookAuthorized("s3cret", "s3cret-and-more", undefined)).toBe(false);
    expect(webhookAuthorized("s3cret", undefined, `Basic ${Buffer.from("u:nope").toString("base64")}`)).toBe(false);
  });

  test("rejects malformed Authorization headers", () => {
    expect(webhookAuthorized("s3cret", undefined, "Bearer s3cret")).toBe(false);
    expect(webhookAuthorized("s3cret", undefined, "Basic !!!")).toBe(false);
    expect(webhookAuthorized("s3cret", undefined, `Basic ${Buffer.from("no-colon").toString("base64")}`)).toBe(false);
  });
});

describe("the webhook routes", () => {
  const saved = process.env.ARR_WEBHOOK_SECRET;
  afterEach(() => {
    if (saved === undefined) delete process.env.ARR_WEBHOOK_SECRET;
    else process.env.ARR_WEBHOOK_SECRET = saved;
  });

  // eventType "Test" is a no-op in the handler, so a request that gets through only has to answer ok.
  const post = (router: ReturnType<typeof createMediaRouter>, url: string, headers: Record<string, string> = {}) =>
    router.request(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ eventType: "Test" }),
    });

  for (const route of ["/sonarr/webhook", "/radarr/webhook"]) {
    test(`${route} answers 401 without the secret once one is configured`, async () => {
      process.env.ARR_WEBHOOK_SECRET = "s3cret";
      const router = createMediaRouter({} as never);
      expect((await post(router, route)).status).toBe(401);
      expect((await post(router, route, { "x-webhook-secret": "wrong" })).status).toBe(401);
    });

    test(`${route} answers ok with the secret`, async () => {
      process.env.ARR_WEBHOOK_SECRET = "s3cret";
      const router = createMediaRouter({} as never);
      const res = await post(router, route, { "x-webhook-secret": "s3cret" });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
    });

    test(`${route} keeps working with no secret configured`, async () => {
      delete process.env.ARR_WEBHOOK_SECRET;
      const router = createMediaRouter({} as never);
      expect((await post(router, route)).status).toBe(200);
    });
  }
});
