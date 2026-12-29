"""Addresses and names of the sealed lab. The orchestrator builds this network."""

API_HOST = "api.amsaccess.com"
API_V4, API_V6 = "10.77.0.10", "fd77::10"
# A machine the exam firewall must cut off: "the rest of the internet".
OTHER_HOST = "other.test"
# Answers like the exam server would on a Wi-Fi that wants a login first.
LOGIN_PAGE_HOST = "behind-login.test"
# Setup's neutral connection check (getNetworkProbeHost in onboarding/support.ts).
PROBE_HOST = "www.google.com"
OTHER_V4, OTHER_V6 = "10.77.0.20", "fd77::20"
# The resolver in use, and the one a network change would hand out.
DNS_V4, DNS_V6 = "10.77.0.53", "fd77::53"
NEW_DNS_V4 = "10.77.0.54"
# REVIEWED_VOICE_RELAY_IP in apps/desktop/src-tauri/src/network_allowlist.rs.
RELAY_V4 = "43.204.79.244"

TCP_ECHO_PORT = 9000
CONTROL_PORT = 8099

CANDIDATE_EMAIL = "candidate@example.test"
CANDIDATE_NAME = "Lab Candidate"
SIGN_IN_CODE = "12345678"
# The form writes a password as it stands on the slip: capitals, XXXX-XXXX-XXXX.
LOGIN_ID, PASSWORD = "lab-candidate", "FAKE-SLIP-PASS"
