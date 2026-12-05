/**
 * A holder stopping a `pi` that takes its time to shut down, as Pi does to save an OAuth refresh: let finish when the
 * holder stops it on its own, ended by the ladder when a bridge asks, and never greeting a bridge meanwhile, since its
 * `pi` takes nothing more on stdin (`StdioChild.write` drops a record once stdin is closing).
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { stopHolders } from "../../adapter-kit/holder/holders";
import { HolderLink } from "../../adapter-kit/holder/link";
import { ORPHAN_LIMITS } from "../../adapter-kit/holder/orphan-policy";
import { STOP_BUDGET_MS } from "../../adapter-kit/stdio-child";
import { Holder } from "../../backends/pi/holder/holder";
import { attachHolder } from "../../backends/pi/live/host-starts";
import { eventually, FakeClock, type HolderWorld, holderWorld, RawClient } from "./helpers/holder-rig";
import { HOLDER_COMMAND } from "./helpers/pi-world";
import { useWatchdog } from "./helpers/use-watchdog";

useWatchdog();

/** Past the ladder's whole budget, well inside Pi's own bound on a refresh. */
const SHUTDOWN_MS = STOP_BUDGET_MS + 500;

let world: HolderWorld | undefined;
const holders: Holder[] = [];
const clients: RawClient[] = [];

afterEach(async () => {
	for (const client of clients.splice(0)) client.close();
	for (const holder of holders.splice(0)) {
		holder.stop();
		await holder.done;
	}
	world?.dispose();
	world = undefined;
});

async function slowToStop(clock?: FakeClock) {
	world = holderWorld();
	const spec = world.spec();
	const env = { ...spec.env, FAKE_PI_SHUTDOWN_MS: String(SHUTDOWN_MS) };
	const holder = new Holder({ dir: world.dir, spec: { ...spec, env }, ...(clock && { clock }), watchMs: 50 });
	holders.push(holder);
	await holder.start();
	await eventually(() => world?.piPid() !== 0, "pi to start");
	return { world, holder };
}

async function connect(dir: string): Promise<RawClient> {
	const client = await RawClient.connect(dir);
	clients.push(client);
	return client;
}

describe("pi that takes its time to shut down", () => {
	test("is let finish when the holder stops it on its own, with no bridge waiting on the stop", async () => {
		const clock = new FakeClock();
		const { world, holder } = await slowToStop(clock);
		clock.advance(ORPHAN_LIMITS.idleMs);
		await holder.done;
		expect(world.sawEof()).toBe(true);
		expect(existsSync(join(world.piDir, "shut"))).toBe(true);
	});

	test("is ended by the ladder when a bridge asks, since the bridge waits on that stop a bounded time", async () => {
		const { world, holder } = await slowToStop();
		const client = await connect(world.dir);
		await client.untilRecord((record) => record.holder === "live", "the end of the replay");
		const asked = performance.now();
		client.send('{"holder":"stop"}\n');
		await client.untilRecord((record) => record.holder === "exit", "the exit frame");
		expect(performance.now() - asked).toBeLessThan(STOP_BUDGET_MS + 500);
		expect(client.records().at(-1)).toMatchObject({ holder: "exit", signal: "SIGKILL" });
		expect(existsSync(join(world.piDir, "shut"))).toBe(false);
		await holder.done;
	});
});

describe("a bridge that reaches a holder while it stops pi", () => {
	test("stopping on its own: is told so, not greeted, and the session is busy until the holder is gone", async () => {
		const clock = new FakeClock();
		const { world, holder } = await slowToStop(clock);
		clock.advance(ORPHAN_LIMITS.idleMs);
		await eventually(() => world.sawEof(), "pi to get stdin's end");

		const raw = await connect(world.dir);
		await raw.until((client) => client.closed, "the holder to end the connection");
		expect(raw.records()).toEqual([{ holder: "stopping" }]);
		expect(await HolderLink.connect(world.dir)).toBe("stopping");
		const setup = { root: world.holders, command: HOLDER_COMMAND };
		const attached = await attachHolder(setup, world.sessionId);
		expect(attached !== undefined && "status" in attached && attached.rejection).toEqual({
			code: "busy",
			message: "the session's Pi is still shutting down; try again in a few seconds",
		});
		expect(await stopHolders(world.holders)).toBe(1);
		expect(existsSync(join(world.piDir, "shut"))).toBe(false);

		await holder.done;
		expect(existsSync(join(world.piDir, "shut"))).toBe(true);
		expect(await attachHolder(setup, world.sessionId)).toBeUndefined();
	});

	test("stopping as another bridge asked: is told so, and the bridge that asked keeps its place and hears pi's exit", async () => {
		const { world, holder } = await slowToStop();
		const asking = await connect(world.dir);
		await asking.untilRecord((record) => record.holder === "live", "the end of the replay");
		asking.send('{"holder":"stop"}\n');
		await eventually(() => world.sawEof(), "pi to get stdin's end");

		const late = await connect(world.dir);
		await late.until((client) => client.closed, "the holder to end the connection");
		expect(late.records()).toEqual([{ holder: "stopping" }]);
		await asking.untilRecord((record) => record.holder === "exit", "the exit frame");
		expect(asking.records().some((record) => record.holder === "replaced")).toBe(false);
		await holder.done;
	});
});
