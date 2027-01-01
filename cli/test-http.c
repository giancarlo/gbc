#include <errno.h>
#include <unistd.h>

ssize_t __real_write(int, const void *, size_t);

ssize_t __wrap_write(int fd, const void *bytes, size_t size) {
	static int attempt;
	if (fd > STDERR_FILENO) {
		if (++attempt == 1) size = 7;
		else if (attempt == 2) {
			errno = EAGAIN;
			return -1;
		}
	}
	return __real_write(fd, bytes, size);
}
