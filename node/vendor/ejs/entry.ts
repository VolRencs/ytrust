import solve from "./src/yt/solver/main.ts";

// EJS exposes its solver as a default export. ytrust binds a stable callable
// global so the VM wrapper does not depend on esbuild's namespace shape.
(globalThis as unknown as { jsc: typeof solve }).jsc = solve;
