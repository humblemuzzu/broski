/**
 * The live front: one `agy acp --process-per-session`, started on first need, serving each hosted session from a worker
 * of its own (a worker's loss leaves the other sessions working, the front's takes every worker with it).
 * Its exit is told once to `exited`, and the next caller starts another. The shutdown signal stops it through the stop
 * ladder (`adapter-kit/stdio-child.ts`).
 */

import type { RpcResult } from "../acp/rpc";
import { type AgyLauncher, type AgyProcess, SHUT_DOWN } from "../agy-process";

export interface FrontOptions {
	readonly client: { readonly name: string; readonly version: string };
	readonly log: (message: string) => void;
	readonly signal: AbortSignal;
	/** The front exited without being asked to, with which process went and why. */
	readonly exited: (process: AgyProcess, reason: string) => void;
	/** File stamp of the `agy` executable so an auto-update can recycle an idle front. */
	readonly stamp?: () => Promise<string>;
}

const STALE_BINARY_ERROR = /fork\/exec|no such file or directory/i;

export function isStaleBinaryError(message: string): boolean {
	return STALE_BINARY_ERROR.test(message);
}

interface FrontSlot {
	promise: Promise<RpcResult<AgyProcess>>;
	stamp: string | undefined;
	recycled: boolean;
}

export class AgyFront {
	private current: FrontSlot | undefined;

	constructor(
		private readonly launch: AgyLauncher,
		private readonly options: FrontOptions,
	) {}

	async connection(canRecycle = false): Promise<RpcResult<AgyProcess>> {
		if (this.options.signal.aborted) return SHUT_DOWN;
		const active = this.current;
		if (canRecycle && active !== undefined && active.stamp !== undefined && this.options.stamp !== undefined) {
			const nextStamp = await this.options.stamp();
			if (this.current === active && nextStamp !== active.stamp) await this.recycleSlot(active);
		}
		if (this.current === undefined) this.current = this.openSlot();
		return this.current.promise;
	}

	/** Stops `process` if it is still the active front so the next caller starts a fresh binary. */
	async recycle(process: AgyProcess): Promise<void> {
		const active = this.current;
		if (active === undefined) return;
		const settled = await active.promise;
		if (this.current !== active || !settled.ok || settled.result !== process) return;
		await this.recycleSlot(active);
	}

	/** Once the front, if one runs, has exited. */
	async stopped(): Promise<void> {
		const started = await this.current?.promise;
		if (started?.ok) await started.result.acp.stop();
	}

	private async recycleSlot(slot: FrontSlot): Promise<void> {
		slot.recycled = true;
		if (this.current === slot) this.current = undefined;
		const started = await slot.promise;
		if (started.ok) await started.result.acp.stop();
	}

	private openSlot(): FrontSlot {
		const slot: FrontSlot = {
			promise: Promise.resolve(SHUT_DOWN),
			stamp: undefined,
			recycled: false,
		};
		slot.promise = this.start(slot);
		return slot;
	}

	private async start(slot: FrontSlot): Promise<RpcResult<AgyProcess>> {
		const { client, log, signal } = this.options;
		const stamp = this.options.stamp === undefined ? undefined : await this.options.stamp();
		const started = await this.launch({ args: ["acp", "--process-per-session"], client, log, signal });
		if (!started.ok) {
			if (this.current === slot) this.current = undefined;
			return started;
		}
		if (this.current === slot) slot.stamp = stamp;
		void started.result.acp.ended.then((reason) => {
			if (this.current === slot) this.current = undefined;
			if (!signal.aborted && !slot.recycled) this.options.exited(started.result, reason);
		});
		return started;
	}
}
