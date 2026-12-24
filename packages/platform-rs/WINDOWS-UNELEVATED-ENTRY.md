# Windows contest entry without elevation

Ordinary Windows EXE builds support contest entry as the signed-in desktop user.
Readiness and native desktop activation are separate steps: passing readiness does
not waive a failure of required keyboard or full-screen protection.

## Registry controls

Without elevation AMS Access writes every setting that Windows lets the person
write: Game DVR, the Game Bar button and the three-/four-finger touchpad swipes.
The Task Manager policy is under `Policies`, which Windows keeps to
administrators even under HKCU, and is left out. Windows is asked for each key;
no setting is assumed to be open or closed. A refused or failed single write
does not refuse the exam.

Whatever was not applied is reported as `registry_lockdown_advisory`, with the
names in `registry_applied` and `registry_not_applied` (each with its reason)
and `registry_status` set to `applied_in_part`, or `skipped_unelevated` when
nothing was applied. An EXE build that sends no event has applied everything.
Keyboard interception, full-screen/always-on-top setup, and the other required
readiness checks continue to apply. This does not make Task Manager or capture
controls equivalent to an elevated session.

Microsoft documents neither the values for the swipes nor when a running Windows
reads them. They may count only after the next sign-in, so nothing may rely on
them. What brings the exam back after a swipe is `front_watch.rs`.

Elevated, unpackaged builds continue applying the existing crash-safe registry
transaction. MSIX builds continue skipping virtualized registry writes.
Firewall behavior is unchanged: the default build does not install firewall
rules, and optional firewall builds retain their separate advisory handling.

## Recovery is still required

Unelevated entry must first restore any existing app-owned registry journal.
Inaccessible/corrupt journals, restoration failures, or conflicting external
edits remain errors; original snapshots are neither deleted nor replaced to
allow entry. A previous elevated session may require an elevated recovery
attempt before returning to ordinary unelevated use.

The journal has the same version and all six settings in both cases, so 6.0 and
6.1 can restore a journal of this version and the other way round.

## Verification boundaries

Regression tests use fake registry values and temporary journals. On the CI one
test also makes a new user without administrator rights and runs a lockdown, a
crash and the recovery as that user with the real registry
(`scripts/system-tests/windows/as-normal-user.ps1`). Qualify the rebuilt EXE on a
standard-user Windows account, including successful entry/exit, required-hook
failure, stale elevated journals, and restoration. The production frontend and
Rust code are embedded in the EXE, so an existing executable must be rebuilt.
