import { isCompiledBinary } from "../compiled-binary";

/**
 * The bridge started again as the holder of a hosted session's agent (`adapter-kit/holder/`): the compiled binary, or
 * from source the entry this bridge was started from, both of which hand `subcommand` to the backend's holder.
 */
export function holderCommand(subcommand: string): readonly string[] {
	return isCompiledBinary() ? [process.execPath, subcommand] : [process.execPath, Bun.main, subcommand];
}
