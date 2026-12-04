"use client";

import { useCallback, useEffect, useMemo, useState, useSyncExternalStore, useTransition } from "react";
import Image from "next/image";
import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";

import { Link } from "@/i18n/navigation";
// Types seulement : lib/boutique tire le client Supabase serveur.
import type { Product, ProductVariant } from "@/lib/boutique";
import { CART_MAX_QUANTITY, CHECKOUT_OPEN_COOKIE, PAYMENT_TAB_KEY, lineKey, type CartLine } from "@/lib/cart";
import { LEGAL } from "@/lib/legal";
import { removeFromCart, setCartQuantity, useCart } from "@/lib/cart-store";
import { formatEuros } from "@/lib/money";
import { printText } from "@/lib/personalization";
import { parcelGrams, shippingFor, type ShippingRates } from "@/lib/shipping";

/** Ce dont le panier a besoin du catalogue (rien de plus ne part au navigateur). */
export type CartProduct = Pick<
  Product,
  "slug" | "name" | "price" | "image" | "icon" | "available" | "personalizable" | "personalizationPrice" | "weightG"
> & {
  variants: ProductVariant[];
};

type Row = {
  line: CartLine;
  product: CartProduct | null;
  variant: ProductVariant | null;
  /** Hors vente, épuisée, supprimée, ou refusée par le serveur au paiement. */
  unavailable: boolean;
  /** Personnalisation que le produit ne propose plus (interrupteur éteint depuis l'ajout). */
  printOff: boolean;
  /** Pièces que cette ligne peut encore atteindre : stock de la taille, autres lignes de la taille déduites. */
  max: number;
  /** Pièces disponibles pour TOUTE la taille (stock affiché, 10 au plus). */
  cap: number;
  /** Prix unitaire, supplément de personnalisation compris. */
  unit: number;
};

// Codes d'erreur de /api/boutique/checkout → clés de traduction.
const ERRORS: Record<string, string> = {
  unavailable: "errClosed",
  rateLimited: "errRate",
  invalid: "errInvalid",
  terms: "errTerms",
  stock: "errStock",
  payment: "errPayment",
  forbidden: "errInvalid",
  personalization: "errPersonalization",
  shipping: "errShipping",
};

const noop = () => () => {};

/** L'onglet part payer : il garde le jeton du cookie (voir PAYMENT_TAB_KEY). */
function markPaymentTab(tab: string): void {
  try {
    sessionStorage.setItem(PAYMENT_TAB_KEY, tab);
  } catch {
    /* stockage indisponible : on retombe sur le cookie seul (voir readCheckoutReturn) */
  }
}

function forgetPaymentTab(): void {
  try {
    sessionStorage.removeItem(PAYMENT_TAB_KEY);
  } catch {
    /* rien à oublier */
  }
}

/**
 * Retour depuis une page de paiement :
 *  - `back`      : « Annuler » sur Stripe (?annule=1) ;
 *  - `open`      : retour dans l'onglet qui a ouvert CE paiement (cookie = jeton gardé par l'onglet) ;
 *  - `elsewhere` : un paiement est ouvert, mais par un AUTRE onglet (ou un onglet fermé, une
 *    ancienne visite) : on ne l'annule pas d'office, on propose de le faire.
 * Stockage de l'onglet illisible (navigation très restreinte) : on suppose que c'est le sien,
 * comme avant.
 */
function readCheckoutReturn(): { back: boolean; open: boolean; elsewhere: boolean } {
  try {
    const back = new URLSearchParams(window.location.search).has("annule");
    const cookie = document.cookie
      .split("; ")
      .find((c) => c.startsWith(`${CHECKOUT_OPEN_COOKIE}=`))
      ?.slice(CHECKOUT_OPEN_COOKIE.length + 1);
    if (!cookie) return { back, open: false, elsewhere: false };
    let mine: boolean;
    try {
      mine = sessionStorage.getItem(PAYMENT_TAB_KEY) === cookie;
    } catch {
      mine = true;
    }
    return { back, open: mine, elsewhere: !mine };
  } catch {
    return { back: false, open: false, elsewhere: false };
  }
}

