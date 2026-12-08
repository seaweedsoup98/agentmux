import { CLI_TABLE, dispatchCommand, readPackageVersion, type CliIo } from './cli/index.js';

export { CLI_TABLE, readPackageVersion, runEntry } from './cli/index.js';

export async function runCli(argv: string[], io?: Partial<CliIo>): Promise<number> {
  return dispatchCommand(CLI_TABLE, argv, { io, version: readPackageVersion });
}
