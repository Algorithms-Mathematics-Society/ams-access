import { Button } from "@astryxdesign/core/Button";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Link } from "@astryxdesign/core/Link";
import { Heading, Text } from "@astryxdesign/core/Text";

/** What setup checks, before the first check starts. */
export function SetupIntro({ dryRun, onBegin }: { dryRun: boolean; onBegin(): void }) {
  return (
    <HStack
      gap={10}
      align="start"
      wrap="wrap"
      style={{ paddingBlock: "clamp(var(--spacing-4), 5vh, var(--spacing-10))" }}
    >
      <VStack gap={5} style={{ flex: "1 1 calc(var(--spacing-10) * 9)", minWidth: 0 }}>
        <Text type="supporting" color="secondary">
          {dryRun ? "PRACTICE SETUP" : "PRE-CONTEST SETUP"}
        </Text>
        <Heading
          level={1}
          style={{
            fontSize: "clamp(var(--font-size-3xl), 3.5vw, var(--font-size-5xl))",
            lineHeight: "var(--text-display-2-leading)",
            maxWidth: "16ch",
          }}
        >
          {dryRun ? "Get familiar with your setup." : "A few checks. Then you’re ready."}
        </Heading>
        <Text
          type="large"
          color="secondary"
          style={{ maxWidth: "40ch", fontWeight: "var(--font-weight-normal)" }}
        >
          {dryRun
            ? "Rehearse your exam-day setup. Nothing is submitted, and you won’t enter a contest."
            : "We’ll guide you through your device and camera checks before you enter the contest."}
        </Text>
        <Text color="secondary">Allow a few minutes. Some steps may need your permission.</Text>
        <Link href="/privacy">Read the privacy policy before setup</Link>
        <Text type="supporting" color="secondary" style={{ maxWidth: "48ch" }}>
          Keep this app open during setup. If you need to leave, use Exit setup so the app can
          restore your device settings.
        </Text>
      </VStack>
      <VStack gap={6} style={{ flex: "1 1 calc(var(--spacing-10) * 10)", minWidth: 0 }}>
        <VStack
          gap={0}
          as="ol"
          aria-label="What setup checks"
          style={{ listStyle: "none", margin: 0, padding: 0 }}
        >
          {[
            ["Your workspace", "Fullscreen, connected displays and keyboard setup."],
            ["Your device", "Restricted apps and device compatibility."],
            ["Your camera", "Camera access, face scan and presence check."],
            ["Audio & connection", "Microphone access and connection checks."],
          ].map(([title, detail], index) => (
            <HStack
              as="li"
              key={title}
              gap={4}
              align="start"
              style={{
                paddingBlock: "var(--spacing-5)",
                borderBottom: "var(--border-width) solid var(--color-border)",
              }}
            >
              <Text
                type="supporting"
                color="secondary"
                style={{
                  paddingTop: "var(--spacing-1)",
                  fontVariantNumeric: "tabular-nums",
                }}
              >
                0{index + 1}
              </Text>
              <VStack gap={1} style={{ minWidth: 0 }}>
                <Text weight="semibold">{title}</Text>
                <Text color="secondary">{detail}</Text>
              </VStack>
            </HStack>
          ))}
        </VStack>
        <Button
          type="button"
          variant="primary"
          size="lg"
          label="Begin setup"
          onClick={onBegin}
          style={{
            width: "100%",
            minHeight: "calc(var(--spacing-10) + var(--spacing-1))",
          }}
        />
        <Text type="supporting" color="secondary">
          {dryRun
            ? "A practice run helps you find issues before exam day."
            : "Your contest’s requirements determine whether you can continue."}
        </Text>
      </VStack>
    </HStack>
  );
}
