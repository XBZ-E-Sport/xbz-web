// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Cache de Next remplacé par un appel direct ; un test peut y substituer un devis déjà en cache.
const cache = vi.hoisted(() => ({ hit: null as null | { ttc: number; at: number }, keys: [] as unknown[], source: "" }));
vi.mock("next/cache", () => ({
  unstable_cache: (fn: (url: string) => Promise<unknown>) => {
    cache.source = String(fn);
    return async (url: string) => {
      cache.keys.push(url);
      return cache.hit ?? fn(url);
    };
  },
}));

const { colissimoPrice, parseQuote, roundUpTenth } = await import("@/lib/boxtal");

// Extrait d'une réponse de /cotation (forme de l'exemple de la documentation Boxtal v1).
const offer = (op: string, service: string, ttc: string) =>
  `<offer><mode>COM</mode><price><currency>EUR</currency><tax-exclusive>1</tax-exclusive><tax-inclusive>${ttc}</tax-inclusive></price>` +
  `<operator><code>${op}</code><label>x</label></operator><service><code>${service}</code></service></offer>`;
const xml = (...offers: string[]) => `<?xml version="1.0"?><cotation><shipment>${offers.join("")}</shipment></cotation>`;

describe("devis Boxtal", () => {
  beforeEach(() => vi.spyOn(console, "error").mockImplementation(() => {}));
  afterEach(() => {
    cache.hit = null;
    cache.keys = [];
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("lit le prix TTC de l'offre Colissimo domicile, pas d'une autre", () => {
    expect(parseQuote(xml(offer("CHRP", "ChronoShoptoShop", "4.50"), offer("POFR", "ColissimoAccess", "9.36")))).toBe(9.36);
    expect(parseQuote(xml(offer("CHRP", "ChronoShoptoShop", "4.50")))).toBeNull();
    expect(parseQuote("<error>bad</error>")).toBeNull();
  });

  it("arrondi au 0,10 € supérieur, sans erreur de virgule flottante", () => {
    expect(roundUpTenth(9.36)).toBe(9.4);
    expect(roundUpTenth(9.3)).toBe(9.3);
    expect(roundUpTenth(8.01)).toBe(8.1);
  });

  it("clé du cache indépendante du bundle : le code de la fonction n'y entre pas", () => {
    expect(cache.source).toBe("function () { [native code] }");
  });

  it("sans clés : aucun appel, null (prix de secours)", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("BOXTAL_ACCESS_KEY", "");
    expect(await colissimoPrice(1000)).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("appel authentifié, poids en kg, offre Colissimo demandée ; erreur HTTP → null", async () => {
    vi.stubEnv("BOXTAL_ACCESS_KEY", "ak");
    vi.stubEnv("BOXTAL_SECRET_KEY", "SECRET42");
    vi.stubEnv("BOXTAL_API_URL", "https://test.envoimoinscher.com/api/v1");
    const fetchMock = vi.fn(async () => new Response(xml(offer("POFR", "ColissimoAccess", "7.21")), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    expect(await colissimoPrice(750)).toBe(7.3);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    // Clé du cache : l'adresse du devis, sans les clés d'API.
    expect(cache.keys).toEqual([url]);
    expect(url).not.toContain("SECRET42");
    expect(init.signal).toBeInstanceOf(AbortSignal);
    const u = new URL(url);
    expect(u.origin + u.pathname).toBe("https://test.envoimoinscher.com/api/v1/cotation");
    expect(u.searchParams.get("colis_1.poids")).toBe("0.75");
    expect(u.searchParams.get("offers[0]")).toBe("POFRColissimoAccess");
    expect(u.searchParams.get("destinataire.pays")).toBe("FR");
    expect((init.headers as Record<string, string>).Authorization).toBe(`Basic ${Buffer.from("ak:SECRET42").toString("base64")}`);

    vi.stubGlobal("fetch", vi.fn(async () => new Response("<error/>", { status: 401 })));
    expect(await colissimoPrice(750)).toBeNull();
  });

  it("Boxtal muet : la requête est abandonnée au bout de 5 s, null (prix de secours)", async () => {
    vi.stubEnv("BOXTAL_ACCESS_KEY", "ak");
    vi.stubEnv("BOXTAL_SECRET_KEY", "sk");
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const aborted = new AbortController();
    timeout.mockReturnValue(aborted.signal);
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_, reject) => init.signal?.addEventListener("abort", () => reject(new Error("TimeoutError"))))),
    );
    const price = colissimoPrice(750);
    aborted.abort();
    expect(await price).toBeNull();
    expect(timeout).toHaveBeenCalledWith(5000);
  });

  it("devis resservi par le cache depuis plus de 3 jours (Boxtal ne répond plus) : null, prix de secours", async () => {
    vi.stubEnv("BOXTAL_ACCESS_KEY", "ak");
    vi.stubEnv("BOXTAL_SECRET_KEY", "sk");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    cache.hit = { ttc: 7.21, at: Date.now() - 2 * 86400_000 };
    expect(await colissimoPrice(750)).toBe(7.3);
    cache.hit = { ttc: 7.21, at: Date.now() - 4 * 86400_000 };
    expect(await colissimoPrice(750)).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
