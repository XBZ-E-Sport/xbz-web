import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { screen, fireEvent, cleanup, act, waitFor } from "@testing-library/react";

const refresh = vi.fn();
const replace = vi.fn();
const router = { refresh, replace };
vi.mock("next/navigation", async (orig) => ({ ...(await orig<typeof import("next/navigation")>()), useRouter: () => router }));

import CartView, { type CartProduct } from "@/components/CartView";
import type { CartLine } from "@/lib/cart";
import { CART_STORAGE_KEY, clearCart } from "@/lib/cart-store";
import { renderIntl, messages } from "../../test/intl";

const fr = messages("fr");
const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const products: CartProduct[] = [
  { slug: "maillot", name: "Maillot officiel XBZ", price: 49.99, image: null, icon: "👕", available: true, personalizable: true, personalizationPrice: 5, variants: [{ id: id(1), size: "M", stock: 2 }, { id: id(2), size: "L", stock: 0 }] },
  { slug: "mug", name: "Mug XBZ", price: 14.99, image: null, icon: "☕", available: true, personalizable: false, personalizationPrice: 0, variants: [{ id: id(3), size: "", stock: 5 }] },
];
const setCart = (lines: CartLine[]) => localStorage.setItem(CART_STORAGE_KEY, JSON.stringify(lines));
// Produits sans poids : port au prix de secours, 4,90 €.
const RATES = { brackets: [], fallback: 4.9 };
const render = (open = true) => renderIntl(<CartView products={products} shipping={RATES} open={open} />);
const fetchMock = vi.fn();

