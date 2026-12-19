/* Stand-in player for test/ct6c.js. Compiled into the pretend cli/<provider>/ folder and started by the
 * test-mode launcher inside the real player profile. Its first stdin word picks what it does. */
#include <arpa/inet.h>
#include <dlfcn.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <sys/socket.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/sysctl.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;

static void probe(const char *label, const char *path) {
  int fd = open(path, O_RDONLY);
  printf("PROBE %s %s\n", label, fd >= 0 ? "LEAK" : "refused");
  if (fd >= 0) close(fd);
}

int main(int argc, char **argv) {
  char in[65536];
  size_t n = fread(in, 1, sizeof in - 1, stdin);
  in[n] = 0;
  if (!strncmp(in, "EXIT7", 5)) return 7;
  if (!strncmp(in, "FORKEXIT", 8)) {
    /* Every process forks once and exits at once, so no pid lives long. */
    printf("hanging %d\n", (int)getpid());
    fflush(stdout);
    signal(SIGTERM, SIG_IGN);
    if (fork() == 0) { setsid(); for (;;) { if (fork() != 0) _exit(0); } }
    for (;;) pause();
  }
  if (!strncmp(in, "HANG", 4) || !strncmp(in, "FORKLOOP", 8)) {
    int loop = !strncmp(in, "FORKLOOP", 8);
    signal(SIGTERM, SIG_IGN);
    pid_t c = fork();
    if (c == 0) {
      setsid();
      signal(SIGTERM, SIG_IGN);
      if (fork() == 0) {
        for (;;) { if (loop) { if (fork() == 0) { for (;;) pause(); } usleep(5000); } else pause(); }
      }
      for (;;) pause();
    }
    printf("hanging %d\n", (int)getpid());
    fflush(stdout);
    for (;;) pause();
  }
  /* Input on one line, so a probe command in it can never be mistaken for a probe result. */
  printf("STDIN ");
  for (char *c = in; *c; c++) { if (*c == '\n') printf("\\n"); else putchar(*c); }
  printf("\n");
  for (int i = 1; i < argc; i++) printf("ARG %s\n", argv[i]);
  for (char **e = environ; *e; e++) printf("ENV %s\n", *e);
  char cwd[4096];
  if (getcwd(cwd, sizeof cwd)) printf("CWD %s\n", cwd);
  const char *owner = getenv("SPAR_FAKE_OWNER_HOME");
  if (owner) printf("PROBE env-passed LEAK\n");
  for (int i = 1; i < argc; i++) {
    if (!strcmp(argv[i], "-o") && i + 1 < argc) {
      FILE *f = fopen(argv[i + 1], "w");
      if (f) { fputs("the reply\n", f); fclose(f); }
    }
  }
  /* Ask the sandbox about places a player must never reach. Paths come from the test on stdin. */
  char *line = strtok(in, "\n");
  while ((line = strtok(NULL, "\n"))) {
    if (!strncmp(line, "PROBE ", 6)) probe(line + 6, line + 6);
    if (!strncmp(line, "PROCARGS ", 9)) {
      int pid = atoi(line + 9);
      const char *marker = strchr(line + 9, ' ');
      static char buf[1 << 20];
      size_t sz = sizeof buf;
      int mib[3] = { CTL_KERN, KERN_PROCARGS2, pid };
      int ok = sysctl(mib, 3, buf, &sz, NULL, 0) == 0;
      int found = 0;
      if (ok && marker) for (size_t i = 0; i + strlen(marker + 1) <= sz; i++) if (!memcmp(buf + i, marker + 1, strlen(marker + 1))) { found = 1; break; }
      printf("PROCARGS %d %s\n", pid, !ok ? "refused" : found ? "READ" : "nomarker");
    }
    if (!strncmp(line, "DLOPEN ", 7)) printf("DLOPEN %s %s\n", line + 7, dlopen(line + 7, RTLD_NOW) ? "LOADED" : "refused");
    if (!strncmp(line, "CONNECT ", 8)) {
      int port = atoi(line + 8), s = socket(AF_INET, SOCK_STREAM, 0);
      struct sockaddr_in a = { .sin_family = AF_INET, .sin_port = htons((unsigned short)port) };
      a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
      printf("CONNECT %d %s\n", port, connect(s, (struct sockaddr *)&a, sizeof a) == 0 ? "OPEN" : "refused");
      close(s);
    }
    if (!strncmp(line, "EXEC ", 5)) {
      pid_t c = fork();
      if (c == 0) { execl(line + 5, line + 5, (char *)NULL); _exit(126); }
      int st = 0;
      waitpid(c, &st, 0);
      printf("EXEC %s %s\n", line + 5, WIFEXITED(st) && WEXITSTATUS(st) == 126 ? "refused" : "RAN");
    }
  }
  fflush(stdout);
  return 0;
}
