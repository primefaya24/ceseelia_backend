import { vi } from "vitest";

/*
 * Every test file: an admin has two-step verification on (Stage AC), so tests about other things
 * don't each have to say so. `admin-mfa.test.ts` unmocks this and tests the real rule.
 */
vi.mock("../layers/core/admin-mfa", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  adminMfaOk: vi.fn(async () => true),
}));
