import { StoreOverview } from "../store";
import { AdminOverviewStats } from "../../admin-stats";
import { SignUpSourceStats } from "../../sign-up-source";

/* GET /admin/get-overview-data (L.8 / 8.1). */
export interface AdminOverviewData {
  stats: AdminOverviewStats;
  allStores: StoreOverview[];
  /** V.1: where new accounts came from, all time. */
  signUpSources: SignUpSourceStats[];
}
