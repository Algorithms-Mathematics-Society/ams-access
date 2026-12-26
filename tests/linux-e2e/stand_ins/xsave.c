/* Where this processor puts the parts of its state when a signal interrupts a program.
 *
 * The kernel writes them below the stack of the program, but not the holes between
 * them. So this decides which values of the web engine a signal can overwrite
 * (WebKit bug 308691): the same page dies on one computer and never on another. */
#include <cpuid.h>
#include <stdio.h>

int main(void) {
  static const char *const NAMES[] = {[2] = "AVX", "MPX", "MPX", "AVX-512", "AVX-512", "AVX-512", [9] = "PKRU"};
  unsigned a, b, c, d;
  __cpuid_count(0xd, 0, a, b, c, d);
  printf("state of the processor in a signal: %u bytes", b);
  for (unsigned part = 2; part < 32; part++) {
    unsigned size, offset, x, y;
    if (!(a >> part & 1)) continue;
    __cpuid_count(0xd, part, size, offset, x, y);
    printf(", %s (part %u) %u to %u", part < 10 && NAMES[part] ? NAMES[part] : "other", part, offset,
           offset + size);
  }
  puts("");
  return 0;
}
