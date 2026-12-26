import { Banner } from "@astryxdesign/core/Banner";
import { VStack } from "@astryxdesign/core/Stack";

/**
 * The same toast the kiosk banner uses when the window comes back:
 * same position, same width, same Banner. A candidate who has seen
 * "You left the exam window" recognises this instantly as the app
 * telling them something, not asking them for a decision.
 *
 * It warns and nothing else -- no buttons, no focus trap, nothing
 * dimmed, the editor still typeable underneath. It was a modal whose
 * only control was Exit contest, which offered abandoning the paper
 * as the remedy for looking down at a keyboard.
 */
export function FaceToast({
  status,
  title,
  message,
}: {
  status: "error" | "info" | "warning";
  title: string;
  message: string;
}) {
  return (
    <VStack
      role="status"
      aria-live="polite"
      style={{
        position: "fixed",
        top: "calc(var(--spacing-10) * 2)",
        left: "50%",
        transform: "translateX(-50%)",
        zIndex: 1000,
        width: "min(calc(100% - var(--spacing-8)), calc(var(--spacing-10) * 12))",
        pointerEvents: "none",
        // An opaque surface under the Banner.
        //
        // Banner fills warning and error with a translucent colour, which
        // is fine inline on a page background and looks washed out
        // floating over an editor -- the code shows straight through the
        // red. Info happens to be solid, which is why only that one
        // looked right. This gives all three something to sit on.
        borderRadius: "var(--radius-container)",
        overflow: "hidden",
        background: "var(--color-background-card)",
        boxShadow: "var(--shadow-high)",
      }}
    >
      <Banner status={status} title={title} description={message} />
    </VStack>
  );
}
