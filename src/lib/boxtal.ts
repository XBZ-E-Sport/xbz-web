import "server-only";

// Devis Colissimo à domicile chez Boxtal (API v1 « /cotation » : la v3 ne fait
// pas de devis). Un devis par tranche de poids, vers une adresse de référence :
// le tarif Colissimo est le même partout en France métropolitaine et en Corse.
// Cache de données de fetch, 24 h : sa clé (URL et en-têtes) est la même pour le
// panier, la fiche produit et le paiement, qui lisent donc le même devis. Seule
// une réponse 200 est gardée ; Boxtal en panne, le dernier devis sert encore,
// 3 jours au plus (au-delà : prix de secours, et l'erreur est journalisée).

const OFFER = "POFRColissimoAccess";
/** « Tissus, vêtements neufs » (catégories Boxtal). */
const CONTENT_CODE = "40110";
/** Carton standard, en cm. shortcut: dimensions provisoires, à remplacer par celles de l'atelier. */
const BOX = { longueur: 30, largeur: 25, hauteur: 10 };
const FROM = { pays: "FR", code_postal: "76140", ville: "Petit-Quevilly", type: "entreprise" };
const TO = { pays: "FR", code_postal: "75001", ville: "Paris", type: "particulier" };

/** Prix TTC (€) de l'offre Colissimo domicile dans une réponse XML de /cotation, ou null. */
export function parseQuote(xml: string): number | null {
  for (const offer of xml.split("<offer>").slice(1)) {
    if (!offer.includes("<code>POFR</code>") || !offer.includes("<code>ColissimoAccess</code>")) continue;
    const ttc = Number(/<tax-inclusive>\s*([\d.]+)\s*<\/tax-inclusive>/.exec(offer)?.[1]);
    return Number.isFinite(ttc) && ttc > 0 ? ttc : null;
  }
  return null;
}

/** Délai de réponse de Boxtal, en ms. */
const TIMEOUT_MS = 5000;
/** Âge maximal d'un devis resservi faute de réponse de Boxtal. */
const MAX_AGE_MS = 3 * 86400_000;

/** Arrondi au 0,10 € supérieur (9,36 → 9,40). */
export const roundUpTenth = (euros: number) => Math.ceil(Math.round(euros * 100) / 10) / 10;

async function quote(grams: number): Promise<number> {
  const params = new URLSearchParams({
    "colis_1.poids": String(grams / 1000),
    "colis_1.longueur": String(BOX.longueur),
    "colis_1.largeur": String(BOX.largeur),
    "colis_1.hauteur": String(BOX.hauteur),
    code_contenu: CONTENT_CODE,
    "offers[0]": OFFER,
  });
  for (const [k, v] of Object.entries(FROM)) params.set(`expediteur.${k}`, v);
  for (const [k, v] of Object.entries(TO)) params.set(`destinataire.${k}`, v);
  const auth = Buffer.from(`${process.env.BOXTAL_ACCESS_KEY}:${process.env.BOXTAL_SECRET_KEY}`).toString("base64");
  const api = process.env.BOXTAL_API_URL?.trim() || "https://www.envoimoinscher.com/api/v1";
  const call = fetch(`${api}/cotation?${params}`, {
    headers: { Authorization: `Basic ${auth}`, Accept: "application/xml" },
    signal: AbortSignal.timeout(TIMEOUT_MS),
    next: { revalidate: 86400 },
  }).then(async (r) => ({ res: r, body: await r.text() }));
  // Next retire `signal` quand il renouvelle un devis périmé : sans cette borne, une page en
  // régénération (ou un build) attendrait Boxtal jusqu'à 5 minutes.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`pas de réponse en ${TIMEOUT_MS / 1000} s`)), TIMEOUT_MS);
  });
  const { res, body } = await Promise.race([call, late]).finally(() => clearTimeout(timer));
  if (!res.ok) throw new Error(`HTTP ${res.status} ${body.slice(0, 200)}`);
  // Réponse en cache : son en-tête Date est celui de la réponse d'origine.
  const age = Date.now() - Date.parse(res.headers.get("date") ?? "");
  if (age > MAX_AGE_MS) throw new Error(`devis de plus de 3 jours (Boxtal ne répond plus)`);
  const ttc = parseQuote(body);
  if (ttc === null) throw new Error(`offre ${OFFER} absente de la réponse`);
  return ttc;
}

/** Port Colissimo TTC d'un colis de `grams` au plus, arrondi au 0,10 € supérieur ; null si Boxtal n'est pas branché ou ne répond pas. */
export async function colissimoPrice(grams: number): Promise<number | null> {
  if (!process.env.BOXTAL_ACCESS_KEY || !process.env.BOXTAL_SECRET_KEY) return null;
  try {
    return roundUpTenth(await quote(grams));
  } catch (e) {
    console.error(`[boxtal] devis ${grams} g :`, e);
    return null;
  }
}
