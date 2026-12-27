export const wasmRuntime = `
@__heap_base = external global i8
@cursor = internal global ptr @__heap_base
@bins = internal global [32 x ptr] zeroinitializer

declare i32 @llvm.ctlz.i32(i32, i1)
declare i32 @llvm.wasm.memory.size.i32(i32)
declare i32 @llvm.wasm.memory.grow.i32(i32, i32)
declare void @llvm.memset.p0.i32(ptr, i8, i32, i1)

define ptr @calloc(i64 %count, i64 %size) {
entry:
  %wide = or i64 %count, %size
  %overflow = icmp ugt i64 %wide, 4294967295
  %bytes = mul i64 %count, %size
  %large = icmp ugt i64 %bytes, 2147483632
  %invalid = or i1 %overflow, %large
  br i1 %invalid, label %fail, label %lookup
lookup:
  %length = trunc i64 %bytes to i32
  %last = add i32 %length, 15
  %zeros = call i32 @llvm.ctlz.i32(i32 %last, i1 true)
  %class = sub i32 32, %zeros
  %bin = getelementptr [32 x ptr], ptr @bins, i32 0, i32 %class
  %head = load ptr, ptr %bin
  %empty = icmp eq ptr %head, null
  br i1 %empty, label %reserve, label %reuse
reuse:
  %next = load ptr, ptr %head
  store ptr %next, ptr %bin
  %data = getelementptr i8, ptr %head, i32 16
  call void @llvm.memset.p0.i32(ptr %data, i8 0, i32 %length, i1 false)
  ret ptr %data
reserve:
  %block = load ptr, ptr @cursor
  %start = ptrtoint ptr %block to i32
  %stride = shl i32 1, %class
  %end = add i32 %start, %stride
  %wrapped = icmp ult i32 %end, %start
  %outside = icmp ugt i32 %end, 2147483648
  %unaddressable = or i1 %wrapped, %outside
  br i1 %unaddressable, label %fail, label %check
check:
  %final = sub i32 %end, 1
  %page = lshr i32 %final, 16
  %pages = call i32 @llvm.wasm.memory.size.i32(i32 0)
  %fits = icmp ult i32 %page, %pages
  br i1 %fits, label %commit, label %grow
grow:
  %required = add i32 %page, 1
  %delta = sub i32 %required, %pages
  %old = call i32 @llvm.wasm.memory.grow.i32(i32 0, i32 %delta)
  %failed = icmp eq i32 %old, -1
  br i1 %failed, label %fail, label %commit
commit:
  %limit = inttoptr i32 %end to ptr
  store ptr %limit, ptr @cursor
  %slot = getelementptr ptr, ptr %block, i32 1
  store ptr %bin, ptr %slot
  %fresh = getelementptr i8, ptr %block, i32 16
  ret ptr %fresh
fail:
  ret ptr null
}

define void @free(ptr %data) {
entry:
  %null = icmp eq ptr %data, null
  br i1 %null, label %end, label %release
release:
  %block = getelementptr i8, ptr %data, i32 -16
  %slot = getelementptr ptr, ptr %block, i32 1
  %bin = load ptr, ptr %slot
  %head = load ptr, ptr %bin
  store ptr %head, ptr %block
  store ptr %block, ptr %bin
  br label %end
end:
  ret void
}

define i32 @fflush(ptr %stream) {
  ret i32 0
}
`;
