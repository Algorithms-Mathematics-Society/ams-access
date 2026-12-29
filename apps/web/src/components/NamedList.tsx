import { useCallback, type ComponentProps } from "react";
import { List } from "@astryxdesign/core/List";

/**
 * A list with a name for screen readers.
 *
 * The library's List accepts `aria-label` and then leaves it out of the page, so the
 * name is written to the element itself.
 */
export function NamedList({ name, ...rest }: { name: string } & ComponentProps<typeof List>) {
  const write = useCallback(
    (list: HTMLUListElement | HTMLOListElement | null) => list?.setAttribute("aria-label", name),
    [name]
  );
  return <List ref={write} {...rest} />;
}
