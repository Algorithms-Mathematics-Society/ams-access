import { ListItem } from "@astryxdesign/core/List";
import { VStack } from "@astryxdesign/core/Stack";
import { Heading, Text } from "@astryxdesign/core/Text";
import { NamedList } from "@/components/NamedList";

const preparationSteps = [
  {
    title: "Sign in with your details",
    description: "Your organizer provides the login ID and password for your contest.",
  },
  {
    title: "Check your setup",
    description: "Review camera, microphone and device readiness from your workspace.",
  },
  {
    title: "Open your assigned contest",
    description: "Review its schedule and complete the required checks before entering.",
  },
];

const emailStep = {
  title: "Sign in with your email",
  description: "Use the address you registered with. We’ll send you a one-time code.",
};

export function BrandPane({ emailFirst = false }: { emailFirst?: boolean }) {
  const steps = emailFirst ? [emailStep, ...preparationSteps.slice(1)] : preparationSteps;
  return (
    <VStack
      as="aside"
      aria-labelledby="login-preparation-heading"
      data-login-preparation
      gap={6}
      style={{
        flex: "1 1 calc(var(--spacing-10) * 10)",
        minWidth: 0,
      }}
    >
      <VStack
        gap={6}
        style={{ width: "100%", maxWidth: "calc(var(--spacing-10) * 10)", marginInline: "auto" }}
      >
        <VStack gap={2}>
          <Heading level={2} id="login-preparation-heading">
            Before your contest
          </Heading>
        </VStack>
        <NamedList
          hasDividers
          density="spacious"
          listStyle="decimal"
          name="Getting ready for your contest"
        >
          {steps.map((step) => (
            <ListItem
              key={step.title}
              label={step.title}
              description={<Text type="supporting">{step.description}</Text>}
              style={{ paddingInline: 0 }}
            />
          ))}
        </NamedList>
        <Text type="supporting">
          This is a proctored exam workspace. Your contest will guide you through its required
          setup.
        </Text>
      </VStack>
    </VStack>
  );
}