beforeEach(() => {
  clearCart();
  localStorage.clear();
  fetchMock.mockReset();
  refresh.mockReset();
  replace.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  window.history.replaceState(null, "", "/fr/boutique/panier");
  document.cookie = "xbz_checkout_open=; max-age=0; path=/";
  sessionStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("CartView", () => {
  it("panier vide : invitation à visiter la boutique", () => {
    render();
    expect(screen.getByText(fr.cart.empty)).toBeTruthy();
  });

  it("affiche les lignes, le port et le total TTC", () => {
    setCart([{ variantId: id(1), quantity: 2 }, { variantId: id(3), quantity: 1 }]);
    render();
    expect(screen.getByText("Maillot officiel XBZ")).toBeTruthy();
    expect(screen.getByText(/Taille M/)).toBeTruthy();
    // 2 × 49,99 + 14,99 = 114,97 ; + 4,90 de port = 119,87
    expect(screen.getByText("114,97 €")).toBeTruthy();
    expect(screen.getByRole("button", { name: /obligation de paiement · 119,87/ })).toBeTruthy();
  });

  it("taille épuisée ou supprimée : signalée, exclue du total et du paiement", () => {
    setCart([{ variantId: id(2), quantity: 1 }, { variantId: id(9), quantity: 1 }, { variantId: id(3), quantity: 1 }]);
    render();
    expect(screen.getAllByText(fr.cart.unavailable)).toHaveLength(2);
    expect(screen.getByRole("button", { name: /obligation de paiement · 19,89/ })).toBeTruthy();
  });

  it("quantité au-delà du stock : ramenée au disponible", async () => {
    setCart([{ variantId: id(1), quantity: 5 }]);
    render();
    await waitFor(() => expect(JSON.parse(localStorage.getItem(CART_STORAGE_KEY)!)).toEqual([{ variantId: id(1), quantity: 2 }]));
  });

  it("CGV obligatoires avant de payer", async () => {
    setCart([{ variantId: id(3), quantity: 1 }]);
    render();
    fireEvent.click(screen.getByRole("button", { name: /obligation de paiement/ }));
    expect(await screen.findByText(fr.cart.errTerms)).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("paiement : envoie tailles et quantités (jamais de prix ; le port affiché, pour contrôle) puis part chez Stripe", async () => {
    setCart([{ variantId: id(3), quantity: 2 }]);
    const assign = vi.fn();
    vi.stubGlobal("location", { ...window.location, assign, search: "", pathname: "/fr/boutique/panier" });
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ ok: true, url: "https://checkout.stripe.com/c/pay/cs_1" }) });
    render();
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: /obligation de paiement/ }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith("https://checkout.stripe.com/c/pay/cs_1"));
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("/api/boutique/checkout");
    expect(JSON.parse(init.body)).toEqual({ lines: [{ variantId: id(3), quantity: 2 }], locale: "fr", terms: true, shipping: 4.9 });
  });

  it("port au poids : tranche du colis (articles + emballage), recalculé quand le panier change", () => {
    const weighted = products.map((p) => ({ ...p, weightG: p.slug === "mug" ? 400 : 300 }));
    const rates = { brackets: [5, 6, 7, 8, 9, 10, 11, 12, 13], fallback: 9.9 };
    // Mug 400 g + emballage 150 g = 550 g → tranche 750 g.
    setCart([{ variantId: id(3), quantity: 1 }]);
    renderIntl(<CartView products={weighted} shipping={rates} open />);
    expect(screen.getByRole("button", { name: /obligation de paiement · 21,99/ })).toBeTruthy();
    // 2 mugs : 950 g → tranche 1 kg.
    fireEvent.click(screen.getByRole("button", { name: /Ajouter une pièce/ }));
    expect(screen.getByRole("button", { name: /obligation de paiement · 37,98/ })).toBeTruthy();
  });

  it("port recalculé au paiement : le nouveau montant s'affiche, le second clic l'envoie", async () => {
    setCart([{ variantId: id(3), quantity: 1 }]);
    fetchMock.mockResolvedValue({ ok: false, json: async () => ({ ok: false, code: "shipping", shipping: 7.3 }) });
    render();
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: /obligation de paiement · 19,89/ }));
    expect(await screen.findByText(fr.cart.errShipping)).toBeTruthy();
    expect(refresh).toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /obligation de paiement · 22,29/ }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).shipping).toBe(7.3);
  });

  it("stock épuisé au moment de payer : la ligne est signalée, le catalogue relu", async () => {
    setCart([{ variantId: id(1), quantity: 1 }, { variantId: id(3), quantity: 1 }]);
    fetchMock.mockResolvedValue({ ok: false, json: async () => ({ ok: false, code: "stock", unavailable: [id(1)] }) });
    render();
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: /obligation de paiement/ }));
    expect(await screen.findByText(fr.cart.errStock)).toBeTruthy();
    expect(screen.getAllByText(fr.cart.unavailable)).toHaveLength(1);
    expect(refresh).toHaveBeenCalled();
  });

  it("boutique fermée : pas de bouton de paiement", () => {
    setCart([{ variantId: id(3), quantity: 1 }]);
    render(false);
    expect(screen.queryByRole("button", { name: /obligation de paiement/ })).toBeNull();
    expect(screen.getByText(fr.cart.errClosed)).toBeTruthy();
  });

  it("retour « Annuler » de Stripe : stock rendu PUIS catalogue relu, message, adresse nettoyée par le routeur", async () => {
    setCart([{ variantId: id(3), quantity: 1 }]);
    let release!: (v: unknown) => void;
    fetchMock.mockReturnValue(new Promise((r) => (release = r)));
    window.history.replaceState(null, "", "/fr/boutique/panier?annule=1");
    await act(async () => {
      render();
    });
    // Tant que la réservation n'est pas rendue, le panier attend (pas de « plus disponible » fantôme).
    expect(screen.getByText(fr.cart.loading)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /obligation de paiement/ })).toBeNull();
    expect(fetchMock).toHaveBeenCalledWith("/api/boutique/cancel", { method: "POST" });
    await act(async () => release({ ok: true, json: async () => ({ ok: true, released: true }) }));
    expect(screen.getByText(fr.cart.cancelled)).toBeTruthy();
    expect(replace).toHaveBeenCalledWith("/fr/boutique/panier", { scroll: false });
    expect(refresh).toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /obligation de paiement/ })).toBeTruthy();
  });

  it("retour arrière depuis Stripe (cookie) : réservation rendue sans bandeau, quantités jamais rognées entre-temps", async () => {
    // Stock affiché = 1 car 2 pièces sont réservées par CE navigateur.
    const reserved: CartProduct[] = [{ ...products[0], variants: [{ id: id(1), size: "M", stock: 1 }] }];
    setCart([{ variantId: id(1), quantity: 2 }]);
    document.cookie = "xbz_checkout_open=1; path=/";
    sessionStorage.setItem("xbz-checkout-tab", "1"); // c'est CET onglet qui est parti payer
    let release!: (v: unknown) => void;
    fetchMock.mockReturnValue(new Promise((r) => (release = r)));
    let view!: ReturnType<typeof renderIntl>;
    await act(async () => {
      view = renderIntl(<CartView products={reserved} shipping={RATES} open />);
    });
    expect(fetchMock).toHaveBeenCalledWith("/api/boutique/cancel", { method: "POST" });
    expect(JSON.parse(localStorage.getItem(CART_STORAGE_KEY)!)).toEqual([{ variantId: id(1), quantity: 2 }]);
    // Catalogue relu (stock rendu : 2 pièces) avant la fin de l'attente.
    view.rerender(<CartView products={products} shipping={RATES} open />);
    await act(async () => release({ ok: true, json: async () => ({ ok: true, released: true }) }));
    expect(refresh).toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
    expect(JSON.parse(localStorage.getItem(CART_STORAGE_KEY)!)).toEqual([{ variantId: id(1), quantity: 2 }]);
    expect(screen.queryByText(fr.cart.cancelled)).toBeNull();
    expect(screen.getByRole("button", { name: /obligation de paiement · 104,88/ })).toBeTruthy();
  });

  it("route d'annulation injoignable : le panier s'affiche, mais ni rogné ni payable, et l'erreur est dite", async () => {
    // Stock affiché 1 : il décompte encore les 2 pièces réservées par ce navigateur.
    const reserved: CartProduct[] = [{ ...products[0], variants: [{ id: id(1), size: "M", stock: 1 }] }];
    setCart([{ variantId: id(1), quantity: 2 }]);
    document.cookie = "xbz_checkout_open=1; path=/";
    sessionStorage.setItem("xbz-checkout-tab", "1");
    fetchMock.mockRejectedValue(new Error("hors ligne"));
    await act(async () => {
      renderIntl(<CartView products={reserved} shipping={RATES} open />);
    });
    await waitFor(() => expect(screen.getByText(fr.cart.errNetwork)).toBeTruthy());
    expect(screen.getByText(fr.cart.paymentElsewhere)).toBeTruthy();
    expect((screen.getByRole("button", { name: /obligation de paiement/ }) as HTMLButtonElement).disabled).toBe(true);
    expect(JSON.parse(localStorage.getItem(CART_STORAGE_KEY)!)).toEqual([{ variantId: id(1), quantity: 2 }]);
    expect(refresh).not.toHaveBeenCalled();
  });

  it("retour « Annuler » de Stripe dont l'annulation échoue : pas de « Paiement annulé », l'erreur est dite, l'adresse est nettoyée", async () => {
    setCart([{ variantId: id(3), quantity: 1 }]);
    window.history.replaceState(null, "", "/fr/boutique/panier?annule=1");
    fetchMock.mockResolvedValue({ ok: false, status: 503, json: async () => ({ ok: false }) });
    await act(async () => {
      render();
    });
    // Le service de paiement ne répond pas : message dédié (pas « vérifie ton réseau »).
    await waitFor(() => expect(screen.getByText(fr.cart.errCancelService)).toBeTruthy());
    expect(screen.queryByText(fr.cart.cancelled)).toBeNull();
    expect(replace).toHaveBeenCalledWith("/fr/boutique/panier", { scroll: false });
  });
});