export default function CartView({
  products,
  shipping,
  open,
}: {
  products: CartProduct[];
  /** Port par tranche de poids (même calcul qu'au paiement). */
  shipping: ShippingRates;
  /** Paiement en ligne activé (Stripe configuré). */
  open: boolean;
}) {
  const t = useTranslations("cart");
  const locale = useLocale();
  const router = useRouter();
  const lines = useCart();
  // Le panier vit dans le navigateur : avant l'hydratation, on ne sait pas
  // s'il est vide. On n'affiche donc « panier vide » qu'une fois monté.
  const mounted = useSyncExternalStore(noop, () => true, () => false);

  const [terms, setTerms] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refused, setRefused] = useState<Set<string>>(() => new Set());
  const [cancelled, setCancelled] = useState(false);
  // Port recalculé par le serveur au clic sur « Payer » : vaut pour ce colis-là seulement.
  const [quoted, setQuoted] = useState<{ parcel: string; amount: number } | null>(null);
  // Paiement ouvert par un autre onglet (ou abandonné en fermant l'onglet) : l'annulation est
  // proposée, jamais imposée. Lu dès le premier rendu : tant qu'il dure, le stock affiché
  // décompte encore la réservation de ce navigateur, donc le panier n'est ni corrigé ni payable.
  const [elsewhere, setElsewhere] = useState(() => typeof window !== "undefined" && readCheckoutReturn().elsewhere);
  // Réservation de ce navigateur en cours de restitution, puis catalogue relu.
  // Lu dès le premier rendu client : rien du panier ne doit s'afficher (ni
  // être corrigé) sur la base d'un stock qui décompte encore ses articles.
  const [releasing, setReleasing] = useState(() => {
    if (typeof window === "undefined") return false;
    const r = readCheckoutReturn();
    return r.back || r.open;
  });
  const [refreshing, startRefresh] = useTransition();
  const settling = releasing || refreshing;

  const index = useMemo(() => {
    const map = new Map<string, { product: CartProduct; variant: ProductVariant }>();
    for (const product of products) for (const variant of product.variants) map.set(variant.id, { product, variant });
    return map;
  }, [products]);

  const rows: Row[] = useMemo(
    () =>
      lines.map((line) => {
        const hit = index.get(line.variantId) ?? null;
        const cap = hit ? Math.min(CART_MAX_QUANTITY, hit.variant.stock) : 0;
        // Les autres lignes de la même taille (autre texte imprimé) partagent le même stock.
        const others = lines.reduce(
          (n, l) =>
            l.variantId === line.variantId && l !== line && !(l.print && hit && !hit.product.personalizable)
              ? n + l.quantity
              : n,
          0,
        );
        const max = Math.max(0, cap - others);
        const printOff = Boolean(line.print && hit && !hit.product.personalizable);
        const unavailable =
          !hit || !open || !hit.product.available || cap <= 0 || refused.has(line.variantId) || printOff;
        const unit = hit ? hit.product.price + (line.print ? hit.product.personalizationPrice : 0) : 0;
        return { line, product: hit?.product ?? null, variant: hit?.variant ?? null, unavailable, printOff, max, cap, unit };
      }),
    [lines, index, open, refused],
  );
  const payable = rows.filter((r) => !r.unavailable);
  const subtotal = payable.reduce((sum, r) => sum + r.unit * r.line.quantity, 0);
  // Pièces personnalisées payables : accordent « un article » / « N articles » dans l'avertissement.
  const printCount = payable.reduce((n, r) => (r.line.print ? n + r.line.quantity : n), 0);
  const hasPrint = printCount > 0;
  const parcel = JSON.stringify(payable.map((r) => [r.line.variantId, r.line.quantity]));
  const shippingCost =
    quoted?.parcel === parcel
      ? quoted.amount
      : shippingFor(parcelGrams(payable.map((r) => ({ weightG: r.product?.weightG, quantity: r.line.quantity }))), shipping);
  const total = payable.length ? subtotal + shippingCost : 0;

  // Quantité au-delà du stock affiché (pièces vendues depuis l'ajout) : on la
  // ramène au disponible plutôt que de faire payer autre chose que ce qu'on voit.
  useEffect(() => {
    if (settling || elsewhere) return;
    // Le stock d'une taille se partage entre ses lignes, dans l'ordre du panier :
    // les premières gardent leurs pièces, les DERNIÈRES sont ramenées au reste.
    const left = new Map<string, number>();
    for (const r of rows) {
      if (r.unavailable) continue;
      const remaining = left.get(r.line.variantId) ?? r.cap;
      if (r.line.quantity > remaining) setCartQuantity(lineKey(r.line), remaining);
      left.set(r.line.variantId, Math.max(0, remaining - r.line.quantity));
    }
  }, [rows, settling, elsewhere]);

  // Rend la réservation de ce navigateur, PUIS relit le catalogue ; d'ici là, le
  // panier attend au lieu d'afficher « plus disponible » ses propres articles.
  const releaseReservation = useCallback(
    (back: boolean) => {
      setReleasing(true);
      fetch("/api/boutique/cancel", { method: "POST" })
        .then(async (res) => {
          const body = (await res.json().catch(() => ({}))) as { ok?: boolean; released?: boolean };
          return { ...body, httpOk: res.ok, status: res.status };
        })
        .catch(() => ({ httpOk: false, ok: false, released: false, status: 0 }))
        .then((data: { ok?: boolean; released?: boolean; httpOk: boolean; status: number }) => {
          if (!data.httpOk || !data.ok) {
            // Annulation non confirmée (hors ligne…) : la réservation tient peut-être encore,
            // et le stock affiché la décompte. Quel que soit le chemin, on le dit et on passe
            // en « paiement ouvert ailleurs » : panier ni rogné ni payable, et le bouton du
            // bandeau permet de réessayer. L'adresse « Annuler » de Stripe est nettoyée.
            setElsewhere(true);
            // 503 : la route a répondu, mais Stripe ou la base non (le réseau du client n'y est pour rien).
            setError(t(data.status === 503 ? "errCancelService" : "errNetwork"));
            if (back) startRefresh(() => router.replace(window.location.pathname, { scroll: false }));
            return;
          }
          if (back) setCancelled(true);
          forgetPaymentTab();
          setElsewhere(false);
          setError(null);
          startRefresh(() => {
            // Adresse nettoyée PAR LE ROUTEUR (un `history.replaceState` direct
            // serait annulé par le rafraîchissement) : recharger la page ne
            // réannonce pas l'annulation.
            if (back) router.replace(window.location.pathname, { scroll: false });
            // Catalogue relu, même sans stock rendu par CET appel (rendu par le webhook, ou
            // par un essai précédent dont la réponse s'est perdue) : le stock à jour s'affiche.
            router.refresh();
          });
        })
        .finally(() => setReleasing(false));
    },
    [router, t],
  );

  // Retour depuis une page de paiement — « Annuler » sur Stripe (?annule=1) ou
  // simple retour arrière dans l'onglet qui a payé : les articles de CE navigateur
  // sont encore réservés, donc décomptés du stock affiché. On rend la réservation.
  // Paiement ouvert dans un AUTRE onglet : on le signale, sans l'annuler d'office.
  // Aussi au retour arrière servi depuis le cache du navigateur (bfcache) : la page
  // n'est alors pas remontée, l'événement `pageshow` est le seul signal.
  useEffect(() => {
    const check = () => {
      const { back, open, elsewhere: other } = readCheckoutReturn();
      // « Paiement annulé » n'est annoncé qu'une fois la réservation vraiment rendue.
      if (back || open) releaseReservation(back);
      else setElsewhere(other);
    };
    // Lecture de l'adresse, des cookies et du stockage de l'onglet (système externe) :
    // c'est l'usage même d'un effet.
    check();
    const onShow = (e: PageTransitionEvent) => {
      if (!e.persisted) return;
      // Page restaurée telle qu'au départ vers Stripe : le bouton était resté occupé.
      setBusy(false);
      check();
    };
    window.addEventListener("pageshow", onShow);
    return () => window.removeEventListener("pageshow", onShow);
  }, [releaseReservation]);

  async function pay() {
    if (!terms) {
      setError(t("errTerms"));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/boutique/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          lines: payable.map((r) => ({
            variantId: r.line.variantId,
            quantity: r.line.quantity,
            ...(r.line.print ? { print: r.line.print } : {}),
          })),
          locale,
          terms: true,
          shipping: shippingCost,
        }),
      });
      const data: { ok?: boolean; url?: string; tab?: string; code?: string; unavailable?: string[]; shipping?: number } = await res
        .json()
        .catch(() => ({}));
      if (res.ok && data.ok && data.url) {
        // Départ vers la page de paiement Stripe (le bouton reste occupé). Cet onglet
        // garde le jeton du paiement : lui seul l'annule d'office en revenant.
        if (data.tab) markPaymentTab(data.tab);
        window.location.assign(data.url);
        return;
      }
      if (data.code === "stock") {
        setRefused(new Set(data.unavailable ?? []));
        router.refresh();
      }
      if (data.code === "personalization") router.refresh();
      // Port recalculé : montant du serveur pour ce colis, et tarifs relus pour les suivants.
      if (data.code === "shipping") {
        if (typeof data.shipping === "number") setQuoted({ parcel, amount: data.shipping });
        router.refresh();
      }
      setError(t(ERRORS[data.code ?? ""] ?? "errPayment"));
    } catch {
      setError(t("errNetwork"));
    }
    setBusy(false);
  }

  if (!mounted || (lines.length > 0 && settling)) {
    return (
      <p role="status" className="card-xbz p-10 text-center text-neutral-400">
        {t("loading")}
      </p>
    );
  }

  if (lines.length === 0) {
    return (
      <div className="card-xbz flex flex-col items-center gap-5 p-10 text-center">
        {cancelled && <p role="status" className="text-sm text-xbz-cyan">{t("cancelled")}</p>}
        <p className="text-neutral-300">{t("empty")}</p>
        <Link
          href="/boutique"
          className="rounded-xl bg-xbz-blue px-7 py-3 font-bold text-white transition hover:brightness-110"
        >
          {t("emptyCta")}
        </Link>
      </div>
    );
  }

  return (
    <div className="grid gap-8 lg:grid-cols-[1fr_22rem]">
      <div className="flex flex-col gap-4">
        {cancelled && (
          <p role="status" className="rounded-lg border border-xbz-cyan/30 bg-white/5 px-4 py-3 text-sm text-xbz-cyan">
            {t("cancelled")}
          </p>
        )}
        {elsewhere && (
          <div
            role="status"
            className="flex flex-col gap-3 rounded-lg border border-xbz-cyan/30 bg-white/5 px-4 py-3 text-sm text-xbz-cyan sm:flex-row sm:items-center sm:justify-between"
          >
            <p>{t("paymentElsewhere")}</p>
            <button
              type="button"
              onClick={() => releaseReservation(false)}
              className="shrink-0 rounded-lg bg-white/10 px-3 py-1.5 font-semibold text-white transition hover:bg-white/15 hover:cursor-pointer"
            >
              {t("paymentElsewhereCancel")}
            </button>
          </div>
        )}
        <ul className="flex flex-col gap-3">
          {rows.map((r) => {
            const name = r.product?.name ?? t("unknownItem");
            // Nom accessible des boutons : produit, taille ET texte imprimé — sans quoi deux lignes
            // de la même taille (ordinaire / personnalisée) auraient des boutons indiscernables.
            const label = [
              name,
              r.variant?.size ? t("size", { size: r.variant.size }) : "",
              r.line.print ? printText(r.line.print, t("printNumberShort")) : "",
            ]
              .filter(Boolean)
              .join(", ");
            return (
              <li key={lineKey(r.line)} className="card-xbz flex gap-4 p-4">
                <div className="relative flex h-20 w-20 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-linear-to-br from-xbz-blue/20 to-xbz-cyan/10">
                  {r.product?.image ? (
                    <Image src={r.product.image} alt="" fill sizes="80px" className="object-cover" />
                  ) : (
                    <span aria-hidden="true" className="text-3xl">
                      {r.product?.icon || "🛒"}
                    </span>
                  )}
                </div>

                <div className="flex min-w-0 flex-1 flex-col gap-2">
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <h2 className="font-display text-base text-xbz-red-light">
                      {r.product ? (
                        <Link href={`/boutique/${r.product.slug}`} className="hover:underline underline-offset-4">
                          {name}
                        </Link>
                      ) : (
                        name
                      )}
                    </h2>
                    {!r.unavailable && r.product && (
                      <span className="font-bold text-white">{formatEuros(r.unit * r.line.quantity, locale)}</span>
                    )}
                  </div>
                  <p className="text-sm text-neutral-400">
                    {r.variant?.size ? `${t("size", { size: r.variant.size })} · ` : ""}
                    {r.product ? t("unitPrice", { price: formatEuros(r.unit, locale) }) : ""}
                  </p>
                  {r.line.print && (
                    <p className="text-sm text-neutral-200">
                      <span aria-hidden="true">✏️ </span>
                      {t("printLine", { text: printText(r.line.print, t("printNumberShort")) })}
                      {r.product && r.product.personalizationPrice > 0 && (
                        <span className="text-neutral-400">
                          {" "}
                          {t("printIncluded", { price: formatEuros(r.product.personalizationPrice, locale) })}
                        </span>
                      )}
                    </p>
                  )}

                  {r.unavailable ? (
                    <p className="text-sm font-semibold text-xbz-red-light">
                      {r.printOff ? t("personalizationOff") : t("unavailable")}
                    </p>
                  ) : (
                    <div className="flex items-center gap-2">
                      <span className="sr-only">{t("quantity")}</span>
                      <button
                        type="button"
                        onClick={() => setCartQuantity(lineKey(r.line), r.line.quantity - 1)}
                        aria-label={t("decrease", { name: label })}
                        className="h-8 w-8 rounded-md border border-white/20 font-bold text-white transition hover:border-white/50 hover:cursor-pointer"
                      >
                        −
                      </button>
                      <span aria-live="polite" className="min-w-6 text-center font-bold text-white">
                        {r.line.quantity}
                      </span>
                      <button
                        type="button"
                        onClick={() => setCartQuantity(lineKey(r.line), r.line.quantity + 1)}
                        disabled={r.line.quantity >= r.max}
                        aria-label={t("increase", { name: label })}
                        className="h-8 w-8 rounded-md border border-white/20 font-bold text-white transition hover:border-white/50 hover:cursor-pointer disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        +
                      </button>
                    </div>
                  )}
                </div>

                <button
                  type="button"
                  onClick={() => removeFromCart(lineKey(r.line))}
                  aria-label={t("remove", { name: label })}
                  className="self-start rounded-md px-2 py-1 text-sm text-neutral-400 transition hover:bg-white/5 hover:text-white hover:cursor-pointer"
                >
                  ✕
                </button>
              </li>
            );
          })}
        </ul>
        <Link href="/boutique" className="self-start text-sm font-semibold text-neutral-400 transition hover:text-white">
          <span aria-hidden="true">←</span> {t("backToShop")}
        </Link>
      </div>

      <aside aria-labelledby="cart-summary" className="card-xbz flex h-fit flex-col gap-4 p-6">
        <h2 id="cart-summary" className="font-display text-lg text-white">
          {t("summary")}
        </h2>
        <dl className="flex flex-col gap-2 text-sm">
          <div className="flex justify-between text-neutral-300">
            <dt>{t("subtotal")}</dt>
            <dd>{formatEuros(subtotal, locale)}</dd>
          </div>
          <div className="flex justify-between text-neutral-300">
            <dt>{t("shipping")}</dt>
            <dd>{payable.length ? formatEuros(shippingCost, locale) : "—"}</dd>
          </div>
          <div className="flex justify-between border-t border-white/10 pt-2 text-base font-bold text-white">
            <dt>{t("total")}</dt>
            <dd>{formatEuros(total, locale)}</dd>
          </div>
        </dl>
        <p className="text-xs text-neutral-400">{t("shippingNote", { days: LEGAL.deliveryDays })}</p>
        {hasPrint && (
          <p role="note" className="rounded-lg border border-xbz-cyan/40 bg-white/5 px-3 py-2 text-sm text-white">
            {t("personalizedNotice", { count: printCount })}
          </p>
        )}

        {open ? (
          <>
            <div className="flex items-start gap-2 text-sm text-neutral-300">
              <input
                id="cart-terms"
                type="checkbox"
                checked={terms}
                onChange={(e) => {
                  setTerms(e.target.checked);
                  setError(null);
                }}
                className="mt-1 h-4 w-4 shrink-0"
              />
              <label htmlFor="cart-terms">
                {t.rich(hasPrint ? "termsPrint" : "terms", {
                  cgv: (chunks) => (
                    <Link href="/cgv" className="font-semibold text-xbz-cyan underline underline-offset-2">
                      {chunks}
                    </Link>
                  ),
                })}
              </label>
            </div>
            <button
              type="button"
              onClick={pay}
              disabled={busy || elsewhere || payable.length === 0}
              className="rounded-xl bg-xbz-blue px-6 py-3.5 text-center font-bold text-white transition hover:brightness-110 hover:cursor-pointer disabled:cursor-not-allowed disabled:opacity-60"
            >
              {busy ? t("paying") : t("pay", { amount: formatEuros(total, locale) })}
            </button>
            <p className="text-xs text-neutral-400">{t("secure")}</p>
          </>
        ) : (
          <p role="status" className="rounded-lg border border-xbz-cyan/30 bg-white/5 px-4 py-3 text-sm text-xbz-cyan">
            {t("errClosed")}
          </p>
        )}

        <p aria-live="assertive" className="text-sm font-semibold text-xbz-red-light">
          {error}
        </p>
      </aside>
    </div>
  );
}
