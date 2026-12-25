# Access design system

Current implementation reference, refreshed 19 October 2026. Scope: the candidate
desktop app in `apps/web` and its packaged icons. This describes the implemented
UI; it is not a proposal or a claim of native-platform certification.

## Overview

Access is a focused coding-assessment workspace. Navigation, instructions,
readiness findings, code and results take priority over decorative treatment.
Use Astryx 0.1.8 components and the existing Geist typography. Preserve the
assessment, recovery, permission and accessibility behavior when changing UI.

The authoritative implementation sources are:

- `apps/web/src/theme/accessTheme.ts`: palette, typography, radius, motion and component overrides.
- `apps/web/src/theme/build-theme.mjs`: theme compilation and compatibility adapters.
- `apps/web/src/app/globals.css`: layer order, legacy aliases and shared page rules.
- `apps/web/src/components/AccessLogo.tsx` and its CSS module: all app branding.
- [Candidate UI guide](apps/web/UI.md): routes, interactions, checks and development.
- [Brand asset notes](apps/web/public/brand/README.md): artwork provenance and icon generation.

Do not edit generated `accessTheme.css`, `access.js`, theme declaration files,
`fallback.css` or `compatibility.css` by hand. Run `pnpm theme:build` after changing
the canonical theme and inspect the generated diff for unrelated drift.

## Colors

The UI supports a saved light/dark preference, falling back to the operating
system. These values come from the canonical theme; use semantic variables in
components instead of copying palette literals.

| Role              | Light                 | Dark      |
| ----------------- | --------------------- | --------- |
| Body              | `#fafafa`             | `#0a0a0a` |
| Card              | `#ffffff`             | `#121212` |
| Surface / popover | `#f5f5f5` / `#ffffff` | `#1a1a1a` |
| Muted surface     | `#eeeeee`             | `#202020` |
| Primary text      | `#171717`             | `#f5f5f5` |
| Secondary text    | `#5b5b5b`             | `#aaaaaa` |
| Border            | `#dedede`             | `#303030` |
| Emphasized border | `#858585`             | `#767676` |
| Accent            | `#7c3aed`             | `#a78bfa` |
| Success           | `#15803d`             | `#4ade80` |
| Warning           | `#946800`             | `#fbbf24` |
| Error             | `#b91c1c`             | `#f87171` |

Primary actions use inverted neutral surfaces. Purple remains a UI accent for
focus, compact active markers and the Submit variant; it is not a logo color.
Standalone secondary actions use Astryx's filled `secondary` variant without
visible borders. Reserve ghost treatment for navigation, tabs and integrated
list controls. Keep UI copy minimal. Do not add excessive descriptions beneath familiar controls
or headings. Remove sections that become empty when redundant explanations are cut.
Prefer clear labels, icons and spacing over explanatory paragraphs.
Avoid helper sentences that merely repeat an adjacent action;
retain permissions, consequences, recovery guidance and actionable errors.
Success, warning and error describe actual state and must also have a text label.
An unavailable readiness probe must not be presented as passed.

The December 2026 brand is strictly black on light backgrounds and white on
dark backgrounds. `AccessLogo` is the name alone, in the original Geist letter
outlines; `AccessMark` is the Opening symbol: a line that widens into the whole
screen, three panels each twice as wide as the last. Both use CSS masks with
fixed monochrome brand tokens. Do not put the symbol beside the name in a bar,
tint it purple, stretch it, outline it, rotate it or add gradients/glows/shadows.
The native icon uses a black tile with the white symbol.

The startup intro is the one motion exception: the symbol opens from
the line on its left to its full width, and appears above the
outlined Access wordmark and supplied tagline. It uses white on black in both
themes, then reveals the saved-theme Welcome screen. This sequence belongs only
to startup, never routine route changes or the assessment workspace.

## Typography

Geist Sans is the body and heading family, with Arial/sans-serif fallbacks.
Geist Mono is for code and appropriate technical values. Fonts are supplied by
`geist` in the root layout. The theme starts from a 14px base with a 1.2 scale;
headings use semibold. Prefer Astryx `Heading` and `Text` roles rather than
inventing per-page font sizes. The supporting and small overrides are 12px.

The brand wordmark is artwork, not tracked uppercase interface text. Never
render it below a 24px cap height; use the standalone mark when space is tight.
The mark's minimum is 16px. Preserve the SVG aspect ratios and built-in clear
space: one base-leg width, 24 of the mark's 104 units, on each side. The shared
horizontal header logo is 180px wide (about 26.2px wordmark cap height). Keep
its built-in clear space and existing page gutters; do not add logo-only margins.

