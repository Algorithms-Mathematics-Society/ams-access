import { VStack, HStack } from "@astryxdesign/core/Stack";
import { Heading } from "@astryxdesign/core/Heading";
import { Text } from "@astryxdesign/core/Text";
import { Badge } from "@astryxdesign/core/Badge";
import { Banner } from "@astryxdesign/core/Banner";
import { Spinner } from "@astryxdesign/core/Spinner";
import type { TeamIntegrationSummary } from "@/lib/team-vote";
import { integrationStatus } from "@/lib/team-vote";
const PENDING = new Set(["queued", "pending", "running", "judging"]);
/** A verdict is a judgement: it carries a word as well as a colour. */
const verdict = (value: string | null, substituted = false) =>
  substituted ? (
    <Badge variant="warning" label="Substituted" />
  ) : value === "AC" ? (
    <Badge variant="success" label="Accepted" />
  ) : value ? (
    <Badge variant="error" label={value} />
  ) : (
    <Badge variant="info" label="Judging" />
  );

export function TeamIntegrationResult({ result }: { result: TeamIntegrationSummary | null }) {
  if (!result) return <Text type="supporting">Nothing integrated yet.</Text>;
  const detail = result.details;
  const pending = PENDING.has(result.status);
  return (
    <VStack gap={3}>
      <HStack gap={2} align="center" wrap="wrap">
        <Heading level={3} style={{ flex: "1 1 auto" }}>
          Revision {result.revision}
        </Heading>
        {pending && <Spinner size="sm" />}
        <Badge
          variant={
            pending
              ? "info"
              : result.verdict === "AC"
                ? "success"
                : result.status === "failed"
                  ? "error"
                  : "warning"
          }
          label={integrationStatus(result)}
        />
      </HStack>
      {pending ? null : !detail ? (
        <Banner
          status="warning"
          title="Part results did not come back, so a pass cannot be confirmed."
        />
      ) : (
        <>
          {detail.substitutions.map((sub, index) => (
            <Banner
              key={`${sub.label}-${index}`}
              status="warning"
              title={`Part ${sub.label} came from ${sub.reference ? "the setter" : "a stand-in"}`}
              description={
                // An unbroken reason must wrap inside the dialog, not run out of it.
                <Text color="inherit" style={{ overflowWrap: "anywhere" }}>
                  {`${sub.reason}. It scores nothing, and the team does not pass integration until every part is your own.`}
                </Text>
              }
            />
          ))}
          <VStack gap={0}>
            {detail.parts.map((part) => (
              <HStack
                key={part.label}
                gap={3}
                align="center"
                style={{
                  padding: "var(--spacing-2) var(--spacing-3)",
                  borderBottom: "1px solid var(--color-border)",
                }}
              >
                <Text style={{ flex: "1 1 auto" }}>Part {part.label}</Text>
                {part.passed_count !== null && part.total_count !== null && (
                  <Text
                    type="supporting"
                    style={{ fontVariantNumeric: "tabular-nums", flexShrink: 0 }}
                  >
                    {part.passed_count}/{part.total_count}
                  </Text>
                )}
                {verdict(part.verdict, part.substituted)}
              </HStack>
            ))}
          </VStack>
          <HStack gap={3} align="center" wrap="wrap">
            <Text style={{ flex: "1 1 auto" }}>Integration suite</Text>
            {detail.passed_count !== null && detail.total_count !== null && (
              <Text type="supporting" style={{ fontVariantNumeric: "tabular-nums" }}>
                {detail.passed_count}/{detail.total_count} checks
              </Text>
            )}
            {detail.substitutions.length ? (
              <Badge variant="warning" label="No credit while a part is substituted" />
            ) : (
              verdict(detail.integration_verdict)
            )}
          </HStack>
          {detail.project_failure ? (
            <Banner
              status="error"
              title="The project fails as a whole; no single part is named as the cause."
            />
          ) : (
            detail.failing_parts.length > 0 && (
              <Text type="supporting">Look at part {detail.failing_parts.join(", ")}.</Text>
            )
          )}
        </>
      )}
    </VStack>
  );
}
