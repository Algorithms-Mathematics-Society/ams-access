/* Says how a process of the app or of its page ended.
 *
 * The lab keeps no core dumps, and a fault in the web engine says nothing by itself:
 * the page is simply gone. /etc/ld.so.preload loads this into every program of the
 * lab; it does something only in the app and in WebKit's processes. What it writes
 * goes to the log of the app (tauri-driver.log): signal, registers, and the libraries
 * and places of the thread that failed. While e2e/hunt.py runs there is a folder
 * FOLDER, and then the process also waits there for a debugger to look at it. */
#define _GNU_SOURCE
#include <errno.h>
#include <execinfo.h>
#include <fcntl.h>
#include <signal.h>
#include <stdio.h>
#include <string.h>
#include <sys/syscall.h>
#include <time.h>
#include <ucontext.h>
#include <unistd.h>

#define FOLDER "/run/lab-faults"
#define LONGEST_WAIT 900

static const int FAULTS[] = {SIGSEGV, SIGBUS, SIGILL, SIGTRAP, SIGABRT, SIGFPE, SIGSYS};
static int told;

static void copy_maps(int to) {
  char part[4096];
  int from = open("/proc/self/maps", O_RDONLY);
  for (ssize_t n; from >= 0 && (n = read(from, part, sizeof part)) > 0;)
    if (write(to, part, n) < 0) break;
  close(from);
}

static void describe(int to, const char *how, int number, siginfo_t *info, ucontext_t *context) {
  void *places[64];
  char line[1024];
  struct timespec now;
  clock_gettime(CLOCK_REALTIME, &now);
  int length = snprintf(line, sizeof line,
                        "\nLAB FAULT: %s, process %d, thread %ld, %s %d at %ld.%03ld\n",
                        program_invocation_short_name, getpid(), syscall(SYS_gettid), how, number,
                        (long)now.tv_sec, now.tv_nsec / 1000000);
  if (info && length < (int)sizeof line)
    length += snprintf(line + length, sizeof line - length, "code %d, address %p, sent by process %d\n",
                       info->si_code, info->si_addr, info->si_code <= 0 ? info->si_pid : 0);
#ifdef __x86_64__
  static const char *const NAMES[] = {"r8",  "r9",  "r10", "r11", "r12", "r13", "r14", "r15", "rdi",
                                      "rsi", "rbp", "rbx", "rdx", "rax", "rcx", "rsp", "rip"};
  for (int i = 0; context && i < 17 && length < (int)sizeof line; i++)
    length += snprintf(line + length, sizeof line - length, "%s=%llx ", NAMES[i],
                       (unsigned long long)context->uc_mcontext.gregs[i]);
#endif
  if (length >= (int)sizeof line) length = sizeof line - 1;
  line[length++] = '\n';
  if (write(to, line, length) > 0) backtrace_symbols_fd(places, backtrace(places, 64), to);
}

static void fault(int number, siginfo_t *info, void *context) {
  if (__sync_lock_test_and_set(&told, 1))
    for (;;) sleep(60); /* Another thread, while the first one is looked at. */
  describe(STDERR_FILENO, "signal", number, info, context);
  char name[64], done[64];
  snprintf(name, sizeof name, FOLDER "/%d", getpid());
  snprintf(done, sizeof done, FOLDER "/%d.done", getpid());
  int file = open(name, O_CREAT | O_WRONLY | O_EXCL, 0644);
  if (file >= 0) {
    describe(file, "signal", number, info, context);
    copy_maps(file);
    if (write(file, "END\n", 4) > 0)
      for (int i = 0; i < LONGEST_WAIT && access(done, F_OK); i++) sleep(1);
    close(file);
  }
  signal(number, SIG_DFL);
  raise(number);
}

/* Not a fault, but it ends the process just the same: who did it? */
static void asked_to_stop(int number, siginfo_t *info, void *context) {
  if (!__sync_lock_test_and_set(&told, 1)) describe(STDERR_FILENO, "signal", number, info, context);
  signal(number, SIG_DFL);
  raise(number);
}

static int is_ours(void) {
  const char *name = program_invocation_short_name;
  return !strncmp(name, "WebKit", 6) || !strcmp(name, "ams-access");
}

/* The normal end too, so that a page which leaves by itself can be told apart. */
void _exit(int status) {
  if (is_ours() && !__sync_lock_test_and_set(&told, 1))
    describe(STDERR_FILENO, "leaves by itself with status", status, NULL, NULL);
  for (;;) syscall(SYS_exit_group, status);
}

__attribute__((destructor)) static void leaving(void) {
  if (is_ours() && !__sync_lock_test_and_set(&told, 1))
    describe(STDERR_FILENO, "leaves by itself with exit, handlers", 0, NULL, NULL);
}

__attribute__((constructor)) static void listen_for_faults(void) {
  if (!is_ours()) return;
  /* The first call loads a library, which must not happen in the handler. */
  void *place;
  backtrace(&place, 1);
  /* WebKit has handlers of its own and calls these for what is not its own. */
  struct sigaction action = {.sa_sigaction = fault, .sa_flags = SA_SIGINFO | SA_ONSTACK};
  for (unsigned i = 0; i < sizeof FAULTS / sizeof *FAULTS; i++) sigaction(FAULTS[i], &action, NULL);
  action.sa_sigaction = asked_to_stop;
  sigaction(SIGTERM, &action, NULL);
}
