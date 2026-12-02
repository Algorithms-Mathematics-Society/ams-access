const ASSISTANT_IMAGE_HOSTS = new Set(["en.cppreference.com", "www.boost.org", "json.nlohmann.me"]);

export function resolveAssistantImageURL(
  source: string,
  referenceURL: string | null,
  approvedImages: readonly string[] = []
): string | null {
  if (!referenceURL || !source.trim() || !approvedImages.includes(source)) return null;
  try {
    const reference = new URL(referenceURL);
    const image = new URL(source, reference);
    if (
      reference.protocol !== "https:" ||
      image.protocol !== "https:" ||
      image.origin !== reference.origin ||
      !ASSISTANT_IMAGE_HOSTS.has(image.hostname) ||
      (image.port !== "" && image.port !== "443") ||
      image.username ||
      image.password
    ) {
      return null;
    }
    return image.href;
  } catch {
    return null;
  }
}
