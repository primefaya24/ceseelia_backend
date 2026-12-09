import { describe, it, expect } from "vitest";

import { priceLines, PricingStore } from "../layers/core/pricing";
import {
  initStoreCategory,
  initStoreSettings,
  isStoreItemValid,
  isStoreParamDefValid,
  isStoreParameterValid,
  isStoreSettingsValid,
  StoreInventoryData,
  StoreItem,
  StoreParamDef,
  StoreParameter,
} from "../layers/core/interfaces/store";
import {
  addBusinessDays,
  applyMadeToOrder,
  cleanText,
  isMadeToOrderSettings,
  itemMakingDays,
  madeToOrderSettings,
  orderMakingDays,
  pickText,
  quoteShipEstimate,
  shipEstimate,
  storeTimeZone,
  textProblem,
} from "../layers/core/made-to-order";
import { cleanParamDef, itemParamFromDef } from "../layers/core/store-params";
import { isVariantParam } from "../layers/core/variants";
import { toPublicInventory } from "../layers/aws/dynamodb/dynamo-entities/store";

const ALL_ON = { personalisation: true, optionPrices: true, makingTime: true, makingDaysMin: 5, makingDaysMax: 7 };

const nameField: StoreParameter = {
  storeParamLabel: "Name",
  storeParamType: "TEXT",
  storeParamIsMandatory: false,
  storeParamOptions: [],
  storeParamMaxLength: 12,
  storeParamPlaceholder: "e.g. Amelia",
  storeParamPrice: { USD: 800 },
};
const extras: StoreParameter = {
  storeParamLabel: "Extras",
  storeParamType: "MULTI_SELECT",
  storeParamIsMandatory: false,
  storeParamOptions: ["Gift wrap", "Metallic thread", "Card"],
  storeParamOptionPrices: [{ USD: 500 }, { USD: 400 }, {}],
};

function item(id: string, patch: Partial<StoreItem> = {}): StoreItem {
  return {
    storeItemId: id,
    storeItemCategoryId: "CAT",
    storeItemImageUris: [],
    storeItemDescription: "",
    storeItemHashtagIds: [],
    storeItemName: id,
    storeItemIsActive: true,
    storeItemStock: -1,
    storeItemPrices: { USD: 2500 },
    storeItemDiscountPercent: 0,
    storeItemCustomParams: [nameField, extras],
    ...patch,
  } as StoreItem;
}

function store(items: StoreItem[], general: object = {}): PricingStore {
  return {
    settings: {
      currencies: [{ currencyCode: "USD", currencySign: "$", currencyIsDefault: true }] as never,
      general: { ...initStoreSettings().general, ...general },
    },
    categories: [{ ...initStoreCategory("CAT", "Hoops"), storeCategoryIsActive: true }],
    items,
  };
}

describe("settings (AA.1a)", () => {
  it("missing = all off, default making time", () => {
    expect(madeToOrderSettings(undefined)).toEqual({ personalisation: false, optionPrices: false, makingTime: false, makingDaysMin: 5, makingDaysMax: 7 });
  });
  it("validates", () => {
    expect(isMadeToOrderSettings(ALL_ON)).toBe(true);
    expect(isMadeToOrderSettings({ ...ALL_ON, makingDaysMin: 8 })).toBe(false); // min > max
    expect(isMadeToOrderSettings({ ...ALL_ON, makingDaysMax: 91 })).toBe(false);
    expect(isMadeToOrderSettings({ ...ALL_ON, makingDaysMin: 1.5 })).toBe(false);
    expect(isMadeToOrderSettings({ ...ALL_ON, personalisation: "yes" })).toBe(false);
  });
  it("is checked on settings save", () => {
    const s = initStoreSettings();
    const id = "01HZZZZZZZZZZZZZZZZZZZZZZZ";
    expect(isStoreSettingsValid({ ...s, general: { ...s.general, madeToOrder: ALL_ON } }, id)).toBe(true);
    expect(isStoreSettingsValid({ ...s, general: { ...s.general, madeToOrder: { ...ALL_ON, makingDaysMin: 9 } } }, id)).toBe(false);
  });
});

