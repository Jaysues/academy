import { main } from "./standard/src/cli.ts";

process.exit(await main(Bun.argv.slice(2)));
