# @cxl/gbc 
	
[![npm version](https://badge.fury.io/js/%40cxl%2Fgbc.svg)](https://badge.fury.io/js/%40cxl%2Fgbc)

GB Language CLI

## Project Details

-   Branch Version: [0.4.0](https://npmjs.com/package/@cxl/gbc/v/0.4.0)
-   License: GPL-3.0
-   Documentation: [Link](https://github.com/giancarlo/@cxl/gbc)
-   Report Issues: [Github](https://github.com/giancarlo/gbc/issues)

## Installation

	npm install @cxl/gbc

## Usage

	gbc run main.gb        # compile and run
	gbc run app.wasm       # run a built .wasm
	gbc build main.gb      # build one .wasm (with `main` runnable, else host exports)
	gbc build --native main.gb --outdir ./bin
	gbc library lib.gb     # bundle a library into lib.gbm
	gbc test file.gb       # run #test blocks
	gbc file.gb            # type-check only

Native builds target the host architecture on Linux or macOS (ARM64/x86-64).
They require `opt` and `llc` on `PATH`, plus `cc` on Linux or the macOS SDK
and compiler driver available through `xcrun`. Only empty `main` blocks and
Int32 literal output are currently supported; cross-compilation is not supported.

Modules: `@.file.path` imports a local module (relative to the importing
file); `@name` imports a library through the entry's `#importmap { @name =
'<path>'; }`. `(a, b) = @…` destructures exports by name; `m = @…` binds a
namespace. `run` requires `main`; libraries must not declare one. Exit code
is non-zero on compile errors, a runtime trap, or any failed assertion.

### Coordinating file updates

On native Linux (x86-64 and ARM64), `@fs.tryLock(path)` opens or creates a
lock file without truncating it and tries to take an exclusive advisory lock.
All writers must use the same stable lock file. Never delete or replace it,
even after releasing the lock. Use a separate path for data that may be replaced.

Keep the returned owned `NativeHandle` alive across the entire read, modify
and write sequence. Call `close(h)` when finished; dropping the last owner or
exiting the process also releases the lock. Locking does not make writes atomic
or prevent access by programs that ignore the lock.

`Busy` means another holder prevented acquisition; skip the write and retry
later. Only lock contention is nonblocking, not filesystem I/O. An embedded
NUL returns `InvalidRange`, handle allocation failure returns `OutOfMemory`,
and other file or lock failures return `IoError`. Wasm, macOS and native tests return
`Unsupported`.

## CLI test coverage

From the repository root, run `npm run build --prefix cli -- test --grep ''`
to generate the stock runner’s full coverage and JSON/HTML reports in
`dist/cli`. This mode retains its 60-second suite limit.
