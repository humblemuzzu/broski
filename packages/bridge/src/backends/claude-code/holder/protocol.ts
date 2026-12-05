/**
 * Claude Code's holder on the kit's protocol (`adapter-kit/holder/protocol.ts`): its version and its subcommand, which
 * every start of the bridge binary reads, so nothing here loads more than that. What its records say is `records.ts`.
 */

export const HOLDER_VERSION = 1;

/** The argument a bridge binary is started with to be a Claude Code holder; the holder's directory follows it. */
export const HOLDER_SUBCOMMAND = "__cc-holder";
