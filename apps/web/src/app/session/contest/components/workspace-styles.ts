/** Up to this width the parts of the room stand below each other. */
export const NARROW_ROOM = "(max-width:1000px)";

/**
 * A button of the top bar itself. A window that was opened from there stands inside the bar
 * in the document, and its buttons keep their own colours. A native dialog has no role
 * attribute, so it is named by its tag.
 */
const BAR_BUTTON =
  '[data-contest-page] .contest-topbar-actions button:not(dialog button, [role="dialog"] button, [role="alertdialog"] button)';

/** Scoped styles for responsive composition and the existing sanitized HTML renderer. */
export const CONTEST_STYLES = `
/* Older WKWebView ignores the overlay's inline dvh height; modern engines
   retain that inline value while this bounds the sheet on those older builds. */
[data-contest-page] .contest-reference-sheet { overflow:hidden !important; max-height:calc(100vh - var(--spacing-8)); }
[data-contest-page] .contest-reference-sheet > :first-child,
[data-contest-page] .contest-reference-sheet > :last-child { flex-shrink:0; }
@media (prefers-reduced-motion: no-preference) {
 [data-contest-page] .contest-reference-sheet { animation:contest-reference-enter var(--duration-fast) ease-out; }
}
@keyframes contest-reference-enter {
 from { opacity:0; transform:translateY(var(--spacing-2)); }
 to { opacity:1; transform:translateY(0); }
}

/* Lobby: flexible full-width selection/voice column + compact camera/member rail. The
   single camera stays a direct child of this stable region across workspace entry. */
[data-contest-page] .contest-camera-region[data-team-lobby="true"] {
 display:grid; grid-template-columns:minmax(0,1fr) calc(var(--spacing-10) * 7);
 grid-template-areas:"main preview" "main members"; grid-template-rows:auto 1fr;
 align-content:start; align-items:start; gap:var(--spacing-3) var(--spacing-4);
 width:100%;
 padding:var(--spacing-3) var(--spacing-4); overflow:auto !important;
}
[data-contest-page] .contest-camera-tile[data-lobby-preview="true"] { margin:0; left:auto; }
[data-contest-page] .team-lobby-main { grid-area:main; }
[data-contest-page] .team-lobby-members { grid-area:members; }
[data-contest-page] .team-lobby-content .astryx-list-item { min-width:0; }
[data-contest-page] .team-lobby-content .astryx-list-item > :first-child { min-width:0; }
/* The part picker: one card per part, the card is the control. Two columns
   where there is room, one where there is not; a part never becomes a strip
   so narrow its title has to be read a word at a time. */
[data-contest-page] .team-lobby-parts {
  display:grid; gap:var(--spacing-2);
  grid-template-columns:repeat(auto-fit, minmax(22ch, 1fr));
}
/* A card keeps its width whatever its state says, so claiming or releasing
   never shuffles the cards around under the pointer. */
[data-contest-page] .team-lobby-part-card { min-width:0; }
[data-contest-page] .team-lobby-part-card {
  display:flex; flex-direction:column; gap:var(--spacing-1);
  width:100%; min-width:0; padding:var(--spacing-3);
  border:1px solid var(--color-border); border-radius:var(--radius-container);
  background:var(--color-background-card); color:inherit; font:inherit;
  text-align:start; cursor:pointer;
  transition:border-color 120ms ease, background-color 120ms ease;
}
[data-contest-page] .team-lobby-part-card:hover:not(:disabled) {
  border-color:var(--color-border-emphasized);
  background:var(--color-background-surface);
}
/* The one you hold is the one you look for; it is marked, not just coloured. */
[data-contest-page] .team-lobby-part-card[data-state="mine"] {
  border-color:var(--color-border-green); background:var(--color-background-green);
}
[data-contest-page] .team-lobby-part-card[data-state="taken"] { opacity:0.65; }
[data-contest-page] .team-lobby-part-card:disabled { cursor:default; }
/* Disabled only because selection has not opened is still readable; a
   teammate's part is the only thing that should look unavailable. */
[data-contest-page] .team-lobby-part-card[data-state="open"]:disabled { opacity:1; }
[data-contest-page] .team-lobby-feedback { min-height:var(--spacing-6); justify-content:center; }
[data-contest-page] .team-lobby-readiness { padding-block:var(--spacing-2); }
[data-contest-page] .team-lobby-part-summary summary { cursor:pointer; color:var(--color-text-secondary); }
[data-contest-page] .team-lobby-content .astryx-list-item { padding-block:var(--spacing-2); }
@media(max-width:900px) {
 [data-contest-page] .contest-camera-region[data-team-lobby="true"] {
  grid-template-columns:minmax(0,1fr); grid-template-areas:"main" "preview" "members";
  grid-template-rows:auto; padding:var(--spacing-4);
 }
 [data-contest-page] .contest-camera-tile[data-lobby-preview="true"] { margin:0; left:auto; max-width:calc(var(--spacing-10) * 8); }
}

/* Keep toolbar controls distinct without changing buttons inside their dialogs. */
${BAR_BUTTON} {
 border:var(--border-width) solid transparent !important;
 border-radius:var(--radius-element);
}
${BAR_BUTTON}:not([aria-pressed="true"]) {
 background:var(--color-background-muted) !important;
}
${BAR_BUTTON}:not([aria-pressed="true"]):not(:disabled):not([aria-disabled="true"]):hover {
 background:linear-gradient(var(--color-overlay-hover),var(--color-overlay-hover)),var(--color-background-muted) !important;
}
${BAR_BUTTON}:not([aria-pressed="true"]):not(:disabled):not([aria-disabled="true"]):active {
 background:linear-gradient(var(--color-overlay-pressed),var(--color-overlay-pressed)),var(--color-background-muted) !important;
}
[data-contest-page] { font-family: var(--font-family-body); }
/* Override Astryx's high-specificity backdrop only for connection loss. */
.contest-network-dialog::backdrop { backdrop-filter:blur(var(--spacing-2)) !important; -webkit-backdrop-filter:blur(var(--spacing-2)) !important; }
/* Astryx labels are inline, clipped text wrappers. Rail content is a layout,
   so give that wrapper a real box before positioning its status icons. */
[data-contest-page] .contest-question-button > span:first-child > span { display:block; overflow:visible; }
[data-contest-page] .contest-body[data-editor-focus="true"] .contest-problem-pane { width:0 !important; min-width:0 !important; visibility:hidden; overflow:hidden; border:0; }
[data-contest-page] .contest-body[data-editor-focus="true"] .contest-splitter { display:none; }
@media (prefers-reduced-motion: no-preference) {
 [data-contest-page]:not([data-resizing]) .contest-question-rail,
 [data-contest-page]:not([data-resizing]) .contest-problem-pane { transition:width 180ms cubic-bezier(0.22,1,0.36,1), min-width 180ms cubic-bezier(0.22,1,0.36,1); }
 [data-contest-page]:not([data-resizing]) .contest-terminal-panel { transition:height 180ms cubic-bezier(0.22,1,0.36,1), min-height 180ms cubic-bezier(0.22,1,0.36,1); }
}
[data-contest-page] .contest-problem-pane { container-type:inline-size; }
[data-contest-page] .contest-problem-limits > dl { grid-auto-flow:column; grid-auto-columns:minmax(0,1fr); grid-template-columns:none; gap:var(--spacing-3); }
[data-contest-page] .contest-problem-limits dt { font-size:var(--font-size-xs); }
[data-contest-page] .pb-body > :last-child { margin-bottom:0; }
@container (max-width:320px) {
 [data-contest-page] .contest-problem-limits > dl { grid-auto-flow:row; grid-template-columns:1fr; gap:var(--spacing-2); }
 [data-contest-page] .contest-problem-limits .astryx-metadata-list-item { display:grid; grid-template-columns:1fr 1fr; align-items:baseline; gap:var(--spacing-3); }
}
[data-contest-page] .contest-terminal-panel { max-height:55%; }
/* The camera stands above the reference, bottom left: room enough to scroll the end of a
   page out from under it. */
[data-contest-page] .contest-reference-cover [role="region"] { padding-bottom:calc(var(--spacing-10) * 4 + var(--spacing-4)); }
[data-contest-page] .contest-splitter:hover [data-split-bar] { background: var(--color-text-primary) !important; }
[data-contest-page] .sr-only { position:absolute; width:1px; height:1px; padding:0; margin:-1px; overflow:hidden; clip:rect(0,0,0,0); white-space:nowrap; border:0; }
[data-contest-page] .pb-body { color:var(--color-text-secondary); font-size:var(--font-size-base); line-height:var(--text-body-leading,1.65); overflow-wrap:anywhere; }
[data-contest-page] .pb-body p { margin:0 0 var(--spacing-4); }
[data-contest-page] .pb-body h1,[data-contest-page] .pb-body h2,[data-contest-page] .pb-body h3,[data-contest-page] .pb-body h4 { color:var(--color-text-primary); font-family:var(--font-family-heading); font-weight:var(--font-weight-semibold); margin:var(--spacing-6) 0 var(--spacing-3); line-height:var(--text-heading-3-leading,1.3); }
[data-contest-page] .pb-body h1 { font-size:var(--font-size-xl); }
[data-contest-page] .pb-body h2 { font-size:var(--font-size-lg); }
[data-contest-page] .pb-body h3,[data-contest-page] .pb-body h4 { font-size:var(--font-size-base); }
[data-contest-page] .pb-body strong { color:var(--color-text-primary); font-weight:var(--font-weight-semibold); }
[data-contest-page] .pb-body code { font-family:var(--font-family-code); font-size:var(--font-size-sm); background:var(--color-background-muted); color:var(--color-text-primary); padding:var(--spacing-0-5) var(--spacing-1); border-radius:var(--radius-element); }
[data-contest-page] .pb-body pre { background:var(--color-background-card); border:var(--border-width) solid var(--color-border); border-radius:var(--radius-container); padding:var(--spacing-4); overflow:auto; margin:var(--spacing-3) 0; }
[data-contest-page] .pb-body pre code { background:none; border:none; padding:0; color:var(--color-text-primary); }
[data-contest-page] .contest-assistant-panel .pb-body pre { white-space:pre-wrap; overflow-wrap:anywhere; }
[data-contest-page] .pb-sample-block { position:relative; margin:var(--spacing-4) 0; }
[data-contest-page] .pb-sample-block pre { margin:0; padding-top:var(--spacing-10); }
[data-contest-page] .pb-copy-button { position:absolute; top:var(--spacing-2); right:var(--spacing-2); min-height:var(--spacing-6); padding:var(--spacing-1) var(--spacing-2); border-radius:var(--radius-element); border:var(--border-width) solid transparent; background:var(--color-background-muted); color:var(--color-text-primary); font-family:var(--font-family-body); font-size:var(--font-size-xs); cursor:pointer; }
[data-contest-page] .pb-copy-button:hover { background:linear-gradient(var(--color-overlay-hover),var(--color-overlay-hover)),var(--color-background-muted); }
[data-contest-page] .pb-body ul,[data-contest-page] .pb-body ol { padding-left:var(--spacing-5); margin:0 0 var(--spacing-4); }
/* The reset takes the marks off every list. In written text they are part of the text:
   "repeat step 2" needs a 2. The letters are what the author asked for with a type. */
[data-contest-page] .pb-body ul { list-style:disc; }
[data-contest-page] .pb-body :is(ul,ol) ul { list-style:circle; }
[data-contest-page] .pb-body :is(ul,ol) :is(ul,ol) ul { list-style:square; }
[data-contest-page] .pb-body ol { list-style:decimal; }
[data-contest-page] .pb-body ol[type="a"] { list-style:lower-alpha; }
[data-contest-page] .pb-body ol[type="i"] { list-style:lower-roman; }
[data-contest-page] .pb-body ol.pb-capitals[type="a"] { list-style:upper-alpha; }
[data-contest-page] .pb-body ol.pb-capitals[type="i"] { list-style:upper-roman; }
[data-contest-page] .pb-body li { margin-bottom:var(--spacing-1); }
[data-contest-page] .pb-body a { color:var(--color-text-primary); text-decoration:underline; }
[data-contest-page] .pb-body img { max-width:100%; height:auto; border-radius:var(--radius-element); margin:var(--spacing-2) 0; }
[data-contest-page] .pb-body blockquote { border-left:var(--spacing-1) solid var(--color-border-emphasized); margin:var(--spacing-3) 0; padding:var(--spacing-1) var(--spacing-4); }
[data-contest-page] .pb-body hr { border:0; border-top:var(--border-width) solid var(--color-border); margin:var(--spacing-4) 0; }
[data-contest-page] .pb-body table { display:block; overflow-x:auto; border-collapse:collapse; max-width:100%; margin:var(--spacing-3) 0; font-size:var(--font-size-sm); }
[data-contest-page] .pb-body th,[data-contest-page] .pb-body td { border:var(--border-width) solid var(--color-border); padding:var(--spacing-2) var(--spacing-3); text-align:left; overflow-wrap:normal; }
[data-contest-page] .pb-body th { background:var(--color-background-card); color:var(--color-text-primary); font-weight:var(--font-weight-semibold); }
[data-contest-page] .pb-body .katex { color:var(--color-text-primary); }
[data-contest-page] .pb-body .katex-display { margin:var(--spacing-3) 0; overflow-x:auto; overflow-y:hidden; padding:var(--spacing-0-5) 0; }
[data-contest-page] .pb-body .pb-math-error { color:var(--color-text-red); background:var(--color-background-red); }
/* In one line the buttons keep their room, and a long title gives way: they lay over the
   clock when the contest has a sheet of its own and the computer a battery. */
@media(min-width:1001px) {
 [data-contest-page] .contest-topbar-actions { min-width:max-content !important; }
}
@media${NARROW_ROOM} {
 [data-contest-page] .contest-body[data-editor-focus="true"] .contest-problem-pane { display:none; }
 [data-contest-page] .contest-topbar { flex-wrap:wrap; gap:var(--spacing-3); padding:var(--spacing-3) var(--spacing-4); }
 [data-contest-page] .contest-topbar-actions { flex:none !important; flex-wrap:wrap !important; }
 [data-contest-page] .contest-footer { flex-wrap:wrap; gap:var(--spacing-2); padding:var(--spacing-3) var(--spacing-4); }
 [data-contest-page] .contest-footer-statuses { flex-wrap:wrap; gap:var(--spacing-2) var(--spacing-3); }
 [data-contest-page] .contest-footer-summary { white-space:normal; }
 [data-contest-page] .contest-question-rail nav { padding-bottom:var(--spacing-2) !important; }

 /* The parts and the camera share one grid, so that the camera stands at the end of the
    question list instead of taking a row from everything below it. Each part has the
    height it needs: left alone, a grid gives a part that scrolls inside no height at all. */
 [data-contest-page] .contest-camera-region:not([data-team-lobby]) { display:grid; grid-template-columns:minmax(0,1fr) auto; grid-auto-rows:max-content; align-content:start; overflow-y:auto !important; }
 [data-contest-page] .contest-camera-region[data-reference-open]:not([data-team-lobby]) { overflow-y:hidden !important; }
 [data-contest-page] .contest-body { display:contents; }
 [data-contest-page] .contest-body > * { grid-column:1 / -1; }
 [data-contest-page] .contest-body > .contest-question-rail { grid-area:1 / 1; }
 [data-contest-page] .contest-question-rail { width:100% !important; min-width:0 !important; max-height:calc(var(--spacing-10) * 6); flex-shrink:0; padding-bottom:0 !important; }
 [data-contest-page] .contest-problem-pane { width:100% !important; min-width:0 !important; flex:none !important; min-height:calc(var(--spacing-10) * 8); max-height:none; max-width:none !important; overflow:visible; }
 [data-contest-page] .contest-splitter { display:none; }
 [data-contest-page] .contest-reference-cover [role="region"] { padding-bottom:0; }
 [data-contest-page] .contest-editor-output { flex:none !important; width:100%; height:calc(var(--spacing-10) * 19); min-height:calc(var(--spacing-10) * 15) !important; border-top:var(--border-width) solid var(--color-border); }
 [data-contest-page] .contest-camera-tile:not([data-lobby-preview]) { position:relative !important; left:auto !important; z-index:auto !important; grid-area:1 / 2; align-self:start; margin:var(--spacing-4); }
}
@media(max-width:600px) {
 [data-contest-page] .contest-topbar > :first-child { flex-basis:100% !important; }
 [data-contest-page] .contest-topbar-actions { margin-left:auto; flex-wrap:wrap; max-width:100%; gap:var(--spacing-1); }
 [data-contest-page] .contest-countdown-label { display:none; }
}
`;
