import { memo } from "react";
import { Heading, Text } from "@astryxdesign/core/Text";

/**
 * A text or heading with `maxLines`, drawn again only when its own props change.
 *
 * With `maxLines` the library measures at every draw whether the text is cut off:
 * a layout of the whole page in the middle of React's commit, and then a second
 * draw. In the exam room the contest title and every problem of the rail did that
 * at every key press.
 *
 * It only helps while the props stay equal: give it one plain string as its child
 * and no new object (`style={{ ... }}`) at each draw. cut-text.test.mjs checks both.
 */
export const CutText = memo(Text);
export const CutHeading = memo(Heading);
