# GB Feature Design

Apply these rules to language and standard-library features.

## Constitution

1. One Way: Minimize ways to do the same thing.
2. Built-in Best Practices: Enforce best practices through syntax and types. Reject violations at compile time, never warn.
3. Transparency: No hidden or implicit behavior.
4. Defined Behavior: Define all valid behavior. Reject invalid operations or specify their failure.
5. No Bloat: Include only essential features.
6. Readable: Prioritize clarity.
7. Performant: Make the most performant correct and safe implementation the canonical one. Change the language when necessary.

## Feature Laws

- Solve a demonstrated problem.
- Reuse existing mechanisms when possible.
- Keep one canonical form per task.
- Add syntax only for otherwise inexpressible semantics.
- Reject invalid uses and all failures provable from source at compile time.
- Give precise, actionable errors for every rejection.
- Define valid cases and specify remaining failures.
- Derive behavior from syntax, types and contracts, not names, callee identity or compiler special cases.
- Prefer general rules over exceptions.
- Apply rules consistently across calls, pipes, generics, recursion, ownership and modules.
- Minimize intrinsics. Remove any made redundant. Justify each by correctness, safety, host access or code generation.
- Limit intrinsics to irreducible operations. Keep interfaces, type checks and surrounding logic expressible in GB.
- Generate efficient code without disproportionate machinery. Consider rejecting costly cases at compile time.
- Keep canonical scalar and core-data operations top-level. Namespace specialized operations.
- Extend a top-level function rather than add a name for the same semantics.
- Use the result type's constructor when it preserves factory semantics.
- Specify valid and invalid cases in executable language rules.
