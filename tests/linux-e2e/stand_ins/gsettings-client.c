/* What the app starts as `gsettings` when the lab runs gsettings-server. */
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

int
main (int argc, char **argv)
{
  struct sockaddr_un address = { AF_UNIX, "/run/user/1000/gsettings-server" };
  char text[65536];
  size_t used = 0;
  int server = socket (AF_UNIX, SOCK_STREAM, 0);

  for (int i = 1; i < argc; i++)
    used += snprintf (text + used, sizeof text - used, i > 1 ? "\n%s" : "%s", argv[i]);
  if (connect (server, (struct sockaddr *) &address, sizeof address) || write (server, text, used) < 0)
    return 2;
  int failed = 1;
  for (ssize_t part, first = 1; (part = read (server, text, sizeof text)) > 0; first = 0) {
    if (first)
      failed = text[0] != '0';
    if (write (1, text + first, part - first) < 0)
      return 2;
  }
  return failed;
}