describe("CartView : paiement ouvert dans un AUTRE onglet", () => {
  it("n'annule PAS d'office le paiement de l'autre onglet : il le signale et propose de l'annuler", async () => {
    setCart([{ variantId: id(3), quantity: 1 }]);
    document.cookie = "xbz_checkout_open=1; path=/"; // cookie commun aux onglets, sans marque dans celui-ci
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ ok: true, released: true }) });
    await act(async () => {
      render();
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByText(fr.cart.paymentElsewhere)).toBeTruthy();
    // Le client choisit d'annuler : stock rendu, catalogue relu, bandeau retiré.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: fr.cart.paymentElsewhereCancel }));
    });
    expect(fetchMock).toHaveBeenCalledWith("/api/boutique/cancel", { method: "POST" });
    await waitFor(() => expect(screen.queryByText(fr.cart.paymentElsewhere)).toBeNull());
    expect(refresh).toHaveBeenCalled();
  });

  it("l'onglet qui part payer le retient (pour lui seul) ; au retour depuis le cache du navigateur, il rend la réservation", async () => {
    setCart([{ variantId: id(3), quantity: 1 }]);
    fetchMock.mockImplementation(async (url: string) =>
      url === "/api/boutique/checkout"
        ? { ok: true, json: async () => ({ ok: true, url: "https://checkout.stripe.com/c/pay/cs_test_x", tab: "tok-1" }) }
        : { ok: true, json: async () => ({ ok: true, released: true }) },
    );
    const assign = vi.fn();
    vi.stubGlobal("location", { ...window.location, assign, search: "", pathname: "/fr/boutique/panier" });
    await act(async () => {
      render();
    });
    fireEvent.click(screen.getByRole("checkbox"));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /obligation de paiement/ }));
    });
    expect(assign).toHaveBeenCalledWith("https://checkout.stripe.com/c/pay/cs_test_x");
    expect(sessionStorage.getItem("xbz-checkout-tab")).toBe("tok-1");
    // Retour arrière servi depuis le bfcache : pas de remontage, seulement `pageshow` (persisted).
    document.cookie = "xbz_checkout_open=tok-1; path=/";
    const ev = new Event("pageshow") as PageTransitionEvent;
    Object.defineProperty(ev, "persisted", { value: true });
    await act(async () => {
      window.dispatchEvent(ev);
    });
    expect(fetchMock).toHaveBeenCalledWith("/api/boutique/cancel", { method: "POST" });
    // Le bouton n'est plus figé sur « Ouverture du paiement sécurisé… ».
    await waitFor(() => expect(screen.getByRole("button", { name: /obligation de paiement/ })).toBeTruthy());
    expect(sessionStorage.getItem("xbz-checkout-tab")).toBeNull();
  });
});

