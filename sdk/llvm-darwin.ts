export const darwinPipe = `declare i32 @pipe(ptr)
define internal i32 @gb.pipe(ptr %fds) {
  %rc = call i32 @pipe(ptr %fds)
  %ok = icmp eq i32 %rc, 0
  br i1 %ok, label %configure, label %failure
configure:
  %other = getelementptr i32, ptr %fds, i32 1
  %a = load i32, ptr %fds
  %b = load i32, ptr %other
  %r = call i32 (i32, i32, ...) @fcntl(i32 %a, i32 2, i32 1)
  %w = call i32 (i32, i32, ...) @fcntl(i32 %b, i32 2, i32 1)
  %result = or i32 %r, %w
  %success = icmp eq i32 %result, 0
  br i1 %success, label %done, label %cleanup
cleanup:
  call i32 @close(i32 %a)
  call i32 @close(i32 %b)
  br label %failure
failure:
  ret i32 -1
done:
  ret i32 0
}`;

export const darwinQueue = `declare i32 @kqueue()
declare i32 @kevent(i32, ptr, i32, ptr, i32, ptr)
%gb.kevent = type { i64, i16, i16, i32, i64, ptr }
define internal i32 @gb.queue() {
  %fd = call i32 @kqueue()
  %valid = icmp sge i32 %fd, 0
  br i1 %valid, label %configure, label %failure
configure:
  %rc = call i32 (i32, i32, ...) @fcntl(i32 %fd, i32 2, i32 1)
  %ok = icmp eq i32 %rc, 0
  br i1 %ok, label %done, label %cleanup
cleanup:
  call i32 @close(i32 %fd)
  br label %failure
failure:
  ret i32 -3
done:
  ret i32 %fd
}
define internal i32 @gb.register(i32 %fd, i32 %id, i16 %filter, i32 %flags) {
  %event = alloca %gb.kevent
  %wide = zext i32 %id to i64
  %key = insertvalue %gb.kevent zeroinitializer, i64 %wide, 0
  %kind = insertvalue %gb.kevent %key, i16 %filter, 1
  %add = insertvalue %gb.kevent %kind, i16 1, 2
  %change = insertvalue %gb.kevent %add, i32 %flags, 3
  store %gb.kevent %change, ptr %event
  %rc = call i32 @kevent(i32 %fd, ptr %event, i32 1, ptr null, i32 0, ptr null)
  ret i32 %rc
}`;