Use readable labels and wrap long contest names and diagnostics. Keep detailed
compiler output and source code in monospaced, independently scrollable regions.
When font weight changes during rerender, use individual font properties; do not
combine a `font` shorthand with `fontWeight`, `fontSize` or `lineHeight`.

## Layout

Use existing Astryx `AppShell`, `TopNav`, `SideNav`, `Layout`, `HStack` and `VStack`
patterns. Spacing comes from `--spacing-*`; common gaps and padding are 8, 12,
16, 24 and 40px. Flexible children need `minWidth: 0`. Use normal document flow,
bounded content widths and reachable scroll regions instead of fixed-height
screens that cut off actions.

- Welcome and Login use a bounded 1120px frame with clamped 16–40px outer gutters.
- The dashboard has a 280px navigation/calendar panel, flexible contest content
  and a roughly 320px readiness region. Below its 1024px navigation breakpoint,
  navigation becomes a drawer and the calendar moves into the main flow.
- Device setup keeps the introduction, checks, progress and exit action reachable
  in short windows. Its header can wrap without losing the shortcut or theme control.
- The contest workspace keeps problem, editor and output regions independently
  usable; existing resize, collapse and saved-layout behavior owns their geometry.
- Results keep attempt context, verdicts and individual checks distinct. A result
  from an older attempt must not appear to belong to the current run.

Check narrow widths (320/390px), typical desktop windows (1280/1440px), short
heights, long labels and keyboard navigation when a layout changes. The desktop
assessment flow still requires the installed app; responsive browser rendering
does not establish mobile assessment support.

## Elevation & Depth

Use neutral surface changes and restrained borders for grouping. Existing
`--shadow-low`, `--shadow-med` and `--shadow-high` serve actual elevation such as
overlays. Do not add background glows, glass panels or dramatic shadows to app
branding. Use a visible focus ring rather than decorative elevation to indicate
keyboard focus. Selection and the caret are the app's, not the platform's:
`::selection` sets both a background and a foreground from the blue tokens, so
a selection reads the same on every machine in the room and stays legible on a
dark surface, where the OS accent often does not.

## Shapes

The theme derives a 3px inner radius, 6px element radius and 9px container radius.
Use their semantic tokens. Preserve the supplied icon geometry; generic app
container radii do not authorize changing the symbol or the wordmark. Dense rows
belong in lists/tables, not additional nested cards.

## Components

| Component / concern | Implemented rule                                                                                                                                                                                                                               |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Branding            | Welcome, Login, Home and Device setup use `AccessLogo`; the contest top bar uses `AccessMark`. No legacy Access SVG/PNG sources remain in public assets.                                                                                       |
| Theme               | `lib/theme.ts` owns saved preference and HTML classes; `theme-bridge-core.ts` synchronizes Astryx attributes. `AccessThemeProvider` follows that state.                                                                                        |
| Theme changes       | `withoutThemeTransition` temporarily applies `theme-changing` through two animation frames, covering the provider update; rapid toggles cancel older cleanup. Hover transitions return afterward.                                              |
| Route policy        | `theme-dark-lock-core.ts` is the policy source. Its current locked-route list is empty; do not describe the contest/setup screens as permanently dark.                                                                                         |
| Initial paint       | Root initialization applies preference, route policy and Astryx attributes before content. Theme controls use a neutral server/first-client state.                                                                                             |
| Calendar            | A stable loading status hydrates first; the calendar mounts using the device's locale, timezone and current date. Keep local date keys and agenda times consistent.                                                                            |
| Forms               | Retain field labels, password visibility, validation messages, keyboard focus and organizer-issued credential instructions.                                                                                                                    |
| Readiness           | Keep pass, advisory, unavailable, blocked and in-progress states separate. Display actual scan ownership and freshness.                                                                                                                        |
| Setup               | Keep contest context, twelve checks, phase progress, permission recovery and exit/restoration behavior. Audio verification passes only on a live, unmuted input, and losing the device before the result is recorded fails rather than passes. |
| Contest             | Preserve draft recovery, sample/custom test cases, attempt history, countdown, battery/charging status, camera status, Help and finish-review behavior.                                                                                        |
| Overlays            | Preserve dialog labels, focus handling, Escape behavior and security-overlay priority. Ordinary dialogs must not steal focus from mandatory security overlays.                                                                                 |
| Icons               | Use the existing Lucide/Astryx action icons; product branding always comes from the shared brand assets.                                                                                                                                       |

