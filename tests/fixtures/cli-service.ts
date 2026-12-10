import { runCli } from "../../src/main.ts"

process.exitCode = await runCli(
  process.argv.slice(2),
  async ({ config, signal, onClose }) => {
    const mode = process.env.FIXTURE_START_MODE
    const timer = setInterval(() => {}, 100)
    onClose(() => {
      clearInterval(timer)
      console.log("closed-first")
    })
    if (mode === "failure") throw new Error("private:fixture-error")
    onClose(() => console.log("closed-second"))
    console.log(mode === "startup" ? "starting" : config.dataDirectory)
    await new Promise<void>((resolve) => {
      signal.addEventListener("abort", () => resolve(), { once: true })
    })
    if (mode === "shutdown-failure")
      throw new Error("private:fixture-shutdown-error")
    signal.throwIfAborted()
  },
)
