// ONNX Runtime 1.31.1 can terminate the process with SIGILL in the KleidiAI
// SME2 convolution kernel on Apple Silicon (observed on M4). A native crash
// cannot be caught by the player. Select the regular CPU kernels at session
// creation, including sessions created in workers. Keep the binding lazy.
export function ortOptions(
  intraOpNumThreads = 1,
  platform: Pick<typeof Deno.build, "os" | "arch"> = Deno.build,
) {
  const threads = { intraOpNumThreads, interOpNumThreads: 1 };
  return platform.os === "darwin" && platform.arch === "aarch64"
    ? { ...threads, extra: { "mlas.disable_kleidiai": "1" } }
    : threads;
}