Routine motion uses the theme's 120/200/320ms duration values and existing easing.
Respect reduced motion. Theme switching changes the complete palette together;
do not animate individual text and backgrounds through unreadable combinations.

## Do's and Don'ts

- Reuse the shared brand component and house components before adding custom markup.
- Update this document and the UI guide when shipped patterns or behavior change.
- Keep semantic labels, tab order, one main landmark, contrast and visible focus.
- Use mounted client UI for device-local information that cannot match a static export.
- Preserve native security, media ownership and recovery semantics during visual work.
- Do not suppress hydration warnings to conceal mismatched calendar or account content.
- Do not treat historical screenshots, fixture runs or old test totals as current validation.
- Do not introduce new settings, dependencies or broad visual changes to fix a local UI defect.

Camera settings retain observed device-list states independently of permission/capture state. Explicit camera choice is shared across setup and contest; unavailable or hidden devices must not be shown as verified. Preview readiness and sustained frame-progress guidance describe capture behavior without making a face verdict. Keep device operations independently bounded and preserve audio when switching video. See the candidate UI guide for recovery behavior and remaining installed-build validation.

Linux keyboard setup checks are temporary native probes with restoration before completion. Show aggregate capability separately from individual shortcut enforcement: individual rows remain “Not individually verified.” Keep one pending probe, discard late results after navigation, and provide warning/continuation according to contest policy after the presentation deadline. A successful settings check must not imply gesture prevention, complete shortcut coverage, or Cinnamon support.

macOS requires Location access during camera setup so the candidate can reconnect
using nearby Wi-Fi networks. Keep the permission row, System Settings and safe
relaunch actions outside the contest kiosk; the contest picker gives Settings
guidance without requesting permission. Only relaxed development builds may skip
this setup gate, with a visible note. Windows and Linux have no Location step.

Network-helper warnings use explicit retry or policy-aware warning continuation. Recovery feedback reports verified state: fulfilled commands without a successful pending-state query are insufficient to declare everything restored. Keep desktop and network recovery claims separate when their outcomes differ.

Published contest references use an ordinary in-app overlay, below mandatory
security/network and expiry flows. Keep the workspace mounted and background
controls inert, with focus restored only on ordinary dismissal. Reference content
is bounded plain text from the existing authenticated contest payload, with a
fast, reduced-motion-aware opening transition and no network work on open.

The contest documentation panel defaults to the bundled C++ reference. When the
verified optional library pack is installed, JSON and Boost are separate choices
with independent article roots; search results identify their documentation
sections. Keep article navigation inside the offline pack and preserve its
integrity-checked download and cache behavior.

Logged-out login support is a one-shot issue form with email, phone, name and
message, followed by confirmation; it does not expose conversation access. Signed-in
Help uses the larger shared conversation dialog on home and ContestOverlay
inside an assessment. It asks only for a message; participant and organization
context come from authentication. Show plain-text replies with sender
and local timestamp, explicit delivery/reconnect feedback, and readable resolved
history. Keep pending retries tied to their original identifiers. Support must
yield to mandatory overlays without changing exam state. The organization portal
owns the separate staff inbox. Device incident reporting with diagnostics remains
a separate contest action.
Recent same-device resumes may reuse a passed face scan for five minutes with
the same camera. Setup says when it reuses the scan and performs a fresh presence
check with a new reference photo saved through the normal native capture and
identity-photo upload paths. Capture or upload failure runs the full face scan;
volatile device checks and final entry policy remain authoritative.

Graded re-entry asks for organizer approval before device setup. Home entry,
direct setup links and refresh all use the same server authorization POST with
a per-entry UUID; a matching POST acknowledgement is required before mounting
checks or reusing a face scan. Pending, declined, expired and unavailable states
stay outside setup, with explicit request, status check, continuation and exit
actions. Approval polling never consumes a grant or navigates. A completed setup
handoff and another matching server acknowledgement protect the workspace route.
This requires the companion entry-attempt API rollout; older servers fail closed.
Signed-out sign-in help uses the shared dialog with local guidance and a public
browser contact handoff. Keep the URL/address selectable, diagnostics explicitly
reviewable, and copy/open feedback distinct from message delivery. It must remain
usable without participant authentication or network-dependent initialization.

