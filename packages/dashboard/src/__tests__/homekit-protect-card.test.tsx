import { describe, test, expect } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { HomekitProtectView } from "../components/HomekitProtectCard";

const okHealth = {
  status: "ok" as const,
  protect: { state: "ok", cooldownSeconds: 0 },
  hap: { paired: true, port: 51830 },
  accessories: 13,
  accessoriesNotResponding: 0,
  activeStreams: 2,
};

describe("HomekitProtectCard", () => {
  test("ok: shows OK, paired, accessory count and active streams, no not-responding row", () => {
    const html = renderToStaticMarkup(<HomekitProtectView health={okHealth} />);
    expect(html).toContain("OK");
    expect(html).toContain("badge-green");
    expect(html).toContain("Yes");
    expect(html).toContain("13");
    expect(html).toContain("Active streams");
    expect(html).not.toContain("Not responding");
  });

  test("degraded: shows the Protect state, cooldown remaining and not-responding accessories", () => {
    const html = renderToStaticMarkup(
      <HomekitProtectView
        health={{
          ...okHealth,
          status: "degraded",
          protect: { state: "cooldown", cooldownSeconds: 754 },
          accessoriesNotResponding: 13,
        }}
      />,
    );
    expect(html).toContain("DEGRADED");
    expect(html).toContain("badge-yellow");
    expect(html).toContain("Login cooldown");
    expect(html).toContain("12m 34s");
    expect(html).toContain("Not responding");
  });

  test("degraded: an unpaired bridge says so", () => {
    const html = renderToStaticMarkup(
      <HomekitProtectView health={{ ...okHealth, status: "degraded", hap: { paired: false, port: 51830 } }} />,
    );
    expect(html).toContain("No");
  });

  test("down: shows DOWN and no device details", () => {
    const html = renderToStaticMarkup(<HomekitProtectView health={{ status: "down" }} />);
    expect(html).toContain("DOWN");
    expect(html).toContain("badge-red");
    expect(html).not.toContain("Accessories");
    expect(html).not.toContain("Active streams");
  });
});