describe("text parameters (AA.1b)", () => {
  const def: StoreParamDef = {
    storeParamId: "01HZZZZZZZZZZZZZZZZZZZZZZZ",
    storeParamName: " Name ",
    storeParamTag: "",
    storeParamType: "TEXT",
    storeParamIsMandatory: true,
    storeParamOptions: [],
    storeParamHasVariants: false,
    storeParamMaxLength: 12,
    storeParamPlaceholder: " e.g. Amelia ",
    storeParamPrice: { USD: 800 },
  };
  it("store parameter: valid, no options, no variants, max length in range", () => {
    expect(isStoreParamDefValid(cleanParamDef(def))).toBe(true);
    expect(isStoreParamDefValid({ ...cleanParamDef(def), storeParamOptions: ["A"] })).toBe(false);
    expect(isStoreParamDefValid({ ...cleanParamDef(def), storeParamMaxLength: 101 })).toBe(false);
    expect(isStoreParamDefValid({ ...cleanParamDef(def), storeParamMaxLength: 0 })).toBe(false);
    expect(isStoreParamDefValid({ ...cleanParamDef(def), storeParamHasVariants: true })).toBe(false);
  });
  it("cleaning drops options and defaults the max length; a {} price is left out", () => {
    const c = cleanParamDef({ ...def, storeParamOptions: ["x"], storeParamMaxLength: undefined, storeParamPrice: {} });
    expect(c.storeParamOptions).toEqual([]);
    expect(c.storeParamMaxLength).toBe(20);
    expect(c.storeParamPlaceholder).toBe("e.g. Amelia");
    expect(c).not.toHaveProperty("storeParamPrice");
  });
  it("the item copy keeps the text fields and is never a variant param", () => {
    const copy = itemParamFromDef(cleanParamDef(def));
    expect(copy).toMatchObject({ storeParamLabel: "Name", storeParamType: "TEXT", storeParamMaxLength: 12, storeParamPrice: { USD: 800 } });
    expect(isStoreParameterValid(copy)).toBe(true);
    expect(isVariantParam(copy)).toBe(false);
  });
  it("text fields are refused on choice parameters", () => {
    expect(isStoreParameterValid({ ...extras, storeParamMaxLength: 10 })).toBe(false);
  });
});

describe("option prices (AA.1b)", () => {
  const def: StoreParamDef = {
    storeParamId: "01HZZZZZZZZZZZZZZZZZZZZZZZ",
    storeParamName: "Extras",
    storeParamTag: "",
    storeParamType: "MULTI_SELECT",
    storeParamIsMandatory: false,
    storeParamOptions: ["Gift wrap", " ", "Card"],
    storeParamHasVariants: false,
    storeParamOptionPrices: [{ USD: 500 }, { USD: 999 }, {}],
  };
  it("stay lined up with the options when blanks are dropped", () => {
    const c = cleanParamDef(def);
    expect(c.storeParamOptions).toEqual(["Gift wrap", "Card"]);
    expect(c.storeParamOptionPrices).toEqual([{ USD: 500 }, {}]);
    expect(isStoreParamDefValid(c)).toBe(true);
  });
  it("all free = no field", () => {
    expect(cleanParamDef({ ...def, storeParamOptionPrices: [{}, {}, {}] })).not.toHaveProperty("storeParamOptionPrices");
  });
  it("are dropped on variant params, allowed on single choice without variants", () => {
    const single = { ...def, storeParamType: "SINGLE_SELECT" as const };
    expect(cleanParamDef({ ...single, storeParamHasVariants: true })).not.toHaveProperty("storeParamOptionPrices");
    expect(isStoreParamDefValid(cleanParamDef({ ...single, storeParamHasVariants: false }))).toBe(true);
    expect(isStoreParameterValid({ ...extras, storeParamType: "SINGLE_SELECT", storeParamHasVariants: true })).toBe(false);
  });
  it("need one per option", () => {
    expect(isStoreParameterValid({ ...extras, storeParamOptionPrices: [{ USD: 1 }] })).toBe(false);
  });
});