describe("CartView : paiement ouvert ailleurs — garde-fous", () => {
  it("jeton d'un AUTRE paiement (onglet resté sur une ancienne page) : pas d'annulation d'office", async () => {
    setCart([{ variantId: id(3), quantity: 1 }]);
    document.cookie = "xbz_checkout_open=tok-new; path=/";
    sessionStorage.setItem("xbz-checkout-tab", "tok-old");
    await act(async () => {
      render();
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByText(fr.cart.paymentElsewhere)).toBeTruthy();
  });

  it("tant que le paiement est ouvert ailleurs : panier ni rogné ni payable (le stock affiché compte encore la réservation)", async () => {
    // Stock affiché 1 (l'autre onglet a réservé 1 pièce) ; le panier en contient 2.
    const reserved: CartProduct[] = [{ ...products[0], variants: [{ id: id(1), size: "M", stock: 1 }] }];
    setCart([{ variantId: id(1), quantity: 2 }]);
    document.cookie = "xbz_checkout_open=tok-a; path=/";
    await act(async () => {
      renderIntl(<CartView products={reserved} shipping={RATES} open />);
    });
    expect(JSON.parse(localStorage.getItem(CART_STORAGE_KEY)!)).toEqual([{ variantId: id(1), quantity: 2 }]);
    expect((screen.getByRole("button", { name: /obligation de paiement/ }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("« Annuler ce paiement » qui échoue (hors ligne) : le bandeau RESTE et l'erreur est dite", async () => {
    setCart([{ variantId: id(3), quantity: 1 }]);
    document.cookie = "xbz_checkout_open=tok-a; path=/";
    fetchMock.mockRejectedValue(new Error("hors ligne"));
    await act(async () => {
      render();
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: fr.cart.paymentElsewhereCancel }));
    });
    await waitFor(() => expect(screen.getByText(fr.cart.errNetwork)).toBeTruthy());
    expect(screen.getByText(fr.cart.paymentElsewhere)).toBeTruthy();
  });
});

describe("CartView : articles personnalisés", () => {
  const martin = { name: "MARTIN", number: "10" };
  // Maillot M : stock 2, supplément 5 €.

  it("affiche le texte imprimé, le prix unitaire AVEC supplément et l'avertissement de rétractation", () => {
    setCart([{ variantId: id(1), quantity: 1, print: martin }]);
    render();
    expect(screen.getByText(/MARTIN · n° 10/)).toBeTruthy();
    // 49,99 + 5 = 54,99 ; + 4,90 de port = 59,89
    expect(screen.getAllByText("54,99 €").length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: /obligation de paiement · 59,89/ })).toBeTruthy();
    expect(screen.getByText(/Ton panier contient un article personnalisé : il n’ouvre pas droit à la rétractation/)).toBeTruthy();
    expect(screen.getByText(/Tes autres articles gardent leur droit de rétractation de 14 jours/)).toBeTruthy();
    // La case des CGV ne promet plus la rétractation « sans réserve » : elle dit « sauf articles personnalisés ».
    expect(screen.getByText(/sauf pour les articles personnalisés/)).toBeTruthy();
  });

  it("deux pièces personnalisées : l'avertissement passe au pluriel", () => {
    setCart([{ variantId: id(1), quantity: 2, print: martin }]);
    render();
    expect(screen.getByText(/Ton panier contient 2 articles personnalisés : ils n’ouvrent pas droit/)).toBeTruthy();
  });

  it("deux lignes de la même taille : des boutons au nom accessible distinct (taille et texte imprimé)", () => {
    setCart([{ variantId: id(1), quantity: 1 }, { variantId: id(1), quantity: 1, print: martin }]);
    render();
    const names = screen.getAllByRole("button", { name: /du panier/ }).map((b) => b.getAttribute("aria-label"));
    expect(new Set(names).size).toBe(2);
    expect(names.some((n) => n?.includes("MARTIN · n° 10"))).toBe(true);
    expect(names.every((n) => n?.includes("Taille M"))).toBe(true);
  });

  it("sans article personnalisé : pas d'avertissement : pas d'avertissement", () => {
    setCart([{ variantId: id(1), quantity: 1 }]);
    render();
    expect(screen.queryByText(fr.cart.personalizedNotice)).toBeNull();
  });

  it("même taille, texte différent : deux lignes distinctes, chacune avec son prix", () => {
    setCart([{ variantId: id(1), quantity: 1 }, { variantId: id(1), quantity: 1, print: martin }]);
    render();
    expect(screen.getAllByRole("listitem").filter((li) => li.textContent?.includes("Maillot officiel XBZ"))).toHaveLength(2);
    // 49,99 + 54,99 = 104,98 ; + 4,90 de port = 109,88
    expect(screen.getByRole("button", { name: /obligation de paiement · 109,88/ })).toBeTruthy();
  });

  it("le stock de la taille est PARTAGÉ entre les lignes : « + » bloqué quand la taille est au maximum", () => {
    setCart([{ variantId: id(1), quantity: 1 }, { variantId: id(1), quantity: 1, print: martin }]);
    render();
    for (const plus of screen.getAllByRole("button", { name: /Ajouter une pièce/ })) {
      expect((plus as HTMLButtonElement).disabled).toBe(true);
    }
  });

  it("stock réduit depuis l'ajout : les DERNIÈRES lignes de la taille sont ramenées au disponible", async () => {
    setCart([{ variantId: id(1), quantity: 2 }, { variantId: id(1), quantity: 2, print: martin }]);
    render();
    await waitFor(() => expect(JSON.parse(localStorage.getItem(CART_STORAGE_KEY)!)).toEqual([{ variantId: id(1), quantity: 2 }]));
  });

  it("modifier une ligne personnalisée ne touche pas la ligne ordinaire de la même taille", () => {
    setCart([{ variantId: id(3), quantity: 1 }, { variantId: id(1), quantity: 1, print: martin }]);
    render();
    // Deux lignes : le mug, puis le maillot personnalisé. On retire le maillot.
    const [, retirerMaillot] = screen.getAllByRole("button", { name: /du panier/ });
    fireEvent.click(retirerMaillot);
    expect(JSON.parse(localStorage.getItem(CART_STORAGE_KEY)!)).toEqual([{ variantId: id(3), quantity: 1 }]);
  });

  it("le paiement envoie le texte à imprimer, jamais un prix d'article ni un supplément", async () => {
    setCart([{ variantId: id(1), quantity: 1, print: martin }]);
    const assign = vi.fn();
    vi.stubGlobal("location", { ...window.location, assign, search: "", pathname: "/fr/boutique/panier" });
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ ok: true, url: "https://checkout.stripe.com/c/pay/cs_1" }) });
    render();
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: /obligation de paiement/ }));
    await waitFor(() => expect(assign).toHaveBeenCalled());
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      lines: [{ variantId: id(1), quantity: 1, print: martin }],
      locale: "fr",
      terms: true,
      shipping: 4.9,
    });
  });

  it("personnalisation retirée de la boutique depuis l'ajout : ligne signalée, exclue du total et du paiement", () => {
    const off = products.map((p) => (p.slug === "maillot" ? { ...p, personalizable: false } : p));
    setCart([{ variantId: id(1), quantity: 1, print: martin }, { variantId: id(3), quantity: 1 }]);
    renderIntl(<CartView products={off} shipping={RATES} open />);
    expect(screen.getByText(fr.cart.personalizationOff)).toBeTruthy();
    expect(screen.getByRole("button", { name: /obligation de paiement · 19,89/ })).toBeTruthy();
    expect(screen.queryByText(/Ton panier contient/)).toBeNull();
  });

  it("refus de la base (personnalisation) : message dédié", async () => {
    setCart([{ variantId: id(1), quantity: 1, print: martin }]);
    fetchMock.mockResolvedValue({ ok: false, json: async () => ({ ok: false, code: "personalization" }) });
    render();
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: /obligation de paiement/ }));
    expect(await screen.findByText(fr.cart.errPersonalization)).toBeTruthy();
    // Le catalogue est relu : une ligne dont la personnalisation n'est plus proposée sera alors signalée.
    expect(refresh).toHaveBeenCalled();
  });

  it("les lignes dont la personnalisation est retirée ne bloquent pas le stock des autres lignes de la taille", () => {
    const off = products.map((p) => (p.slug === "maillot" ? { ...p, personalizable: false } : p));
    setCart([{ variantId: id(1), quantity: 1, print: martin }, { variantId: id(1), quantity: 1 }]);
    renderIntl(<CartView products={off} shipping={RATES} open />);
    const plus = screen.getByRole("button", { name: /Ajouter une pièce/ }) as HTMLButtonElement;
    // Stock 2, une pièce ordinaire au panier : la ligne « retirée » ne compte pas, on peut en ajouter une.
    expect(plus.disabled).toBe(false);
  });
});