export const darwinChild = `declare i32 @waitid(i32, i32, ptr, i32)
define internal i32 @gb.wait(ptr %slot, i32 %flags) {
entry:
  %pid = load i32, ptr %slot
  %status = getelementptr i32, ptr %slot, i32 1
  %active = icmp sgt i32 %pid, 0
  br i1 %active, label %prepare, label %cached
prepare:
  %mode = getelementptr i32, ptr %slot, i32 3
  %managed = load i32, ptr %mode
  %group = icmp eq i32 %managed, 1
  %options = select i1 %group, i32 36, i32 4
  %request = or i32 %options, %flags
  %info = alloca [16 x i64]
  %child = getelementptr i32, ptr %info, i32 3
  br label %wait
wait:
  store i32 0, ptr %child
  %rc = call i32 @waitid(i32 1, i32 %pid, ptr %info, i32 %request)
  %ok = icmp eq i32 %rc, 0
  br i1 %ok, label %check, label %error
error:
  %errno = call ptr @__error()
  %code = load i32, ptr %errno
  %retry = icmp eq i32 %code, 4
  br i1 %retry, label %wait, label %failure
failure:
  %lost = icmp eq i32 %code, 10
  br i1 %lost, label %clear, label %io
clear:
  %identity = getelementptr i32, ptr %slot, i32 2
  store i32 0, ptr %identity
  store i32 0, ptr %slot
  store i32 -3, ptr %status
  br label %io
io:
  ret i32 -3
check:
  %reported = load i32, ptr %child
  %ready = icmp eq i32 %reported, %pid
  br i1 %ready, label %save, label %running
running:
  ret i32 -2
save:
  %reason = getelementptr i32, ptr %info, i32 2
  %kind = load i32, ptr %reason
  %normal = icmp eq i32 %kind, 1
  %result = getelementptr i32, ptr %info, i32 5
  %n = load i32, ptr %result
  %byte = and i32 %n, 255
  %exit = shl i32 %byte, 8
  %encoded = select i1 %normal, i32 %exit, i32 %n
  store i32 %encoded, ptr %status
  store i32 0, ptr %slot
  br label %cached
cached:
  %value = load i32, ptr %status
  ret i32 %value
}
define internal i32 @gb.watch(ptr %slot) {
  %fd = call i32 @gb.queue()
  %valid = icmp sge i32 %fd, 0
  br i1 %valid, label %check, label %failed
check:
  %pid = load i32, ptr %slot
  %live = icmp sgt i32 %pid, 0
  br i1 %live, label %register, label %ready
register:
  %rc = call i32 @gb.register(i32 %fd, i32 %pid, i16 -5, i32 -2147483648)
  %ok = icmp eq i32 %rc, 0
  br i1 %ok, label %done, label %race
race:
  %errno = call ptr @__error()
  %code = load i32, ptr %errno
  %exiting = icmp eq i32 %code, 3
  %flags = select i1 %exiting, i32 0, i32 1
  %status = call i32 @gb.wait(ptr %slot, i32 %flags)
  %exited = icmp sge i32 %status, 0
  br i1 %exited, label %ready, label %close
ready:
  %mark = call i32 @gb.register(i32 %fd, i32 1, i16 -10, i32 16777216)
  %marked = icmp eq i32 %mark, 0
  br i1 %marked, label %done, label %close
close:
  call i32 @close(i32 %fd)
  br label %failed
failed:
  ret i32 -3
done:
  ret i32 %fd
}
define internal i32 @gb.signal(ptr %slot, i32 %number, i32 %target) {
  %mode = getelementptr i32, ptr %slot, i32 3
  %managed = load i32, ptr %mode
  %automatic = icmp eq i32 %target, 2
  %group = select i1 %automatic, i32 %managed, i32 %target
  %allowed = icmp ule i32 %group, %managed
  %positive = icmp sgt i32 %number, 0
  %range = icmp slt i32 %number, 32
  %legal = and i1 %positive, %range
  %valid = and i1 %allowed, %legal
  br i1 %valid, label %check, label %invalid
invalid:
  ret i32 -4
check:
  %pid = load i32, ptr %slot
  %identity = getelementptr i32, ptr %slot, i32 2
  %leader = load i32, ptr %identity
  %pgid = sub i32 0, %leader
  %single = icmp eq i32 %group, 0
  %id = select i1 %single, i32 %pid, i32 %pgid
  %individual = icmp sgt i32 %pid, 0
  %tree = icmp slt i32 %pgid, -1
  %active = select i1 %single, i1 %individual, i1 %tree
  br i1 %active, label %send, label %closed
closed:
  ret i32 -2
send:
  %rc = call i32 @kill(i32 %id, i32 %number)
  %ok = icmp eq i32 %rc, 0
  br i1 %ok, label %done, label %error
error:
  %errno = call ptr @__error()
  %code = load i32, ptr %errno
  %gone = icmp eq i32 %code, 3
  %failure = select i1 %gone, i32 -2, i32 -3
  ret i32 %failure
done:
  %result = select i1 %automatic, i32 %group, i32 0
  ret i32 %result
}
define internal void @gb.cleanup.child(ptr %slot, i1 %terminate) {
  %state = load i32, ptr %slot
  %failed = icmp slt i32 %state, 0
  br i1 %failed, label %done, label %check
check:
  %identity = getelementptr i32, ptr %slot, i32 2
  %leader = load i32, ptr %identity
  %held = icmp sgt i32 %leader, 0
  %pid = select i1 %held, i32 %leader, i32 %state
  %owned = icmp sgt i32 %pid, 0
  br i1 %owned, label %stop, label %done
stop:
  call i32 @gb.signal(ptr %slot, i32 9, i32 2)
  br label %reap
reap:
  %rc = call i32 @waitpid(i32 %pid, ptr null, i32 0)
  %ok = icmp eq i32 %rc, %pid
  br i1 %ok, label %done, label %error
error:
  %errno = call ptr @__error()
  %code = load i32, ptr %errno
  %retry = icmp eq i32 %code, 4
  br i1 %retry, label %reap, label %done
done:
  ret void
}`;

