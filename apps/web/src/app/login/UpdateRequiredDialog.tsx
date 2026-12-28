"use client";

import { Suspense, lazy, useState } from "react";
import { CloseAppButton } from "@/components/CloseAppButton";
import type { RequiredUpdate as RequiredSteps } from "@/components/AppUpdate";

/**
 * "This AMS Access is too old for the exam server."
 *
 * Blocking, and deliberately so: it is only raised for a build below the
 * server's minimum, which the server refuses with 426 anyway. There is no
 * close button and no overlay click-through: the way past it is to install,
 * or to quit the app.
 *
 * A newer *advisory* release never raises this -- see lib/client-update.ts.
 * Locking a candidate out over a version the server still accepts is how a
 * release published the night before ruins contest morning.
 *
 * Deliberately short. It said which account the download page wanted (it
 * wants none, the page is public) and why installing mattered, to someone
 * who has one button and no decision to make. The version pair stays,
 * because "I already updated" is the one thing a candidate may need to
 * check against an invigilator.
 */

import { Button } from "@astryxdesign/core/Button";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { AccessDialog } from "@/components/AccessDialog";

// Only the desktop app can update itself; without it the download page leads.
const RequiredUpdate = lazy<typeof RequiredSteps>(() =>
  import("@/components/AppUpdate").then(
    (module) => ({ default: module.RequiredUpdate }),
    () => ({ default: () => null })
  )
);

export function UpdateRequiredDialog({
  currentVersion,
  latestVersion,
  downloadUrl,
  onInstall,
}: {
  currentVersion: string;
  latestVersion: string;
  downloadUrl: string;
  onInstall: (url: string) => void;
}) {
  const [opened, setOpened] = useState(false);
  const [offered, setOffered] = useState(false);
  return (
    <AccessDialog
      open
      title="Update AMS Access"
      labelId="update-required"
      width="min(calc(100vw - var(--spacing-8)), 28rem)"
    >
      <VStack gap={4}>
        <Text>This version is no longer supported. Install the update to continue.</Text>
        <Text type="supporting" color="secondary">
          Installed: {currentVersion}
          {latestVersion && ` · Available: ${latestVersion}`}
        </Text>
        {window.__TAURI__ && (
          <Suspense fallback={null}>
            <RequiredUpdate onOffered={setOffered} />
          </Suspense>
        )}
        <Text type="supporting">
          Opening the page does not install the update. Use the official download page, not an
          installer shared in a group chat.
        </Text>
        <Text type="code" style={{ overflowWrap: "anywhere", userSelect: "text" }}>
          {downloadUrl}
        </Text>
        {opened && (
          <Text role="status">
            If the page did not open, copy the address into your browser. No download or
            installation has been confirmed by this app.
          </Text>
        )}
        <HStack gap={3} wrap="wrap" justify="end">
          <CloseAppButton />
          <Button
            label="Open official download"
            variant={offered ? "secondary" : "primary"}
            onClick={() => {
              setOpened(true);
              onInstall(downloadUrl);
            }}
          />
        </HStack>
      </VStack>
    </AccessDialog>
  );
}
