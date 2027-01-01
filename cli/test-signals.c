#define _GNU_SOURCE
#include <assert.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <sys/signalfd.h>
#include <sys/wait.h>
#include <unistd.h>

int __real_signalfd(int, const sigset_t *, int);
int __real_poll(struct pollfd *, nfds_t, int);
int __real_pthread_sigmask(int, const sigset_t *, sigset_t *);
static int attempts, waits, first_fd, preblocked = 1;

static void unexpected(int sig) { _exit(100 + sig); }

static void check_state(int active) {
	sigset_t mask;
	assert(!sigprocmask(SIG_BLOCK, NULL, &mask));
	assert(sigismember(&mask, SIGINT) == active);
	assert(sigismember(&mask, SIGTERM) == (active || preblocked));
	assert(sigismember(&mask, SIGUSR1));
	struct sigaction action;
	assert(!sigaction(SIGINT, NULL, &action) && action.sa_handler == unexpected);
	assert(!sigaction(SIGTERM, NULL, &action) && action.sa_handler == unexpected);
}

__attribute__((constructor)) static void setup(void) {
	sigset_t mask;
	sigemptyset(&mask);
	sigaddset(&mask, SIGTERM);
	sigaddset(&mask, SIGUSR1);
	assert(!sigprocmask(SIG_SETMASK, &mask, NULL));
	signal(SIGINT, unexpected);
	signal(SIGTERM, unexpected);
	first_fd = openat(AT_FDCWD, "/dev/null", O_RDONLY);
	assert(first_fd >= 0 && !close(first_fd));
}

int __wrap_pthread_sigmask(int how, const sigset_t *set, sigset_t *old) {
	if (how == SIG_BLOCK && sigismember(set, SIGINT)) {
		check_state(0);
		if (attempts == 4) {
			sigset_t term;
			sigemptyset(&term);
			sigaddset(&term, SIGTERM);
			assert(!sigprocmask(SIG_UNBLOCK, &term, NULL));
			preblocked = 0;
		}
	}
	return __real_pthread_sigmask(how, set, old);
}

int __wrap_signalfd(int fd, const sigset_t *mask, int flags) {
	check_state(1);
	if (!attempts++) { errno = EMFILE; return -1; }
	int result = __real_signalfd(fd, mask, flags);
	assert(result == first_fd);
	assert(fcntl(result, F_GETFL) & O_NONBLOCK);
	assert(fcntl(result, F_GETFD) & FD_CLOEXEC);
	return result;
}

int __wrap_open(const char *path, int flags, ...) {
	int p[2];
	assert(!pipe2(p, O_NONBLOCK | O_CLOEXEC));
	assert(write(p[1], "A", 1) == 1 && !close(p[1]));
	return p[0];
}

int __wrap_flock(int fd, int op) { return 0; }

int __wrap_poll(struct pollfd *fds, nfds_t n, int timeout) {
	check_state(1);
	assert(n == 1 && timeout == 2000 && fds[0].fd == first_fd);
	int sig = waits++ % 2 ? SIGTERM : SIGINT;
	pid_t parent = getpid(), child = fork();
	assert(child >= 0);
	if (!child) {
		usleep(10000);
		_exit(kill(parent, sig) != 0);
	}
	int rc = __real_poll(fds, n, timeout);
	int status;
	assert(waitpid(child, &status, 0) == child && !status);
	assert(rc == 1);
	return rc;
}

__attribute__((destructor)) static void verify(void) {
	assert(attempts == 13 && waits == 8);
	check_state(0);
	assert(fcntl(first_fd, F_GETFD) == -1 && errno == EBADF);
}
