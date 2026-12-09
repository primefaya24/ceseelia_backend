import { describe, it, expect } from "vitest";

import { cleanItemDetails, isStoreItemPure, isStoreItemValid, StoreItem } from "../layers/core/interfaces/store";
import { itemCheckFingerprint, withDetails } from "../layers/core/store-validation";

const ID = "01HZZZZZZZZZZZZZZZZZZZZZZZ";
const item = (patch: Partial<StoreItem> = {}): StoreItem =>
  ({
    storeItemId: ID,
    storeItemCategoryId: ID,
    storeItemImageUris: [],
    storeItemName: "Hoop",
    storeItemStock: -1,
    storeItemPrices: { USD: 2500 },
    storeItemDescription: "A hoop.",
    storeItemIsActive: true,
    storeItemHashtagIds: [],
    storeItemDiscountPercent: 0,
    storeItemCustomParams: [],
    ...patch,
  }) as StoreItem;

describe("item details", () => {
  it("cleans: trims, drops rows with nothing in them", () => {
    expect(cleanItemDetails([{ label: " Material ", value: " cotton " }, { label: " ", value: "" }])).toEqual([{ label: "Material", value: "cotton" }]);
    expect(cleanItemDetails(undefined)).toEqual([]);
  });

  it("type checks", () => {
    expect(isStoreItemPure(item({ storeItemDetails: [{ label: "A", value: "B" }] }))).toBe(true);
    expect(isStoreItemPure(item({ storeItemDetails: [{ label: "A", value: 5 }] as never }))).toBe(false);
    expect(isStoreItemPure(item({ storeItemDetails: "Material: cotton" as never }))).toBe(false);
  });

  it("value checks: both halves, lengths, at most 20", () => {
    const ok = (d: StoreItem["storeItemDetails"]) => isStoreItemValid(item({ storeItemDetails: d }), ID, undefined);
    expect(ok([{ label: "Material", value: "100% cotton" }])).toBe(true);
    expect(ok([{ label: "Material", value: "" }])).toBe(false);
    expect(ok([{ label: "", value: "cotton" }])).toBe(false);
    expect(ok([{ label: "x".repeat(31), value: "y" }])).toBe(false);
    expect(ok([{ label: "x", value: "y".repeat(151) }])).toBe(false);
    expect(ok(Array.from({ length: 20 }, (_, i) => ({ label: `L${i}`, value: "v" })))).toBe(true);
    expect(ok(Array.from({ length: 21 }, (_, i) => ({ label: `L${i}`, value: "v" })))).toBe(false);
  });

  it("the AI store check reads them, and a change re-checks the item", () => {
    const withD = item({ storeItemDetails: [{ label: "Material", value: "real ivory" }] });
    expect(withDetails(withD)).toContain("Material: real ivory");
    expect(withDetails(item())).toBe("A hoop.");
    expect(itemCheckFingerprint(withD)).not.toBe(itemCheckFingerprint(item()));
  });
});
