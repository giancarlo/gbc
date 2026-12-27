#define _GNU_SOURCE
#include <assert.h>
#include <dirent.h>
#include <fcntl.h>
#include <stdlib.h>
#include <unistd.h>

int cycle(void), manual(void), cancel(void), failure(void);
void *__real_calloc(size_t, size_t);
void __real_free(void *);
int __real_pipe2(int *, int);
int __real_close(int);

static int live, allocations, fail_at, pipe_error, close_error;
static int opens, closed, reader, writer, replacement;

void *__wrap_calloc(size_t count, size_t size) {
	if (++allocations == fail_at) return NULL;
	void *object = __real_calloc(count, size);
	assert(object);
	live++;
	return object;
}

void __wrap_free(void *object) {
	assert(object && live > 0);
	live--;
	__real_free(object);
}

int __wrap_pipe2(int *fds, int flags) {
	assert(live == 3 && allocations == 3 && flags == O_CLOEXEC);
	assert(opens == 0);
	opens++;
	if (pipe_error) return -1;
	assert(!__real_pipe2(fds, flags));
	reader = fds[0];
	writer = fds[1];
	return 0;
}

int __wrap_close(int fd) {
	assert(fd == reader || fd == writer);
	int bit = fd == reader ? 1 : 2;
	assert(!(closed & bit));
	closed |= bit;
	assert(!__real_close(fd));
	if (close_error && fd == reader) {
		replacement = dup2(writer, fd);
		assert(replacement == reader);
		return -1;
	}
	return 0;
}

static int fd_count(void) {
	DIR *dir = opendir("/proc/self/fd");
	assert(dir);
	int count = 0;
	while (readdir(dir)) count++;
	closedir(dir);
	return count;
}

static void run(int (*program)(void), int result, int attempts, int pipes, int drops) {
	opens = closed = allocations = 0;
	assert(program() == result);
	assert(!live && allocations == attempts && opens == pipes && closed == drops);
}

int main(int argc, char **argv) {
	int before = fd_count();
	if (argc > 1) {
		run(cycle, 1, 2, 0, 0);
		for (fail_at = 1; fail_at <= 2; fail_at++) run(cycle, 3, fail_at, 0, 0);
		return 0;
	}
	for (fail_at = 1; fail_at <= 3; fail_at++) run(cycle, 3, fail_at, 0, 0);
	pipe_error = 1;
	for (fail_at = 4; fail_at <= 5; fail_at++) run(cycle, 3, fail_at, 1, 0);
	fail_at = 0;
	run(cycle, 2, 5, 1, 0);
	pipe_error = 0;
	run(cycle, 0, 3, 1, 3);
	opens = closed = allocations = 0;
	assert(!failure() && !live && closed == 3);
	run(cancel, 0, 3, 1, 3);
	run(manual, -220, 3, 1, 3);
	close_error = 1;
	run(manual, -3220, 3, 1, 3);
	assert(fcntl(replacement, F_GETFD) >= 0);
	assert(!__real_close(replacement));
	close_error = 0;
	for (int i = 0; i < 100; i++) run(cycle, 0, 3, 1, 3);
	assert(before == fd_count());
	return 0;
}
