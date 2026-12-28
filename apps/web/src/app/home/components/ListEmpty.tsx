import { EmptyState, type EmptyStateProps } from "@astryxdesign/core/EmptyState";

/** What a list says when nothing is in it: title and text start where its rows would. */
export function ListEmpty({ style, ...props }: EmptyStateProps) {
  return (
    <EmptyState
      isCompact
      className="list-empty"
      style={{ alignItems: "flex-start", textAlign: "start", paddingInline: 0, ...style }}
      {...props}
    />
  );
}
