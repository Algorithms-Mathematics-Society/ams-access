// One place that turns the judge's memory figure (kilobytes) into text.
// ams-api stores max_memory_kb / memory_kb as a non-null integer defaulting
// to 0, so 0 (like null) means "not measured", not "used no memory".
// A real value under 1 MB reads "< 1 MB" rather than a rounded "0 MB".
export function memoryLabel(kb: number | null | undefined): string | null {
  if (typeof kb !== "number" || !Number.isFinite(kb) || kb <= 0) return null;
  if (kb < 1024) return "< 1 MB";
  return `${Math.round(kb / 1024)} MB`;
}
