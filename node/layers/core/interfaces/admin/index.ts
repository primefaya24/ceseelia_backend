import { StoreOverview } from "../store";
import { AdminOverviewStats } from "../../admin-stats";

/* GET /admin/get-overview-data (L.8 / 8.1). */
export interface AdminOverviewData {
  stats: AdminOverviewStats;
  allStores: StoreOverview[];
  /** Stage X: gift cards stores made by hand this month (UTC), highest first. Amounts in each store's main currency. */
  giftCardsIssued: { storeId: string; storeName: string; minor: number }[];
}
