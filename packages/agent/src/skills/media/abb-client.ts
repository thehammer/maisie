// Direct AudioBookBay search via the VPN-routed Transmission container.
// Used as a fallback when Prowlarr's ABB indexer is circuit-broken or rate-limited.
//
// ABB blocks Tokyo's real IP after bulk searches. The Transmission container
// routes all traffic through OpenVPN, giving us a clean IP that ABB accepts.
// We run curl inside the container via `docker exec`.

const ABB_BASE = "https://audiobookbay.lu";
const ABB_CONTAINER = process.env.TRANSMISSION_CONTAINER ?? "transmission";
const ABB_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36";

const TRACKERS = [
  "udp%3A%2F%2Ftracker.opentrackr.org%3A1337%2Fannounce",
  "udp%3A%2F%2Fopen.tracker.cl%3A1337%2Fannounce",
  "udp%3A%2F%2Ftracker.openbittorrent.com%3A6969%2Fannounce",
].join("&tr=");

const BL_AUTHORS = new Set([
  "dan abnett", "guy haley", "gav thorpe", "andy clark", "nick kyme",
  "chris wraight", "mike brooks", "rob young", "justin d hill", "peter fehervari",
  "andy hoare", "darius hinks", "ian st martin", "david annandale", "william king",
  "graham mcneill", "aaron dembski-bowden", "ben counter", "john french",
  "sandy mitchell", "steve lyons", "marc collins", "victoria hayward",
  "jude reid", "nate crowley", "denny flowers", "jonathan d beer",
  "noah van nguyen", "r s wilt", "rhuairidh james",
]);

export interface ABBResult {
  guid: string;
  title: string;
  size: number;
  seeders: number;
  leechers: number;
  indexer: string;
  downloadUrl: string;
  infoUrl: string;
  publishDate: string;
}

async function curlViaVpn(url: string): Promise<string> {
  const proc = Bun.spawn(
    ["docker", "exec", ABB_CONTAINER, "curl", "-s", "--max-time", "20", "-A", ABB_UA, url],
    { stdout: "pipe", stderr: "pipe" },
  );
  await proc.exited;
  return new Response(proc.stdout).text();
}

function parseRssResults(xml: string): Array<{ title: string; url: string }> {
  // ABB search RSS — plain-text titles (not CDATA), /abss/ links
  const titles = Array.from(xml.matchAll(/<title>([^<]{3,120})<\/title>/g), m => m[1]);
  const links = Array.from(
    xml.matchAll(/<link>(https:\/\/audiobookbay\.lu\/abss\/[^<]+)<\/link>/g),
    m => m[1],
  );
  // titles[0] is the channel title — skip it
  return links.map((url, i) => ({ url, title: titles[i + 1] ?? "" })).filter(r => r.title);
}

function extractInfoHash(html: string): string | null {
  // 40-char hex — info hash is always present in the page detail table
  const m = html.match(/\b([a-fA-F0-9]{40})\b/);
  return m ? m[1] : null;
}

function makeMagnet(infohash: string, title: string): string {
  const dn = encodeURIComponent(title);
  return `magnet:?xt=urn:btih:${infohash}&dn=${dn}&tr=${TRACKERS}`;
}

function scoreMatch(resultTitle: string, query: string): number {
  const r = resultTitle.toLowerCase();
  const t = query.toLowerCase();
  const hasBl = [...BL_AUTHORS].some(a => r.includes(a));
  const hasWh = r.includes("warhammer") || r.includes("40,000") || r.includes("black library");
  if (!hasBl && !hasWh) return 0;
  const score = hasBl ? 40 : 20;
  const tWords = new Set(t.match(/\w+/g) ?? []);
  const rWords = new Set(r.match(/\w+/g) ?? []);
  const overlap = [...tWords].filter(w => rWords.has(w)).length / Math.max(tWords.size, 1);
  return score + Math.round(overlap * 40);
}

/** Search ABB for a single title, returning the best-matched result or null. */
export async function searchABB(query: string): Promise<ABBResult | null> {
  // ABB search is case-sensitive — lowercase required
  const q = encodeURIComponent(query.toLowerCase());
  const xml = await curlViaVpn(`${ABB_BASE}/?s=${q}&feed=rss2`);
  const candidates = parseRssResults(xml);
  if (!candidates.length) return null;

  const scored = candidates
    .map(c => ({ ...c, score: scoreMatch(c.title, query) }))
    .filter(c => c.score >= 20)
    .sort((a, b) => b.score - a.score);

  if (!scored.length) return null;
  const best = scored[0];

  // Fetch detail page for info hash — brief pause to be polite
  await Bun.sleep(3_000);
  const detailHtml = await curlViaVpn(best.url);
  const infohash = extractInfoHash(detailHtml);
  if (!infohash) return null;

  const magnet = makeMagnet(infohash, best.title);
  return {
    guid: magnet,
    title: best.title,
    size: 0,
    seeders: 0,
    leechers: 0,
    indexer: "AudioBookBay",
    downloadUrl: magnet,
    infoUrl: best.url,
    publishDate: "",
  };
}

/** Search ABB for multiple titles in sequence with polite delays.
 *  Returns a map of query → result (null if not found). */
export async function searchABBBatch(
  queries: string[],
  delayMs = 8_000,
): Promise<Map<string, ABBResult | null>> {
  const results = new Map<string, ABBResult | null>();
  for (const query of queries) {
    results.set(query, await searchABB(query));
    if (query !== queries[queries.length - 1]) {
      await Bun.sleep(delayMs);
    }
  }
  return results;
}
