// Frais de port au poids : Colissimo à domicile, France métropolitaine et Corse.
// Partagé par le panier (navigateur) et la réservation (serveur) : le port
// affiché dans le panier est celui que la commande fige au moment de payer.
// Les prix par tranche viennent de Boxtal (src/lib/boxtal.ts, via shop.ts).

/** Tranches de poids Colissimo, en grammes (borne haute incluse). */
export const WEIGHT_BRACKETS_G = [250, 500, 750, 1000, 2000, 5000, 10000, 15000, 30000] as const;

/** Pochette plastique d'expédition (pas de carton), ajoutée au poids des articles. shortcut: estimation, à remplacer par la pochette pesée. */
export const PACKAGING_G = 30;

/** Prix TTC par tranche (même ordre que WEIGHT_BRACKETS_G) et prix de secours. */
export type ShippingRates = { brackets: number[]; fallback: number };

/** Poids du colis en grammes (emballage compris), ou null si un article n'a pas de poids. */
export function parcelGrams(items: { weightG?: number | null; quantity: number }[]): number | null {
  let grams = PACKAGING_G;
  for (const item of items) {
    if (!item.weightG || item.weightG <= 0) return null;
    grams += item.weightG * item.quantity;
  }
  return grams;
}

/** Port d'un colis : le prix de sa tranche, ou le prix de secours (poids inconnu, plus de 30 kg). */
export function shippingFor(grams: number | null, rates: ShippingRates): number {
  if (grams === null) return rates.fallback;
  const i = WEIGHT_BRACKETS_G.findIndex((max) => grams <= max);
  return i === -1 ? rates.fallback : (rates.brackets[i] ?? rates.fallback);
}
