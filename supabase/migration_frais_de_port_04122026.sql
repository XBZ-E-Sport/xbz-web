-- ============================================================
--  XBZ Esport — Frais de port au poids (Colissimo domicile via Boxtal)
--  À exécuter dans Supabase → SQL Editor, AVANT de déployer le code qui
--  l'utilise. Rejouable sans risque.
--
--  Poids d'UN article, en grammes, saisi dans Back-office → Boutique.
--  Vide : poids inconnu, la commande paie le prix de secours (SHIPPING_FLAT_EUR).
-- ============================================================

alter table public.products
  add column if not exists weight_g integer
  check (weight_g is null or (weight_g > 0 and weight_g <= 30000));
