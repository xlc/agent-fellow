import { argv } from "node:process"
import yargs from "yargs"
import { hideBin } from "yargs/helpers"

async function main(args: string[]) {
  await yargs(args)
    .scriptName("agent-fellow")
    .usage("$0 [options]")
    .strict()
    .help()
    .parseAsync(args.length === 0 ? ["--help"] : args)
}

await main(hideBin(argv))
