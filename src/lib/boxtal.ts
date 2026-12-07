import "server-only";

import { unstable_cache } from "next/cache";

// Devis Colissimo à domicile chez Boxtal (API v1 « /cotation » : la v3 ne fait
// pas de devis). Un devis par tranche de poids, vers une adresse de référence :
// le tarif Colissimo est le même partout en France métropolitaine et en Corse.
// Mis en cache 24 h, clé = l'adresse de la requête (sans les clés d'API) : le panier,
// la fiche produit et le paiement lisent le même devis. Une erreur n'est jamais
// gardée ; Boxtal en panne, Next resservit le dernier devis (requête, régénération
// ou build), 3 jours au plus (au-delà : prix de secours, et l'erreur est journalisée).
// Pas le cache de fetch : Next y retire `signal` au renouvellement d'un devis périmé,
// et un Boxtal muet bloquait alors un build pendant des minutes.

const OFFER = "POFRColissimoAccess";
/** « Tissus, vêtements neufs » (catégories Boxtal). */
const CONTENT_CODE = "40110";
/** Taille du colis (pochette plastique remplie), en cm. shortcut: dimensions provisoires, à remplacer par celles de l'atelier. */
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

/** Prix TTC d'un devis ; lève une erreur si Boxtal ne répond pas (5 s), refuse ou n'a pas l'offre. */
async function quote(url: string): Promise<number> {
  const auth = Buffer.from(`${process.env.BOXTAL_ACCESS_KEY}:${process.env.BOXTAL_SECRET_KEY}`).toString("base64");
  const res = await fetch(url, {
    headers: { Authorization: `Basic ${auth}`, Accept: "application/xml" },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${body.slice(0, 200)}`);
  const ttc = parseQuote(body);
  if (ttc === null) throw new Error(`offre ${OFFER} absente de la réponse`);
  return ttc;
}

const datedQuote = async (url: string) => ({ ttc: await quote(url), at: Date.now() });
/**
 * Devis daté (`at`, ms), partagé entre requêtes et instances. `bind` : la clé de
 * unstable_cache contient le code de la fonction, minifié autrement dans les pages et
 * dans la route de paiement, qui ne partageraient plus le devis. Changer « v1 » si la
 * forme du devis gardé change.
 */
const cachedQuote = unstable_cache(datedQuote.bind(null), ["boxtal-cotation-v1"], { revalidate: 86400 });

/** Adresse du devis d'un colis de `grams`. */
function quoteUrl(grams: number): string {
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
  const api = process.env.BOXTAL_API_URL?.trim() || "https://www.envoimoinscher.com/api/v1";
  return `${api}/cotation?${params}`;
}

/** Port Colissimo TTC d'un colis de `grams` au plus, arrondi au 0,10 € supérieur ; null si Boxtal n'est pas branché ou ne répond pas. */
export async function colissimoPrice(grams: number): Promise<number | null> {
  if (!process.env.BOXTAL_ACCESS_KEY || !process.env.BOXTAL_SECRET_KEY) return null;
  try {
    const { ttc, at } = await cachedQuote(quoteUrl(grams));
    if (Date.now() - at > MAX_AGE_MS) throw new Error("devis de plus de 3 jours (Boxtal ne répond plus)");
    return roundUpTenth(ttc);
  } catch (e) {
    console.error(`[boxtal] devis ${grams} g :`, e);
    return null;
  }
}