describe("typed text checks", () => {
  it("cleans spaces", () => {
    expect(cleanText("  Amelia   Rose ")).toBe("Amelia Rose");
  });
  it("refuses emoji and control characters, counts characters", () => {
    expect(textProblem(nameField, "Amelia ❤️")).toMatch(/emoji/);
    expect(textProblem(nameField, "Amelia 🧵")).toMatch(/emoji/);
    expect(textProblem(nameField, "🇨🇦")).toMatch(/emoji/);
    expect(textProblem(nameField, "Zoë & Chloé")).toBeNull(); // 11 characters
    expect(textProblem(nameField, "Abcdefghijklm")).toMatch(/up to 12/);
    expect(textProblem(nameField, "a​b")).toMatch(/can't be used/);
  });
});

describe("pricing (AA.1e)", () => {
  const line = (params: { label: string; values: string[] }[], quantity = 1) => ({ itemId: "HOOP", quantity, params });

  it("adds the text price when something is typed, and picked option prices", () => {
    const q = priceLines(store([item("HOOP")]), [line([{ label: "Name", values: [" Amelia "] }, { label: "Extras", values: ["Gift wrap", "Card"] }], 2)], "USD");
    const l = q.lines[0];
    expect(l.error).toBeNull();
    expect(l.unitPriceMinor).toBe(2500);
    expect(l.extrasMinor).toBe(1300);
    expect(l.params).toEqual([
      { label: "Name", values: ["Amelia"], text: true, extraMinor: 800 },
      { label: "Extras", values: ["Gift wrap", "Card"], extraMinor: 500 },
    ]);
    expect(l.subtotalMinor).toBe(7600);
    expect(q.totalMinor).toBe(7600);
  });

  it("an empty optional text field is free", () => {
    const q = priceLines(store([item("HOOP")]), [line([])], "USD");
    expect(q.lines[0].extrasMinor).toBe(0);
    expect(q.totalMinor).toBe(2500);
  });

  it("discounts the item only, never the extras", () => {
    const q = priceLines(store([item("HOOP", { storeItemDiscountPercent: 20 })]), [line([{ label: "Name", values: ["Amelia"] }])], "USD");
    expect(q.lines[0].discountMinor).toBe(500); // 20% of 25.00, not of 33.00
    expect(q.lines[0].totalMinor).toBe(2800);
  });

  it("a required text field must be filled; emoji and long text are refused", () => {
    const required = item("HOOP", { storeItemCustomParams: [{ ...nameField, storeParamIsMandatory: true }] });
    expect(priceLines(store([required]), [line([])], "USD").lines[0].error).toMatchObject({ code: "MISSING_PARAM", param: "Name" });
    expect(priceLines(store([item("HOOP")]), [line([{ label: "Name", values: ["Amy 😀"] }])], "USD").lines[0].error).toMatchObject({ code: "INVALID_PARAM" });
    expect(priceLines(store([item("HOOP")]), [line([{ label: "Name", values: ["Bartholomewww"] }])], "USD").lines[0].error?.message).toMatch(/up to 12/);
    expect(priceLines(store([item("HOOP")]), [line([{ label: "Name", values: ["A", "B"] }])], "USD").lines[0].error).toMatchObject({ code: "INVALID_PARAM" });
  });

  it("an extra with no price in the currency makes the line unsellable in it", () => {
    const s = store([item("HOOP", { storeItemPrices: { USD: 2500, AUD: 3500 } })]);
    s.settings.currencies.push({ currencyCode: "AUD", currencySign: "A$", currencyIsDefault: false } as never);
    const q = priceLines(s, [line([{ label: "Name", values: ["Amelia"] }])], "AUD");
    expect(q.lines[0].error).toMatchObject({ code: "NOT_SOLD_IN_CURRENCY", param: "Name" });
    expect(priceLines(s, [line([])], "AUD").lines[0].error).toBeNull();
  });
});

describe("public data applies the switches (AA.1d)", () => {
  const data = (madeToOrder?: object): StoreInventoryData => {
    const settings = initStoreSettings();
    return {
      settings: { ...settings, currencies: [{ currencyCode: "USD", currencySign: "$", currencyIsDefault: true }] as never, general: { ...settings.general, ...(madeToOrder ? { madeToOrder } : {}) } },
      categories: [{ ...initStoreCategory("CAT", "Hoops"), storeCategoryIsActive: true }],
      items: [item("HOOP", { storeItemMakingTime: { mode: "CUSTOM", minDays: 2, maxDays: 3 } })],
    };
  };

  it("all off: no text field, no option prices, no making time", () => {
    const i = toPublicInventory(data(), null).items[0];
    expect(i.storeItemCustomParams.map((p) => p.storeParamLabel)).toEqual(["Extras"]);
    expect(i.storeItemCustomParams[0]).not.toHaveProperty("storeParamOptionPrices");
    expect(i).not.toHaveProperty("storeItemMakingTime");
    // and so the quote charges nothing extra
    const q = priceLines(toPublicInventory(data(), null), [{ itemId: "HOOP", quantity: 1, params: [{ label: "Extras", values: ["Gift wrap"] }] }], "USD");
    expect(q.totalMinor).toBe(2500);
    expect(priceLines(toPublicInventory(data(), null), [{ itemId: "HOOP", quantity: 1, params: [{ label: "Name", values: ["Amy"] }] }], "USD").lines[0].error).toMatchObject({ code: "INVALID_PARAM" });
  });

  it("all on: everything shows and is priced", () => {
    const pub = toPublicInventory(data(ALL_ON), null);
    const i = pub.items[0];
    expect(i.storeItemCustomParams.map((p) => p.storeParamLabel)).toEqual(["Name", "Extras"]);
    expect(i.storeItemCustomParams[1].storeParamOptionPrices).toEqual([{ USD: 500 }, { USD: 400 }, {}]);
    expect(i.storeItemMakingTime).toEqual({ mode: "CUSTOM", minDays: 2, maxDays: 3 });
  });

  it("fills extras in other currencies from the day's rate", () => {
    const d = data(ALL_ON);
    d.settings.currencies.push({ currencyCode: "CAD", currencySign: "CA$", currencyIsDefault: false, currencyRounding: "EXACT" } as never);
    const rates = { date: "2026-12-09", rates: { USD: 1, CAD: 1.4, AUD: 1.5 } };
    const i = toPublicInventory(d, rates).items[0];
    expect(i.storeItemCustomParams[0].storeParamPrice).toEqual({ USD: 800, CAD: 1120 });
    expect(i.storeItemCustomParams[1].storeParamOptionPrices?.[0]).toEqual({ USD: 500, CAD: 700 });
    expect(i.storeItemCustomParams[1].storeParamOptionPrices?.[2]).toEqual({});
  });

  it("applyMadeToOrder keeps a text field's price with personalisation on and option prices off", () => {
    const i = applyMadeToOrder(item("HOOP"), { ...ALL_ON, optionPrices: false });
    expect(i.storeItemCustomParams[0].storeParamPrice).toEqual({ USD: 800 });
    expect(i.storeItemCustomParams[1]).not.toHaveProperty("storeParamOptionPrices");
  });
});

describe("making time (AA.1c)", () => {
  it("item modes", () => {
    expect(itemMakingDays(item("A"), ALL_ON)).toEqual({ min: 5, max: 7 });
    expect(itemMakingDays(item("A", { storeItemMakingTime: { mode: "READY" } }), ALL_ON)).toBeNull();
    expect(itemMakingDays(item("A", { storeItemMakingTime: { mode: "CUSTOM", minDays: 10, maxDays: 14 } }), ALL_ON)).toEqual({ min: 10, max: 14 });
    expect(itemMakingDays(item("A"), { ...ALL_ON, makingTime: false })).toBeNull();
  });
  it("item validation", () => {
    const id = "01HZZZZZZZZZZZZZZZZZZZZZZZ";
    const base = item("A", { storeItemCategoryId: id, storeItemCustomParams: [] });
    expect(isStoreItemValid({ ...base, storeItemMakingTime: { mode: "CUSTOM", minDays: 3, maxDays: 5 } }, id, undefined)).toBe(true);
    expect(isStoreItemValid({ ...base, storeItemMakingTime: { mode: "CUSTOM", minDays: 6, maxDays: 5 } }, id, undefined)).toBe(false);
    expect(isStoreItemValid({ ...base, storeItemMakingTime: { mode: "SOON" } as never }, id, undefined)).toBe(false);
  });
  it("the order takes the latest", () => {
    expect(orderMakingDays([null, { min: 2, max: 3 }, { min: 5, max: 7 }])).toEqual({ min: 5, max: 7 });
    expect(orderMakingDays([null])).toBeNull();
  });
  it("counts business days", () => {
    expect(addBusinessDays("2026-12-09", 0)).toBe("2026-12-09"); // Wednesday
    expect(addBusinessDays("2026-12-09", 3)).toBe("2026-12-14"); // Thu, Fri, Mon
    expect(addBusinessDays("2026-12-12", 1)).toBe("2026-12-14"); // Saturday → Monday
  });
  it("counts from the order day in the store's time zone", () => {
    // 2026-12-10 03:00 UTC is still Dec 9 in Edmonton.
    const now = Date.UTC(2026, 11, 10, 3, 0);
    expect(shipEstimate({ min: 1, max: 2 }, now, "America/Edmonton")).toEqual({ from: "2026-12-10", to: "2026-12-11" });
    expect(shipEstimate({ min: 1, max: 2 }, now, "Australia/Sydney")).toEqual({ from: "2026-12-11", to: "2026-12-14" });
  });
  it("time zone from the tax settings, else the currency", () => {
    const g = initStoreSettings().general;
    const cad = [{ currencyCode: "CAD", currencySign: "$", currencyIsDefault: true }] as never;
    expect(storeTimeZone({ currencies: cad, general: { ...g, taxMode: "CANADA", canadaTax: { homeProvince: "AB" } as never } })).toBe("America/Edmonton");
    expect(storeTimeZone({ currencies: cad, general: g })).toBe("America/Toronto");
  });
  it("quote estimate skips lines with errors and ready items", () => {
    const s = store([item("A", { storeItemMakingTime: { mode: "READY" } }), item("B")], { madeToOrder: ALL_ON, taxMode: "CANADA", canadaTax: { homeProvince: "ON" } });
    const now = Date.UTC(2026, 11, 9, 17);
    expect(quoteShipEstimate(s as never, [{ itemId: "A", error: null }], now)).toBeNull();
    expect(quoteShipEstimate(s as never, [{ itemId: "A", error: null }, { itemId: "B", error: null }], now)).toEqual({ from: "2026-12-16", to: "2026-12-18" });
    expect(quoteShipEstimate(s as never, [{ itemId: "B", error: { code: "X" } }], now)).toBeNull();
  });
});

describe("pickText (AA.1f)", () => {
  it("quotes typed text with its label", () => {
    expect(pickText({ label: "Name", values: ["Amelia"], text: true })).toBe('Name: "Amelia"');
    expect(pickText({ label: "Extras", values: ["Gift wrap", "Card"] })).toBe("Gift wrap, Card");
  });
});
