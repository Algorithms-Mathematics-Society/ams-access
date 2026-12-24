"use client";
import { type ComponentType, useEffect, useState } from "react";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Button } from "@astryxdesign/core/Button";
import { Text } from "@astryxdesign/core/Text";

type PanelProps = { onClose: () => void; hidden?: boolean; width?: number };

/**
 * A panel whose code is loaded when it is first opened. A load that fails
 * stays inside the panel: `next/dynamic` throws instead, which replaced the
 * whole contest screen, and remembers the failure. Opening the panel again
 * tries again.
 */
export function lazyPanel<P extends PanelProps>(
  name: string,
  load: () => Promise<ComponentType<P>>
) {
  let loaded: ComponentType<P> | null = null;
  const fetchPanel = async () => (loaded ??= await load());

  function LazyPanel(props: P) {
    const [Panel, setPanel] = useState(() => loaded);
    const [failed, setFailed] = useState(false);
    const { hidden = false } = props;
    useEffect(() => {
      if (hidden || Panel) return;
      let left = false;
      setFailed(false);
      fetchPanel().then(
        (component) => {
          if (!left) setPanel(() => component);
        },
        () => {
          if (!left) setFailed(true);
        }
      );
      return () => {
        left = true;
      };
    }, [hidden, Panel]);

    if (Panel) return <Panel {...props} />;
    if (hidden || !failed) return null;
    return (
      <VStack
        gap={3}
        role="alert"
        width={props.width === undefined ? "100%" : `${props.width}%`}
        style={{ flexShrink: 0, minWidth: 0, padding: "var(--spacing-4)" }}
      >
        <Text>
          The {name} could not be opened. Your code is not affected. Close this and open it again to
          retry.
        </Text>
        <HStack>
          <Button label="Close" variant="secondary" size="sm" onClick={props.onClose} />
        </HStack>
      </VStack>
    );
  }

  /** Fetch the code ahead of the first opening. A failure is left to that. */
  LazyPanel.preload = () => void fetchPanel().catch(() => {});
  return LazyPanel;
}
