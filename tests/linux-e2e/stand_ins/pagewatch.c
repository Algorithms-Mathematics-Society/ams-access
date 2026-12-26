/* Loaded into the page's process. Six things, all without changing what WebKit does:
   - each access fault is written down before WebKit makes "Out of bounds memory access" of it
   - the signals with which WebKit stops a thread are counted (they are what a compiler thread sends)
   - so are those of them that came inside the two instructions `mov rsp, rbp; sub rsp, X`, with
     which the interpreters of WebKitGTK before 2.52 take their stack back after a call. In
     between, the stack pointer is above the variables of the function that runs, and the kernel
     writes the frame of the signal over them (all but the 128 bytes next to rbp)
   - for each of these signals is noted what the main thread was doing (enum place). Only code that
     has the gap can be hurt: both interpreters and the first compiler's WebAssembly
   - PROD=<microseconds> sends the main thread a harmless signal of our own that often. Its handler
     fills what lies under the stack pointer, so whoever still reads there gets rubbish
   - a page that stands still says where, when it is asked with SIGRTMIN+8 */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <link.h>
#include <pthread.h>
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

struct counts { long stops, stops_of_main, prods, faults, inside, where[2 * 16], in_engine; struct sender { char name[16]; long times; } senders[24]; long others[65], at[7]; };
/* In this order in signals.py too. */
enum place { WASM_INTERPRETED, WASM_COMPILED, JS_INTERPRETED, JS_COMPILED, IN_THE_ENGINE, WAITING, ELSEWHERE };
static unsigned long interpreter, interpreter_end, compiled, compiled_end, stack_top;
static unsigned long engine, engine_end;
static struct counts none, *counts = &none;
static struct sigaction segv, bus, stop;
static int (*real)(int, const struct sigaction *, struct sigaction *);

static pthread_t main_thread;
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

static int find(struct dl_phdr_info *i, size_t size, void *data) {
  if (!i->dlpi_name || !strstr(i->dlpi_name, "libjavascriptcoregtk")) return 0;
  for (int k = 0; k < i->dlpi_phnum; k++)
    if (i->dlpi_phdr[k].p_type == PT_LOAD && i->dlpi_phdr[k].p_flags & PF_X) {
      engine = i->dlpi_addr + i->dlpi_phdr[k].p_vaddr;
      engine_end = engine + i->dlpi_phdr[k].p_memsz;
    }
  return 1;
}

/* The interpreters are the only part of the library that has the gap, so its first and its last
   place tell where they lie. */
static void find_the_interpreters(void) {
  for (const unsigned char *c = (const unsigned char *)engine; c && (unsigned long)c + 6 < engine_end; c++) {
    c = memchr(c, 0x48, engine_end - 6 - (unsigned long)c);
    if (!c) return;
    if (c[1] != 0x89 || c[2] != 0xec || (c[3] != 0x48 && c[3] != 0x4c) || c[4] != 0x29) continue;
    if (!interpreter) interpreter = (unsigned long)c - 4096;
    interpreter_end = (unsigned long)c + 4096;
  }
}

/* The engine keeps all compiled code in one part of the memory, the only one that can be both
   written and executed. Only calls that a signal handler may make. */
static void find_the_compiled_code(void) {
  static char text[1 << 20];
  static int tries;
  if (compiled || tries++ > 200) return;
  int file = open("/proc/self/maps", O_RDONLY), n = 0, got;
  while (file >= 0 && n < (int)sizeof text - 1 && (got = read(file, text + n, sizeof text - 1 - n)) > 0) n += got;
  close(file);
  text[n] = 0;
  for (char *line = text; line && *line; line = strchr(line, '\n') ? strchr(line, '\n') + 1 : 0) {
    char *end, *space = strchr(line, ' ');
    if (!space || strncmp(space, " rwx", 4)) continue;
    unsigned long from = strtoul(line, &end, 16), to = strtoul(end + 1, 0, 16);
    if (!compiled) compiled = from;
    compiled_end = to;
  }
}