export const darwinLaunch = `declare i32 @posix_spawn_file_actions_init(ptr)
declare i32 @posix_spawn_file_actions_destroy(ptr)
declare i32 @posix_spawn_file_actions_addchdir_np(ptr, ptr)
declare i32 @posix_spawn_file_actions_adddup2(ptr, i32, i32)
declare i32 @posix_spawn_file_actions_addinherit_np(ptr, i32)
declare i32 @posix_spawnattr_init(ptr)
declare i32 @posix_spawnattr_destroy(ptr)
declare i32 @posix_spawnattr_setflags(ptr, i16 signext)
declare i32 @posix_spawnattr_setsigmask(ptr, ptr)
declare i32 @posix_spawnattr_setsigdefault(ptr, ptr)
declare i32 @posix_spawn(ptr, ptr, ptr, ptr, ptr, ptr)
define internal i32 @gb.launch(ptr %argv, ptr %env, ptr %cwd, i32 %managed, ptr %owner, ptr %sources) {
entry:
  %actions = alloca ptr
  %attr = alloca ptr
  %pid = alloca i32
  %mask = alloca i32
  %a = call i32 @posix_spawn_file_actions_init(ptr %actions)
  %opened = icmp eq i32 %a, 0
  br i1 %opened, label %attributes, label %error
attributes:
  %b = call i32 @posix_spawnattr_init(ptr %attr)
  %initialized = icmp eq i32 %b, 0
  br i1 %initialized, label %configure, label %release
configure:
  %group = icmp eq i32 %managed, 1
  %flags = select i1 %group, i16 16398, i16 16396
  %f = call i32 @posix_spawnattr_setflags(ptr %attr, i16 signext %flags)
  store i32 0, ptr %mask
  %m = call i32 @posix_spawnattr_setsigmask(ptr %attr, ptr %mask)
  store i32 16386, ptr %mask
  %d = call i32 @posix_spawnattr_setsigdefault(ptr %attr, ptr %mask)
  %fm = or i32 %f, %m
  %config = or i32 %fm, %d
  %valid = icmp eq i32 %config, 0
  br i1 %valid, label %directory, label %abort
directory:
  %same = icmp eq ptr %cwd, null
  br i1 %same, label %next, label %change
change:
  %cd = call i32 @posix_spawn_file_actions_addchdir_np(ptr %actions, ptr %cwd)
  %changed = icmp eq i32 %cd, 0
  br i1 %changed, label %next, label %abort
next:
  %i = phi i32 [0, %directory], [0, %change], [%inc, %advance]
  %source = getelementptr i32, ptr %sources, i32 %i
  %fd = load i32, ptr %source
  %keep = icmp eq i32 %fd, -2
  br i1 %keep, label %inherit, label %redirect
inherit:
  %inherited = call i32 @posix_spawn_file_actions_addinherit_np(ptr %actions, i32 %i)
  br label %check
redirect:
  %dup = call i32 @posix_spawn_file_actions_adddup2(ptr %actions, i32 %fd, i32 %i)
  br label %check
check:
  %status = phi i32 [%inherited, %inherit], [%dup, %redirect]
  %ok = icmp eq i32 %status, 0
  br i1 %ok, label %advance, label %abort
advance:
  %inc = add i32 %i, 1
  %done = icmp eq i32 %inc, 3
  br i1 %done, label %launch, label %next
launch:
  %path = load ptr, ptr %argv
  %rc = call i32 @posix_spawn(ptr %pid, ptr %path, ptr %actions, ptr %attr, ptr %argv, ptr %env)
  %started = icmp eq i32 %rc, 0
  br i1 %started, label %success, label %abort
success:
  %id = load i32, ptr %pid
  %identity = getelementptr i32, ptr %owner, i32 2
  %leader = select i1 %group, i32 %id, i32 0
  store i32 %leader, ptr %identity
  %mode = getelementptr i32, ptr %owner, i32 3
  store i32 %managed, ptr %mode
  br label %destroy
abort:
  br label %destroy
destroy:
  %result = phi i32 [%id, %success], [-3, %abort]
  call i32 @posix_spawnattr_destroy(ptr %attr)
  br label %release
release:
  %value = phi i32 [%result, %destroy], [-3, %attributes]
  call i32 @posix_spawn_file_actions_destroy(ptr %actions)
  ret i32 %value
error:
  ret i32 -3
}`;

