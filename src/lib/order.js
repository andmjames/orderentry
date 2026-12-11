// Pure, deterministic order math — no network. Kept separate so the logic is
// easy to read and adjust. The AI only identifies the customer, extracts the PO
// lines, and matches them to the catalog; all pricing/freight math lives here.

const CURRENCY_SYMBOLS = {
  USD: '$', GBP: '£', EUR: '€', CAD: 'CA$', AUD: 'A$',
  NOK: 'kr', SEK: 'kr', DKK: 'kr', JPY: '¥', CNY: '¥',
  CHF: 'CHF', MXN: 'MX$', BRL: 'R$', INR: '₹', ZAR: 'R',
};

export function currencySymbol(code = 'USD') {
  return CURRENCY_SYMBOLS[code] || (code ? code + ' ' : '$');
}

export function money(val, code = 'USD') {
  const n = parseFloat(val);
  if (isNaN(n)) return '—';
  return `${currencySymbol(code)}${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function num(val, fallback = 0) {
  if (val === null || val === undefined || val === '') return fallback;
  const n = parseFloat(String(val).replace(/[^0-9.\-]/g, ''));
  return isNaN(n) ? fallback : n;
}

// Round a money amount to whole cents. Used so the unit rate is a real
// 2-decimal price and line totals = rate × qty stay self-consistent (and match Zoho).
export function round2(v) {
  return Math.round((Number(v) || 0) * 100) / 100;
}

// Build {item_number -> {alias, tiers:[{min_cases, price}]}} from Supabase rows.
export function groupPricing(rows) {
  const map = new Map();
  for (const r of rows) {
    const key = r.item_number || r.item_id;
    if (!key) continue;
    if (!map.has(key)) map.set(key, { item_number: key, alias: r.alias || '', tiers: [] });
    map.get(key).tiers.push({ min_cases: num(r.min_cases, 1), price: num(r.price, null) });
    if (r.alias && !map.get(key).alias) map.get(key).alias = r.alias;
  }
  for (const v of map.values()) v.tiers.sort((a, b) => a.min_cases - b.min_cases);
  return map;
}

// Pick the unit price for a given case quantity (highest tier whose min_cases <= cases).
export function priceForCases(tiers, cases) {
  if (!tiers || !tiers.length) return null;
  const sorted = [...tiers].sort((a, b) => a.min_cases - b.min_cases);
  let chosen = sorted[0];
  for (const t of sorted) if (cases >= t.min_cases) chosen = t;
  return chosen;
}

// Build the full set of order lines from matched data.
// match: { item_number, ordered_quantity }  (units of the catalog item — preferred)
//   or  { item_number, ordered_cases }       (whole/partial cases — fallback)
// pricingMap: from groupPricing()
// itemDetails: [{ sku, id, name, description, unit, unitsPerCase, weightPerCase, casesPerPallet }]
export function buildOrderLines(matches, pricingMap, itemDetails) {
  const detailBySku = new Map(itemDetails.map(d => [d.sku, d]));
  const lines = [];
  for (const m of matches) {
    const priced = pricingMap.get(m.item_number);
    const detail = detailBySku.get(m.item_number) || {};
    const unitsPerCase = num(detail.unitsPerCase, 0);

    // Preserve the actual ordered quantity. Never round it up to a whole case.
    let qty, cases;
    if (m.ordered_quantity != null && m.ordered_quantity !== '') {
      qty = Math.max(0, num(m.ordered_quantity, 0));
      cases = unitsPerCase > 0 ? qty / unitsPerCase : qty;
    } else {
      cases = Math.max(0, num(m.ordered_cases, 0));
      qty = unitsPerCase > 0 ? cases * unitsPerCase : cases;
    }
    cases = Math.round(cases * 100) / 100;
    qty = Math.round(qty * 100) / 100;

    const tier = priced ? priceForCases(priced.tiers, cases) : null;
    const unitPrice = tier ? round2(tier.price) : null;
    lines.push({
      item_number:   m.item_number,
      item_id:       detail.id || null,
      alias:         priced?.alias || '',
      description:   detail.description || '',
      unit:          detail.unit || '',
      unitsPerCase,
      weightPerCase: num(detail.weightPerCase, 0),
      casesPerPallet:num(detail.casesPerPallet, 0),
      availableStock: (detail.availableStock === null || detail.availableStock === undefined) ? null : Number(detail.availableStock),
      cases,
      qty,
      unitPrice,
      total:         unitPrice != null ? round2(qty * unitPrice) : null,
      tierMinCases:  tier ? tier.min_cases : null,
      missingPrice:  unitPrice == null,
      missingUnits:  unitsPerCase <= 0,
    });
  }
  return lines;
}

export function recomputeLine(line) {
  const qty = line.unitsPerCase > 0 ? line.cases * line.unitsPerCase : line.cases;
  return { ...line, qty, total: line.unitPrice != null ? round2(qty * line.unitPrice) : null };
}

// ── Shipping address matching ────────────────────────────────────────────────

// Title-case free-text address parts (e.g. "JCAR LOGO GEAR" → "Jcar Logo Gear").
function titleCase(s) {
  return String(s || '').toLowerCase().replace(/\b([a-z])/g, (m, c) => c.toUpperCase());
}
// Keep short codes (state/country abbreviations) uppercase; title-case longer names.
function normalizeCode(s) {
  const t = String(s || '').trim();
  return t.length <= 3 ? t.toUpperCase() : titleCase(t);
}

export function normalizeCountry(c) {
  if (!c) return c;
  const k = String(c).toLowerCase().replace(/[.\s]/g, '');
  if (k === 'us' || k === 'usa' || k === 'unitedstates' || k === 'unitedstatesofamerica') return 'U.S.A';
  return c;
}

export function formatAddress(a) {
  if (!a) return '';
  const street = [a.address || a.street, a.street2].filter(Boolean).join(', ');
  const cityState = [a.city, a.state].filter(Boolean).join(', ');
  const tail = [cityState, a.zip].filter(Boolean).join(' ');
  const out = [a.attention, street, tail, normalizeCountry(a.country)].filter(Boolean).join(' · ');
  return out || a.text || '';
}

function addrTokens(a) {
  const s = [a.attention, a.address || a.street, a.street2, a.city, a.state, a.zip, a.country, a.text]
    .filter(Boolean).join(' ').toLowerCase().replace(/[^a-z0-9 ]/g, ' ');
  return new Set(s.split(/\s+/).filter(Boolean));
}

// 0..1 similarity between a PO ship-to and an existing address. The street line is
// decisive: a shared 5-digit zip is NOT enough on its own (many different businesses
// share a zip — e.g. a drop-ship destination vs. the customer's own dock), so a match
// must line up the street number and name.
export function scoreAddressMatch(po, ex) {
  const A = addrTokens(po), B = addrTokens(ex);
  if (!A.size || !B.size) return 0;
  let inter = 0; A.forEach(t => { if (B.has(t)) inter++; });
  const jacc = inter / (A.size + B.size - inter);

  const normStreet = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const sp = normStreet(po.address || po.street);
  const se = normStreet(ex.address || ex.street);
  const numP = (sp.match(/^\d+/) || [''])[0];
  const numE = (se.match(/^\d+/) || [''])[0];
  const streetToks = str => new Set(str.replace(/^\d+\s*/, '').split(' ').filter(Boolean));
  const tp = streetToks(sp), te = streetToks(se);
  let sInter = 0; tp.forEach(t => { if (te.has(t)) sInter++; });
  const streetJacc = (tp.size && te.size) ? sInter / (tp.size + te.size - sInter) : 0;
  const numMatch = numP && numE && numP === numE;

  let score;
  if (numMatch && streetJacc >= 0.34) score = 0.95;   // same house number + street name
  else if (numMatch) score = 0.6;                      // same number, differently-worded street
  else score = Math.min(jacc, 0.45);                   // no street-number match → cannot be a match

  // A matching zip nudges an already-plausible street match up, but never alone.
  const pz = String(po.zip || '').replace(/\D/g, '').slice(0, 5);
  const ez = String(ex.zip || '').replace(/\D/g, '').slice(0, 5);
  if (pz && ez && pz === ez && score >= 0.5) score = Math.min(1, score + 0.05);

  return score;
}

// Build the dropdown options and pick a selection. If no existing address is a
// close match to the PO ship-to, a new option (from the PO) is added and selected.
// PMI's own address (Packaging Materials, Inc — 525 Herriman Ct, Noblesville,
// IN 46060) often appears as the supplier / bill-to on customer POs. We never
// ship to ourselves, so it must never be used or offered as a shipping address.
export function isOwnAddress(a) {
  if (!a) return false;
  const blob = String([a.attention, a.name, a.address, a.street, a.street2, a.city, a.state, a.zip, a.text]
    .filter(Boolean).join(' ')).toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!blob) return false;
  if (blob.includes('525herriman')) return true;                       // street
  if (blob.includes('herriman') && blob.includes('46060')) return true; // street + zip
  if (blob.includes('packagingmaterials') && blob.includes('herriman')) return true; // company + street
  return false;
}

export function pickShippingAddress(poAddr, existing) {
  const list = (existing || [])
    .filter(a => !isOwnAddress(a)) // never offer our own address
    .map((a, i) => ({
    id: a.address_id || `ex-${i}`,
    label: formatAddress(a),
    addr: a,
    isNew: false,
  }));

  // Ignore a PO "ship to" that is actually our own address — we don't ship to ourselves.
  const hasPo = poAddr && !isOwnAddress(poAddr) && (poAddr.address || poAddr.street || poAddr.city || poAddr.zip || poAddr.text);
  if (!hasPo) return { options: list, selectedId: list[0]?.id || '', matchedExisting: null, score: 0 };

  let best = null, bestScore = 0;
  for (const opt of list) {
    const s = scoreAddressMatch(poAddr, opt.addr);
    if (s > bestScore) { bestScore = s; best = opt; }
  }

  const THRESHOLD = 0.5;
  if (best && bestScore >= THRESHOLD) {
    return { options: list, selectedId: best.id, matchedExisting: true, score: bestScore };
  }

  const newAddr = {
    attention: titleCase(poAddr.attention || ''),
    address:   titleCase(poAddr.address || poAddr.street || ''),
    street2:   titleCase(poAddr.street2 || ''),
    city:      titleCase(poAddr.city || ''),
    state:     normalizeCode(poAddr.state || ''),
    zip:       String(poAddr.zip || '').trim(),
    country:   normalizeCode(poAddr.country || 'USA'),
  };
  const newOpt = {
    id: 'new-from-po',
    label: formatAddress(newAddr) || titleCase(poAddr.text || '') || 'New address (from PO)',
    addr: newAddr,
    isNew: true,
  };
  return { options: [newOpt, ...list], selectedId: newOpt.id, matchedExisting: false, score: bestScore };
}

// ── Shipping method, pallets, weight, and charge ─────────────────────────────

const FREIGHT_WEIGHT_THRESHOLD = 160; // >= 160 lb (product weight) → freight, else parcel
const PALLET_WEIGHT_LB = 40;          // freight adds 40 lb per pallet

const INTL_FREIGHT_MIN_CASES = 8;

// True when the ship-to is known and is outside the US and Canada.
export function isOverseasAddress(addr) {
  if (!addr) return false;
  const k = String(addr.country_code || addr.country || '').toLowerCase().replace(/[^a-z]/g, '');
  if (!k) return false; // unknown country: treat as domestic
  const domestic = ['us', 'usa', 'unitedstates', 'unitedstatesofamerica', 'america', 'ca', 'can', 'canada'];
  return !domestic.includes(k);
}

export function computeShipping(customer, totals, methodOverride, poAccounts, palletsOverride, shipAddr) {
  const c = customer || {};
  const po = poAccounts || {};
  const parcelPerLb  = num(c.parcelPricePerLb, 0);
  const freightPerLb = num(c.freightPricePerLb, 0);
  const baseWeight = totals.baseWeight || 0;

  // Method decided by product (pre-pallet) weight; can be overridden manually.
  const weightMethod = baseWeight >= FREIGHT_WEIGHT_THRESHOLD ? 'freight' : 'parcel';

  // International FedEx rule: an order of 8+ cases going outside the US/Canada by FedEx
  // on OUR freight (no customer parcel account on file or on the PO) ships as freight on
  // a pallet, even when it is light enough for parcel. A manual method override still wins.
  const hasParcelAccount = !!String((poAccounts || {}).parcel || c.parcelAccountNumber || '').trim();
  const intlFreightRule = !methodOverride
    && weightMethod === 'parcel'
    && (totals.cases || 0) >= INTL_FREIGHT_MIN_CASES
    && isOverseasAddress(shipAddr)
    && /fed\s*ex/i.test(c.methodIfParcel || '')
    && !hasParcelAccount;

  const methodType = methodOverride || (intlFreightRule ? 'freight' : weightMethod);

  // Pallets: parcel = 0; freight = ceil( Σ cases / cases-per-pallet ).
  // A manual override (when provided) wins for freight shipments.
  let pallets = 0;
  if (methodType === 'freight') {
    pallets = totals.palletFraction > 0
      ? Math.ceil(totals.palletFraction)
      : (totals.cases > 0 ? 1 : 0);
    if (palletsOverride != null && isFinite(palletsOverride) && palletsOverride >= 0) {
      pallets = Math.floor(palletsOverride);
    }
  }
  const palletsCalculated = methodType === 'freight'
    ? (totals.palletFraction > 0 ? Math.ceil(totals.palletFraction) : (totals.cases > 0 ? 1 : 0))
    : 0;

  // Freight adds 40 lb per pallet to the shipment weight.
  const palletWeight = methodType === 'freight' ? pallets * PALLET_WEIGHT_LB : 0;
  const weight = Math.round((baseWeight + palletWeight) * 100) / 100;

  // Account number for the active method. A different account listed on the PO
  // overrides the one on file (for this order).
  const onFileAccount = methodType === 'freight'
    ? (c.freightAccountNumber || '')
    : (c.parcelAccountNumber || '');
  const poAccount = String((methodType === 'freight' ? po.freight : po.parcel) || '').trim();
  const norm = s => String(s || '').toLowerCase().replace(/\s/g, '');

  // Free-freight threshold: if the order's case count meets/exceeds the customer's
  // "Free Freight (Cases)" value, PMI prepays freight — charge $0 and use NO account.
  const freeFreightCases = num(c.casesForFreeFreight, 0);
  const qualifiesFreeFreight = freeFreightCases > 0 && (totals.cases || 0) >= freeFreightCases;

  let account, hasAccount, accountFromPo, freightCharge, chargeBasis;

  // Customer-specific flat shipping rates — these override account, free-freight, and per-lb pricing.
  const nameKey = String(c.name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const isRjHanlon = nameKey.includes('rjhanlon');
  const isImageTechFlat = nameKey.includes('imagetech');
  const flatRate = isRjHanlon || isImageTechFlat;

  if (isRjHanlon) {
    // Always $94, no matter the method, weight, account, or case count.
    account = '';
    hasAccount = false;
    accountFromPo = false;
    freightCharge = 94;
    chargeBasis = 'Flat rate — RJ Hanlon ($94)';
  } else if (isImageTechFlat) {
    // $120 per pallet, no matter what.
    account = '';
    hasAccount = false;
    accountFromPo = false;
    freightCharge = 120 * pallets;
    chargeBasis = `Image Technology rate — $120 × ${pallets} pallet${pallets === 1 ? '' : 's'}`;
  } else if (qualifiesFreeFreight) {
    account = '';
    hasAccount = false;
    accountFromPo = false;
    freightCharge = 0;
    chargeBasis = `Free freight — order is ${totals.cases} cases (≥ ${freeFreightCases})`;
  } else {
    accountFromPo = !!poAccount && norm(poAccount) !== norm(onFileAccount);
    account = poAccount || onFileAccount;
    hasAccount = !!String(account).trim();

    // Charge rules:
    //  - account on file (for the chosen method) → 0.00
    //  - freight, no freight account → weight × Freight $/LB
    //  - parcel,  no parcel account  → weight × Parcel $/LB
    if (hasAccount) {
      freightCharge = 0;
      chargeBasis = `Billed to ${methodType} account ${accountFromPo ? 'from PO' : 'on file'}`;
    } else {
      const perLb = methodType === 'freight' ? freightPerLb : parcelPerLb;
      const label = methodType === 'freight' ? 'Freight $/LB' : 'Parcel $/LB';
      freightCharge = weight * perLb;
      chargeBasis = `${weight} lb × ${currencySymbol(c.currencyCode || 'USD')}${perLb}/lb (${label})`;
    }
  }
  freightCharge = Math.round(freightCharge * 100) / 100;

  const shippingMethod = methodType === 'freight'
    ? (c.methodIfFreight || 'LTL')
    : (c.methodIfParcel || 'Parcel');
  if (intlFreightRule) chargeBasis = `International FedEx order of ${totals.cases} cases: freight on a pallet · ${chargeBasis}`;

  // Pallet dimensions (freight only): always 40"x48"xY". The product is spread evenly
  // across the (rounded-up) pallet count, so each pallet's height reflects its share:
  //   Y = (palletFraction / pallets) × 60, clamped to 19"–60", rounded to whole inches.
  // e.g. 1.7 pallets of product over 2 pallets → (1.7 / 2) × 60 = 51".
  let palletHeight = null;
  let palletDimensions = '';
  if (methodType === 'freight' && pallets > 0) {
    const perPallet = totals.palletFraction > 0 ? (totals.palletFraction / pallets) : 1;
    palletHeight = Math.min(60, Math.max(19, Math.round(perPallet * 60)));
    palletDimensions = `40"x48"x${palletHeight}"`;
  }

  return {
    methodType, shippingMethod, intlFreightRule, shippingAccount: account, hasAccount, accountFromPo,
    freeFreight: flatRate ? false : qualifiesFreeFreight, freeFreightThreshold: freeFreightCases,
    pallets, palletsCalculated, baseWeight: Math.round(baseWeight * 100) / 100, palletWeight,
    weight, freightCharge, chargeBasis, palletHeight, palletDimensions,
  };
}

// Roll up line-level numbers. Weight here is the product (pre-pallet) weight;
// pallet weight is added later in computeShipping for freight only.
export function computeTotals(lines) {
  let cases = 0, units = 0, baseWeight = 0, palletFraction = 0, subtotal = 0;
  for (const l of lines) {
    cases  += l.cases;
    units  += l.qty;
    baseWeight += l.cases * l.weightPerCase;
    if (l.casesPerPallet > 0) palletFraction += l.cases / l.casesPerPallet;
    if (l.total != null) subtotal += l.total;
  }
  return {
    cases,
    units,
    baseWeight: Math.round(baseWeight * 100) / 100,
    palletFraction,
    subtotal: Math.round(subtotal * 100) / 100,
  };
}
