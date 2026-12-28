// The tools an admin can share with accounts (Stage AB). The webapp draws them from its own list
// (`core/constants/tools.constants.ts`); keep the ids in step. An id is part of the DB keys, so
// never rename one.
export const TOOLS: Record<string, { name: string; summary: string }> = {
  "embroidery-costs": {
    name: "Embroidery cost calculator",
    summary: "Work out what each embroidered piece really costs, what to charge, and compare scenarios side by side.",
  },
};

export const TOOL_IDS = Object.keys(TOOLS);
export const isToolId = (v: unknown): v is string => typeof v === "string" && Object.prototype.hasOwnProperty.call(TOOLS, v);

/* A tool's saved numbers, as JSON. Under the API's 100 KB body limit and DynamoDB's 400 KB row. */
export const MAX_TOOL_DATA_BYTES = 90_000;
