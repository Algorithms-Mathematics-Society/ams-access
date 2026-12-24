import { useEffect, useRef } from "react";
import { fetchOrganizerOverrides, type OrganizerOverride } from "@ams/api-client";
import { participantToken } from "@/lib/candidate-auth";
import { API_URL, getOrCreateDeviceId } from "./support";

const ASK_EVERY_MS = 10_000;

type Check = OrganizerOverride["check_kind"];

/**
 * A check of setup stops the candidate, and staff can permit it meanwhile: the
 * server is asked every ten seconds, and a permission for one of `checks` lets
 * them go on where they are. No answer changes nothing.
 */
export function useWaiverWatch(
  stopped: boolean,
  checks: readonly Check[],
  onOverridesChanged: (grants: OrganizerOverride[]) => void
): void {
  const latest = useRef({ checks, onOverridesChanged });
  latest.current = { checks, onOverridesChanged };
  useEffect(() => {
    const contestId = stopped ? new URLSearchParams(window.location.search).get("contestId") : null;
    if (!contestId) return;
    let over = false;
    const timer = setInterval(async () => {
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
}