Windows and Linux team voice stays expanded in the lobby. In the workspace the
compact mic toggle and Voice settings sit in the bottom status strip; active
speaker names appear beside the keyboard indicator. Voice opens a
keyboard-accessible popover for member volume and output settings.
Leaving voice requires a separate confirmation. Join and permission retry are explicit; connection and mute
states have readable text, peer volume has accessible labels, and supported
microphone and speaker selection use Selector and appear only when there is
more than one device to choose. Mandatory contest overlays make these controls
inert. The team board owns the voice window; relay unavailability is reported as
unavailable. This does not establish Windows native certification or delivery of
the separate team lobby. See the candidate UI guide for lifecycle and load gates.

The contest camera preview stays mounted in the content region above the status
footer. The expanded question rail always shows the available preview inside it,
with space reserved below the question list and no preview-toggle button. The
status footer owns the camera button, which toggles the pop-out preview beside
the rail without changing capture or microphone ownership.

The capability-gated multi-file editor uses a compact file row inside the existing
editor region. Editable C++ source and header tabs share one Run and Submit action;
the entrypoint is named in the row. Organizer reference tabs carry an explicit
read-only label and stay outside drafts and judging payloads. Keep source paths
readable, keyboard reachable and independently scrollable without resizing the
problem or output regions. This capability remains off until the companion API
and judge rollout is complete.

### The team view

Opened from the workspace top bar, it fills the window rather than sitting in a
centred box: a roster, an integration result, standings and a flamegraph are
things a team reads together, not a prompt. Progress, Integration, Standings and
Benchmarks are tabs, not a row of buttons.

Dense content is aligned rows, not stacked label-and-paragraph list items: one
row per part, per standing, per earlier measurement. A verdict or a status
always carries a word as well as a colour. No sentence restates the control
beside it, and nothing explains what a chart's axes are when the chart can be
labelled instead.

A benchmark run is shown once — status, median, IQR, repetitions, instructions,
a share bar and its legend — with the trend chart and the run list as the ways
to choose which one. The flamegraph is drawn by the app from the profile data,
not shown as an image and never as injected markup: a frame can be selected to
narrow to it, hovering gives the symbol and its share, and frames carry the
colour of the part that owns them, the same colour the share bar and legend use.
Artifacts are not offered as downloads when the app can show what they contain.

### Team lobby layout

Part selection is a picker, not a list with actions parked at the far edge: one
card per part in an auto-fitting grid, and the card is the control that takes
it. Each card carries its label, title, authored summary and who holds it, with
a word as well as a colour for its state — Open, Yours, or the teammate's name.
A card keeps its width whatever its state says, so claiming or releasing does
not shuffle the cards under the pointer, and the authored summary is on the
card rather than behind a disclosure, because it is what the choice is made on.

The lock-in action keeps one fixed label for the same reason: a label that
changes with state changes the button's width, directly above a list people are
reading. The progress bar beside it carries the count. The two actions are
named for what they do — "Lock in my part" while choosing, "Enter workspace"
once parts are locked — rather than both being "Ready", which said neither.

The team lobby fills the window with a flexible phase, voice, and part-selection
column beside a 280px right rail. The camera sits at the top right with Members
immediately below it. One page scroll region reaches the window's right edge;
there is no centered maximum-width frame or independently scrolling member rail.
Narrow windows stack main content, camera, and Members in that order. The camera
does not float over lobby actions. The locked assignment action appears directly
after voice guidance, before the parts list. The assignment roster stays visible
and includes compact voice presence; there is no separate member-list disclosure.
Action feedback reserves its space, and readiness guidance and part action widths
stay stable across Ready, claim and release updates. Help and Exit remain reachable when editor actions lock.
After allocation locks, Ready explicitly opens the assigned part only when server
start and security gates allow it; timer expiry never navigates automatically.
Workspace audio controls express connection/error states in their buttons, with
details in settings and tooltips. Joining requires explicit confirmation before
microphone capture. Toolbar controls use subtly contrasting filled surfaces without visible borders and a compact
desktop row; small windows retain a reachable wrapping fallback. Charging and
approval labels do not repeat information already conveyed by icons and actions.
The mounted media owners stay unchanged across lobby/workspace transitions.
Missing native WebRTC remains an explicit unavailable state with recovery advice,
not a claim that the layout change enables Linux audio.
