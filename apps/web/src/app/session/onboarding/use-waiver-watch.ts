import { useEffect, useRef } from "react";
import { fetchOrganizerOverrides, type OrganizerOverride } from "@ams/api-client";
import { participantToken } from "@/lib/candidate-auth";
import { reportStopped, type StoppedCheck } from "./stopped-report";
import { API_URL, getOrCreateDeviceId } from "./support";

const ASK_EVERY_MS = 10_000;

type Check = OrganizerOverride["check_kind"];

/**
 * A check of setup stops the candidate, and staff can permit it meanwhile: the
 * server is asked every ten seconds, and a permission for one of `checks` lets
 * them go on where they are. No answer changes nothing. `report` is what staff
 * have to see for that; null as long as the candidate can solve it alone.
 */
export function useWaiverWatch(
  stopped: boolean,
  checks: readonly Check[],
  onOverridesChanged: (grants: OrganizerOverride[]) => void,
  report: StoppedCheck | null
): void {
  const latest = useRef({ checks, onOverridesChanged, report });
  latest.current = { checks, onOverridesChanged, report };
  const contest = () => new URLSearchParams(window.location.search).get("contestId");
  useEffect(() => {
    const contestId = stopped ? contest() : null;
    if (!contestId) return;
    let over = false;
    const timer = setInterval(async () => {
      // Only what did not arrive before.
      if (latest.current.report) void reportStopped(contestId, latest.current.report);
      const grants = await fetchOrganizerOverrides(
        API_URL,
        contestId,
        getOrCreateDeviceId(),
        participantToken() ?? ""
      );
      if (over || !grants?.some((grant) => latest.current.checks.includes(grant.check_kind)))
        return;
      latest.current.onOverridesChanged(grants);
    }, ASK_EVERY_MS);
    return () => {
      over = true;
      clearInterval(timer);
    };
  }, [stopped]);
  const news = stopped && report ? JSON.stringify(report) : null;
  useEffect(() => {
    const contestId = news ? contest() : null;
    if (contestId && latest.current.report) void reportStopped(contestId, latest.current.report);
  }, [news]);
}
