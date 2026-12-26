/* Loaded into the page's process. Six things, all without changing what WebKit does:
   - each access fault is written down before WebKit makes "Out of bounds memory access" of it
   - so is the place where WebKit gives up by itself (SIGTRAP, SIGILL, SIGABRT)
   - the signals with which WebKit stops a thread are counted (they are what a compiler thread sends)
   - so are those of them that came inside the two instructions `mov rsp, rbp; sub rsp, X`, with
     which the interpreters of WebKitGTK before 2.52 take their stack back after a call. In
     between, the stack pointer is above the variables of the function that runs, and the kernel
     writes the frame of the signal over them (all but the 128 bytes next to rbp). A signal after
     `mov rsp, rbp` and before anything else than these two is counted by itself: another version
     of WebKit could write the step in another way
   - PROD=<microseconds> sends the main thread a harmless signal of our own that often. Its handler
     fills what lies under the stack pointer, so whoever still reads there gets rubbish
   - a page that stands still says where, when it is asked with SIGRTMIN+8 */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/syscall.h>
#include <sys/uio.h>
#include <time.h>
#include <ucontext.h>
#include <unistd.h>

struct counts { long stops, stops_of_main, prods, faults, inside, where[2 * 16], others, other[2 * 16]; };
static struct counts none, *counts = &none;
static struct sigaction segv, bus, stop;
static int (*real)(int, const struct sigaction *, struct sigaction *);

static int in_page(void) { return !strcmp(program_invocation_short_name, "WebKitWebProcess"); }

static int bytes(char *line, int n, const char *what, unsigned long at, int size) {
  unsigned char b[256];
  struct iovec to = {b, size}, from = {(void *)at, size};
  ssize_t got = process_vm_readv(getpid(), &to, 1, &from, 1, 0);
  n += sprintf(line + n, "FAULT %s %lx:", what, at);
  for (int i = 0; i < got; i++) n += sprintf(line + n, "%02x", b[i]);
  line[n++] = '\n';
  return n;
}

static void write_down(const char *why, void *address, ucontext_t *u) {
  static const char *const names[] = {"r8", "r9", "r10", "r11", "r12", "r13", "r14", "r15", "rdi",
                                      "rsi", "rbp", "rbx", "rdx", "rax", "rcx", "rsp", "rip"};
  static __thread char line[8000];
  int n = sprintf(line, "\nFAULT %s address %p thread %ld of %d\nFAULT", why, address,
                  syscall(SYS_gettid), getpid());
  for (int k = 0; k < 17; k++)
    n += sprintf(line + n, " %s=%llx", names[k], (unsigned long long)u->uc_mcontext.gregs[k]);
  line[n++] = '\n';
  unsigned long ip = u->uc_mcontext.gregs[REG_RIP];
  n = bytes(line, n, "code", ip - 160, 192);
  unsigned long base = u->uc_mcontext.gregs[REG_RBP];
  for (int k = 0; k < 4; k++) n = bytes(line, n, "frame", base - 768 + k * 256, 256);
  Dl_info d;
  if (dladdr((void *)ip, &d))
    n += sprintf(line + n, "FAULT in %s+%lx %s\n", d.dli_fname, ip - (unsigned long)d.dli_fbase,
                 d.dli_sname ? d.dli_sname : "");
  /* Who called: whatever on the stack points into a library. Some of it is old. */
  unsigned long stack[256];
  struct iovec to = {stack, sizeof stack}, from = {(void *)u->uc_mcontext.gregs[REG_RSP], sizeof stack};
  long got = process_vm_readv(getpid(), &to, 1, &from, 1, 0) / (long)sizeof *stack;
  for (int k = 0, found = 0; k < got && found < 16; k++)
    if (stack[k] >> 40 && dladdr((void *)stack[k], &d) && d.dli_fname && strstr(d.dli_fname, "javascriptcore")) {
      n += sprintf(line + n, "FAULT called from +%lx %.80s\n", stack[k] - (unsigned long)d.dli_fbase,
                   d.dli_sname ? d.dli_sname : "");
      found++;
    }
  if (write(2, line, n) < 0) return;
}

static void hand_on(struct sigaction *to, int s, siginfo_t *info, void *context) {
  if (to->sa_flags & SA_SIGINFO) to->sa_sigaction(s, info, context);
  else if (to->sa_handler == SIG_DFL) signal(s, SIG_DFL);
  else if (to->sa_handler != SIG_IGN) to->sa_handler(s);
}

static void faulted(int s, siginfo_t *info, void *context) {
  if (__sync_fetch_and_add(&counts->faults, 1) < 20)
    write_down(s == SIGSEGV ? "SIGSEGV" : "SIGBUS", info->si_addr, context);
  hand_on(s == SIGSEGV ? &segv : &bus, s, info, context);
}

