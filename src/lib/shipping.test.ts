// @vitest-environment node
import { describe, it, expect } from "vitest";

import { PACKAGING_G, WEIGHT_BRACKETS_G, parcelGrams, shippingFor } from "@/lib/shipping";

const rates = { brackets: WEIGHT_BRACKETS_G.map((_, i) => 5 + i), fallback: 9.9 };

describe("port au poids", () => {
  it("poids du colis : articles × quantités + emballage ; inconnu si un poids manque", () => {
    expect(parcelGrams([{ weightG: 200, quantity: 2 }, { weightG: 50, quantity: 1 }])).toBe(450 + PACKAGING_G);
    expect(parcelGrams([{ weightG: 200, quantity: 1 }, { weightG: null, quantity: 1 }])).toBeNull();
    expect(parcelGrams([{ quantity: 1 }])).toBeNull();
  });

  it("tranche : borne haute incluse, secours au-delà de 30 kg ou poids inconnu", () => {
    expect(shippingFor(250, rates)).toBe(5);
    expect(shippingFor(251, rates)).toBe(6);
    expect(shippingFor(1000, rates)).toBe(8);
    expect(shippingFor(30000, rates)).toBe(13);
    expect(shippingFor(30001, rates)).toBe(9.9);
    expect(shippingFor(null, rates)).toBe(9.9);
  });
});
