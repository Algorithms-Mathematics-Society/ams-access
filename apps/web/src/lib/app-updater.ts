import { invoke, listen } from "@ams/api-client";
import { createAppUpdater } from "./app-update.ts";

/** One for the whole app: a download goes on from the launch screen to Home. */
export const appUpdater = createAppUpdater({ invoke, listen });
