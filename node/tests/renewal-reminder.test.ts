import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../layers/payments/billing", () => ({ retrieveSubscriptionSnapshot: vi.fn() }));
vi.mock("../layers/payments/stripe", () => ({ getStripe: vi.fn() }));
vi.mock("../layers/aws/dynamodb/dynamo-entities/order", () => ({
  wasEventProcessed: vi.fn(),
  markEventProcessed: vi.fn(),
}));
vi.mock("../layers/notifications/order-emails", () => ({ send: vi.fn(), storeFor: vi.fn() }));

import type Stripe from "stripe";
import { retrieveSubscriptionSnapshot } from "../layers/payments/billing";
import { getStripe } from "../layers/payments/stripe";
import { markEventProcessed, wasEventProcessed } from "../layers/aws/dynamodb/dynamo-entities/order";
import { send, storeFor } from "../layers/notifications/order-emails";
import { renewalDate, sendRenewalReminder } from "../layers/payments/renewal-reminder";
import { renewalReminderEmail } from "../layers/notifications/order-email-templates";

const STORE = "01KAAAAAAAAAAAAAAAAAAAAAAA";
const RENEWS = Date.UTC(2027, 0, 5, 18, 0, 0);

const event = (invoice: Partial<Stripe.Invoice> & Record<string, unknown> = {}, id = "evt_1") =>
  ({
    id,
    type: "invoice.upcoming",
    data: {
      object: {
        object: "invoice",
        customer: "cus_1",
        customer_email: "owner@example.com",
        currency: "cad",
        total: 33900,
        amount_due: 33900,
        parent: { subscription_details: { subscription: "sub_1" } },
        ...invoice,
      },
    },
  }) as unknown as Stripe.Event;

const snapshot = (over: Record<string, unknown> = {}) => ({
  id: "sub_1",
  customerId: "cus_1",
  status: "active",
  plan: "SPARK",
  currency: "CAD",
  currentPeriodEnd: RENEWS,
  cancelAtPeriodEnd: false,
  cancellationReason: null,
  endedAt: null,
  metadata: { storeId: STORE, userId: "u1" },
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(wasEventProcessed).mockResolvedValue(false);
  vi.mocked(retrieveSubscriptionSnapshot).mockResolvedValue(snapshot() as any);
  vi.mocked(storeFor).mockResolvedValue({ storeName: "Pressed By Hanadi" } as any);
  vi.mocked(send).mockResolvedValue(true);
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("yearly renewal reminder (Stage U.4)", () => {
  it("emails the payer the plan, the total with tax and the date, then marks the event done", async () => {
    expect(await sendRenewalReminder(event())).toBe("SENT");
    expect(send).toHaveBeenCalledTimes(1);
    const [to, from, email] = vi.mocked(send).mock.calls[0];
    expect(to).toBe("owner@example.com");
    expect(from).toBe("Ceseelia");
    expect(email.subject).toBe("Your Ceseelia Spark plan renews on January 5, 2027");
    expect(email.html).toContain("Pressed By Hanadi");
    expect(email.html).toContain("$339.00 CAD");
    expect(email.html).toContain("taxes included");
    expect(email.html).toContain("aren't refunded");
    expect(email.html).toContain(`/store/storefront/${STORE}?tab=0&amp;card=plan-billing`);
    expect(markEventProcessed).toHaveBeenCalledWith("evt_1", "invoice.upcoming");
  });

  it("sends once: a repeated event is skipped", async () => {
    vi.mocked(wasEventProcessed).mockResolvedValue(true);
    expect(await sendRenewalReminder(event())).toBe("DUPLICATE");
    expect(send).not.toHaveBeenCalled();
  });

  it("not for a subscription that is cancelling or not paying", async () => {
    vi.mocked(retrieveSubscriptionSnapshot).mockResolvedValue(snapshot({ cancelAtPeriodEnd: true }) as any);
    expect(await sendRenewalReminder(event())).toBe("CANCELLING");
    vi.mocked(retrieveSubscriptionSnapshot).mockResolvedValue(snapshot({ status: "canceled" }) as any);
    expect(await sendRenewalReminder(event())).toBe("NOT_PAYING");
    expect(send).not.toHaveBeenCalled();
    expect(markEventProcessed).not.toHaveBeenCalled();
  });

  it("not for an invoice that isn't one of our plans", async () => {
    expect(await sendRenewalReminder(event({ parent: null }))).toBe("NOT_A_PLAN");
    vi.mocked(retrieveSubscriptionSnapshot).mockResolvedValue(snapshot({ plan: null }) as any);
    expect(await sendRenewalReminder(event())).toBe("NOT_A_PLAN");
    vi.mocked(retrieveSubscriptionSnapshot).mockResolvedValue(snapshot({ metadata: {} }) as any);
    expect(await sendRenewalReminder(event())).toBe("NOT_A_PLAN");
    vi.mocked(retrieveSubscriptionSnapshot).mockResolvedValue(null);
    expect(await sendRenewalReminder(event())).toBe("NOT_A_PLAN");
    expect(send).not.toHaveBeenCalled();
  });

  it("names the plan a scheduled downgrade will renew on", async () => {
    vi.mocked(retrieveSubscriptionSnapshot).mockResolvedValue(
      snapshot({ plan: "LUMINA", pending: { plan: "NOVA", at: RENEWS } }) as any
    );
    await sendRenewalReminder(event());
    expect(vi.mocked(send).mock.calls[0][2].subject).toContain("Nova plan");
  });

  it("falls back to the customer's email; none at all → not sent, logged", async () => {
    const retrieve = vi.fn().mockResolvedValue({ id: "cus_1", email: "payer@example.com" });
    vi.mocked(getStripe).mockResolvedValue({ customers: { retrieve } } as any);
    await sendRenewalReminder(event({ customer_email: null }));
    expect(vi.mocked(send).mock.calls[0][0]).toBe("payer@example.com");

    retrieve.mockResolvedValue({ id: "cus_1", email: null });
    expect(await sendRenewalReminder(event({ customer_email: null }, "evt_2"))).toBe("NO_EMAIL");
  });

  it("a failed send throws (the webhook answers 500, Stripe retries) and isn't marked done", async () => {
    vi.mocked(send).mockResolvedValue(false);
    await expect(sendRenewalReminder(event())).rejects.toThrow(/wasn't sent/);
    expect(markEventProcessed).not.toHaveBeenCalled();
  });

  it("formats the date as merchants read it, in USD and AUD too", () => {
    expect(renewalDate(RENEWS)).toBe("January 5, 2027");
    const usd = renewalReminderEmail({ storeName: "", planName: "Nova", totalMinor: 46800, currency: "USD", renewsOn: null, billingUrl: "https://x" });
    expect(usd.subject).toBe("Your Ceseelia Nova plan renews soon");
    expect(usd.html).toContain("your store");
    expect(usd.html).toContain("$468.00 USD");
    const aud = renewalReminderEmail({ storeName: "<b>X</b>", planName: "Lumina", totalMinor: 104280, currency: "AUD", renewsOn: "March 1, 2027", billingUrl: "https://x" });
    expect(aud.html).toContain("1,042.80");
    expect(aud.html).not.toContain("<b>X</b>");
  });
});
