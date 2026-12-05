/** What carries one `pi --mode rpc`'s records: the process itself (`child.ts`) or its holder (`holder/link.ts`). */

import type { HeldItem, HeldSink, HolderEnd } from "../../../adapter-kit/holder/link";

export type PiEnd = HolderEnd;

export type TransportItem = HeldItem;

export type TransportSink = HeldSink;

export interface PiTransport {
	/** Settles after every record before it has reached the sink. */
	readonly ended: Promise<PiEnd>;
	readonly running: boolean;
	write(record: string): void;
	pause(): void;
	resume(): void;
	stop(): Promise<unknown>;
	/** Lets go without ending `pi` where the transport can; a direct child is stopped. */
	detach(): void;
}

export type OpenTransport = (sink: TransportSink) => PiTransport;