/* WebKit ends itself when it finds something impossible, and that is no access fault. */
static void gave_up(int s, siginfo_t *info, void *context) {
  write_down(s == SIGTRAP ? "SIGTRAP" : s == SIGILL ? "SIGILL" : s == SIGABRT ? "SIGABRT" : "SIGFPE", info->si_addr,
             context);
  signal(s, SIG_DFL);
  syscall(SYS_tgkill, getpid(), syscall(SYS_gettid), s);
}

static void look_inside(ucontext_t *u) {
  unsigned long ip = u->uc_mcontext.gregs[REG_RIP], bp = u->uc_mcontext.gregs[REG_RBP];
  if ((unsigned long)u->uc_mcontext.gregs[REG_RSP] != bp || bp - ip < 4096) return;
  const unsigned char *code = (const unsigned char *)ip;
  if (memcmp(code - 3, "\x48\x89\xec", 3) && memcmp(code - 3, "\x48\x8b\xe5", 3)) return;
  if (code[0] == 0x5d) return; /* pop rbp: the function is over */
  if ((code[0] != 0x48 && code[0] != 0x4c) || code[1] != 0x29 || (code[2] != 0xd4 && code[2] != 0xc4)) {
    long n = __sync_fetch_and_add(&counts->others, 1) % 16;
    counts->other[2 * n] = ip;
    memcpy(&counts->other[2 * n + 1], code, 8);
    return;
  }
  long n = __sync_fetch_and_add(&counts->inside, 1) % 16;
  counts->where[2 * n] = ip;
  counts->where[2 * n + 1] = bp;
}

static void stopped(int s, siginfo_t *info, void *context) {
  __sync_fetch_and_add(&counts->stops, 1);
  if (syscall(SYS_gettid) == getpid()) __sync_fetch_and_add(&counts->stops_of_main, 1);
  look_inside(context);
  hand_on(&stop, s, info, context);
}

static void prodded(int s, siginfo_t *info, void *context) {
  volatile unsigned long rubbish[1500];
  for (int i = 0; i < 1500; i++) rubbish[i] = 0x5a5a5a5a5a5a5a5aul;
  counts->prods += rubbish[0] != 0;
  look_inside(context);
}

static void asked(int s, siginfo_t *info, void *context) { write_down("standing at", 0, context); }

int sigaction(int s, const struct sigaction *new, struct sigaction *old) {
  if (!real) real = dlsym(RTLD_NEXT, "sigaction");
  struct sigaction *theirs = s == SIGSEGV ? &segv : s == SIGBUS ? &bus : s == SIGUSR1 ? &stop : 0;
  if (!theirs || !in_page()) return real(s, new, old);
  struct sigaction before = *theirs;
  if (new) {
    *theirs = *new;
    struct sigaction ours = *new;
    ours.sa_sigaction = s == SIGUSR1 ? stopped : faulted;
    ours.sa_flags |= SA_SIGINFO;
    int bad = real(s, &ours, 0);
    if (bad) return bad;
  }
  if (old) *old = before;
  return 0;
}

__attribute__((constructor)) static void start(void) {
  if (!in_page()) return;
  if (!real) real = dlsym(RTLD_NEXT, "sigaction");
  int file = open("/tmp/counts", O_RDWR | O_CREAT, 0600);
  if (file >= 0 && !ftruncate(file, sizeof *counts)) {
    void *at = mmap(0, sizeof *counts, PROT_READ | PROT_WRITE, MAP_SHARED, file, 0);
    if (at != MAP_FAILED) counts = at;
  }
  struct sigaction ask = {.sa_sigaction = asked, .sa_flags = SA_SIGINFO | SA_RESTART};
  real(SIGRTMIN + 8, &ask, 0);
  struct sigaction last = {.sa_sigaction = gave_up, .sa_flags = SA_SIGINFO};
  for (const int *s = (const int[]){SIGTRAP, SIGILL, SIGABRT, SIGFPE, 0}; *s; s++) real(*s, &last, 0);
  long every = atol(getenv("PROD") ?: "0");
  if (every <= 0) return;
  struct sigaction prod = {.sa_sigaction = prodded, .sa_flags = SA_SIGINFO | SA_RESTART};
  real(SIGRTMIN + 7, &prod, 0);
  struct sigevent event = {.sigev_notify = SIGEV_THREAD_ID, .sigev_signo = SIGRTMIN + 7};
  event._sigev_un._tid = getpid();
  timer_t timer;
  struct itimerspec when = {{every / 1000000, every % 1000000 * 1000}, {2, 0}};
  if (timer_create(CLOCK_MONOTONIC, &event, &timer) || timer_settime(timer, 0, &when, 0))
    dprintf(2, "FAULT no timer\n");
}
