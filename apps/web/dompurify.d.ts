declare module "dompurify" {
  const DOMPurify: {
    sanitize(dirty: string, config?: unknown): string;
    addHook(entryPoint: "uponSanitizeElement", hook: (node: Node) => void): void;
    removeHook(entryPoint: "uponSanitizeElement", hook: (node: Node) => void): void;
  };

  export default DOMPurify;
}