export const darwinAction = `declare i32 @sigaction(i32, ptr, ptr)
@gb.ignore = internal constant { ptr, i32, i32 } { ptr inttoptr (i64 1 to ptr), i32 0, i32 0 }`;

export const darwinGuard = `define internal i64 @gb.guarded.write(i32 %fd, ptr %data, i64 %size) {
  %previous = alloca [2 x i64]
  %rc = call i32 @sigaction(i32 13, ptr @gb.ignore, ptr %previous)
  %ok = icmp eq i32 %rc, 0
  br i1 %ok, label %transfer, label %failure
transfer:
  %written = call i64 @write(i32 %fd, ptr %data, i64 %size)
  %errno = call ptr @__error()
  %code = load i32, ptr %errno
  call i32 @sigaction(i32 13, ptr %previous, ptr null)
  store i32 %code, ptr %errno
  ret i64 %written
failure:
  ret i64 -1
}`;

export const darwinSignals = `@gb.oldInt = internal global [2 x i64] zeroinitializer
@gb.oldTerm = internal global [2 x i64] zeroinitializer
define internal i32 @gb.signals(ptr %object, i32 %interrupt, i32 %terminate) {
  %owner = load ptr, ptr @gb.signalOwner
  %free = icmp eq ptr %owner, null
  br i1 %free, label %setup, label %busy
busy:
  ret i32 -5
setup:
  %fd = call i32 @gb.queue()
  %open = icmp sge i32 %fd, 0
  br i1 %open, label %register, label %error
register:
  %a = call i32 @gb.register(i32 %fd, i32 %interrupt, i16 -6, i32 0)
  %b = call i32 @gb.register(i32 %fd, i32 %terminate, i16 -6, i32 0)
  %rc = or i32 %a, %b
  %ok = icmp eq i32 %rc, 0
  br i1 %ok, label %first, label %close
first:
  %i = call i32 @sigaction(i32 %interrupt, ptr @gb.ignore, ptr @gb.oldInt)
  %int = icmp eq i32 %i, 0
  br i1 %int, label %second, label %close
second:
  %t = call i32 @sigaction(i32 %terminate, ptr @gb.ignore, ptr @gb.oldTerm)
  %term = icmp eq i32 %t, 0
  br i1 %term, label %done, label %rollback
rollback:
  call i32 @sigaction(i32 %interrupt, ptr @gb.oldInt, ptr null)
  br label %close
close:
  call i32 @close(i32 %fd)
  br label %error
error:
  ret i32 -3
done:
  store ptr %object, ptr @gb.signalOwner
  ret i32 %fd
}
define internal i32 @gb.signals.release(ptr %object) {
  %owner = load ptr, ptr @gb.signalOwner
  %active = icmp eq ptr %owner, %object
  br i1 %active, label %restore, label %skip
restore:
  store ptr null, ptr @gb.signalOwner
  %a = call i32 @sigaction(i32 2, ptr @gb.oldInt, ptr null)
  %b = call i32 @sigaction(i32 15, ptr @gb.oldTerm, ptr null)
  %rc = or i32 %a, %b
  ret i32 %rc
skip:
  ret i32 0
}`;

export const darwinReadSignal = `  %event = alloca %gb.kevent
  %timeout = alloca [2 x i64]
  store [2 x i64] zeroinitializer, ptr %timeout
  %n = call i32 @kevent(i32 %fd, ptr null, i32 0, ptr %event, i32 1, ptr %timeout)
  switch i32 %n, label %failure [i32 1, label %done i32 0, label %empty]
empty:
  ret i32 -5
failure:
  %location = call ptr @__error()
  %code = load i32, ptr %location
  %interrupted = icmp eq i32 %code, 4
  %status = select i1 %interrupted, i32 -6, i32 -3
  ret i32 %status
done:
  %signal = load i32, ptr %event
  ret i32 %signal`;
