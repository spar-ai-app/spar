/* Runs a program with a fresh pseudo-terminal on stdin, stdout and stderr, and copies what it prints
 * to this program's stdout. test/ct6c.js uses it to check that the launcher refuses a terminal. */
#include <stdio.h>
#include <sys/wait.h>
#include <unistd.h>
#include <util.h>

int main(int argc, char **argv) {
  if (argc < 2) return 2;
  int master, slave;
  if (openpty(&master, &slave, NULL, NULL, NULL) != 0) return 3;
  pid_t child = fork();
  if (child == 0) {
    close(master);
    dup2(slave, 0); dup2(slave, 1); dup2(slave, 2);
    if (slave > 2) close(slave);
    execv(argv[1], argv + 1);
    _exit(127);
  }
  close(slave);
  char buf[4096];
  ssize_t n;
  while ((n = read(master, buf, sizeof buf)) > 0) fwrite(buf, 1, (size_t)n, stdout);
  int status = 0;
  waitpid(child, &status, 0);
  return WIFEXITED(status) ? WEXITSTATUS(status) : 128;
}