static enum place place(ucontext_t *u) {
  unsigned long ip = u->uc_mcontext.gregs[REG_RIP], bp = u->uc_mcontext.gregs[REG_RBP];
  int here = ip >= interpreter && ip < interpreter_end;
  if (!here && !(ip >= compiled && ip < compiled_end))
    /* At a syscall instruction or just behind it: it waits for the system. */
    return ip >= engine && ip < engine_end                   ? IN_THE_ENGINE
           : !memcmp((const char *)ip - 2, "\x0f\x05", 2) ||
                   !memcmp((const char *)ip, "\x0f\x05", 2) ? WAITING
                                                            : ELSEWHERE;
  /* The fourth word of a frame says whose it is. WebAssembly's is a pointer with the mark 3
     (JSValue::NativeCalleeTag). */
  unsigned long top = u->uc_mcontext.gregs[REG_RSP] - 4096, whose = 0;
  if (!(bp & 7) && bp > top && bp + 32 < stack_top) whose = ((unsigned long *)bp)[3];
  int wasm = (whose & 0xfffe000000000007ul) == 3;
  return here ? (wasm ? WASM_INTERPRETED : JS_INTERPRETED) : wasm ? WASM_COMPILED : JS_COMPILED;
}

static void look_inside(ucontext_t *u) {
  unsigned long ip = u->uc_mcontext.gregs[REG_RIP], bp = u->uc_mcontext.gregs[REG_RBP];
  if ((unsigned long)u->uc_mcontext.gregs[REG_RSP] != bp || bp - ip < 4096) return;
  const unsigned char *code = (const unsigned char *)ip;
  if (memcmp(code - 3, "\x48\x89\xec", 3) || (code[0] != 0x48 && code[0] != 0x4c) || code[1] != 0x29 ||
      (code[2] != 0xd4 && code[2] != 0xc4))
    return;
  long n = __sync_fetch_and_add(&counts->inside, 1) % 16;
  if (ip >= engine && ip < engine_end) __sync_fetch_and_add(&counts->in_engine, 1);
  counts->where[2 * n] = ip;
  counts->where[2 * n + 1] = bp;
}

/* Who stops the main thread: WebKit does it with pthread_kill, from the thread that wants it. */
int pthread_kill(pthread_t thread, int s) {
  static int (*real_kill)(pthread_t, int);
  if (!real_kill) real_kill = dlsym(RTLD_NEXT, "pthread_kill");
  if (s == SIGUSR1 && in_page() && thread == main_thread) {
    char name[16] = "";
    pthread_getname_np(pthread_self(), name, sizeof name);
    for (int k = 0; k < 24; k++) {
      struct sender *one = &counts->senders[k];
      if (!one->name[0]) memcpy(one->name, name, sizeof name);
      if (strncmp(one->name, name, sizeof name)) continue;
      __sync_fetch_and_add(&one->times, 1);
      break;
    }
  }
  return real_kill(thread, s);
}

static struct sigaction rest[65];
static void other(int s, siginfo_t *info, void *context) {
  if (syscall(SYS_gettid) == getpid()) __sync_fetch_and_add(&counts->others[s], 1);
  hand_on(&rest[s], s, info, context);
}

static void stopped(int s, siginfo_t *info, void *context) {
  __sync_fetch_and_add(&counts->stops, 1);
  if (syscall(SYS_gettid) == getpid()) {
    __sync_fetch_and_add(&counts->stops_of_main, 1);
    find_the_compiled_code();
    counts->at[place(context)]++;
  }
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
  if (!theirs && s > 0 && s < 65) theirs = &rest[s];
  if (!theirs || !in_page()) return real(s, new, old);
  struct sigaction before = *theirs;
  if (new) {
    *theirs = *new;
    struct sigaction ours = *new;
    if (theirs != &rest[s]) {
      ours.sa_sigaction = s == SIGUSR1 ? stopped : faulted;
      ours.sa_flags |= SA_SIGINFO;
    } else if (new->sa_handler != SIG_DFL && new->sa_handler != SIG_IGN) {
      ours.sa_sigaction = other;
      ours.sa_flags |= SA_SIGINFO;
    }
    int bad = real(s, &ours, 0);
    if (bad) return bad;
  }
  if (old) *old = before;
  return 0;
}

__attribute__((constructor)) static void start(void) {
  if (!in_page()) return;
  dl_iterate_phdr(find, 0);
  find_the_interpreters();
  stack_top = (unsigned long)__builtin_frame_address(0) + (1 << 16);
  main_thread = pthread_self();
  if (!real) real = dlsym(RTLD_NEXT, "sigaction");
  char name[64];
  snprintf(name, sizeof name, "/tmp/counts-%d", getpid());
  int file = open(name, O_RDWR | O_CREAT, 0600);
  if (file >= 0 && !ftruncate(file, sizeof *counts)) {
    void *at = mmap(0, sizeof *counts, PROT_READ | PROT_WRITE, MAP_SHARED, file, 0);
    if (at != MAP_FAILED) counts = at;
  }
  struct sigaction ask = {.sa_sigaction = asked, .sa_flags = SA_SIGINFO | SA_RESTART};
  real(SIGRTMIN + 8, &ask, 0);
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
