/** A throwaway self-signed certificate for 127.0.0.1, the way the CLI's HTTP hook needs it (a subject alternative name). */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateSelfSignedCertificate } from "../../../platform";

export interface TestCert {
	readonly dir: string;
	readonly keyPath: string;
	readonly certPath: string;
	cleanup(): void;
}

const cachedCerts = new Map<string, TestCert>();

function cached(key: string, build: () => TestCert): TestCert {
	const existing = cachedCerts.get(key);
	if (existing) return existing;
	const created = build();
	const shared: TestCert = {
		dir: created.dir,
		keyPath: created.keyPath,
		certPath: created.certPath,
		cleanup: () => {},
	};
	cachedCerts.set(key, shared);
	process.once("exit", () => created.cleanup());
	return shared;
}

export function makeLoopbackCert(options: { san?: boolean } = {}): TestCert {
	const san = options.san !== false;
	return cached(`loopback:${san}`, () => {
		const dir = mkdtempSync(join(tmpdir(), "broski-tls-"));
		const keyPath = join(dir, "server.key.pem");
		const certPath = join(dir, "server.cert.pem");
		const args = ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=broski", "-days", "2"];
		if (san) args.push("-addext", "subjectAltName=IP:127.0.0.1,DNS:localhost");
		args.push("-keyout", keyPath, "-out", certPath);
		const result = Bun.spawnSync(["openssl", ...args], { stdout: "ignore", stderr: "pipe" });
		if (result.exitCode !== 0) throw new Error(`openssl failed: ${result.stderr.toString()}`);
		return { dir, keyPath, certPath, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
	});
}

let bridgeCertPromise: Promise<TestCert> | undefined;

/** The certificate the bridge's own generator makes for its loopback listener, in a temp dir. */
export function makeBridgeCert(): Promise<TestCert> {
	if (!bridgeCertPromise) {
		bridgeCertPromise = (async () => {
			const dir = mkdtempSync(join(tmpdir(), "broski-tls-"));
			const keyPath = join(dir, "server.key.pem");
			const certPath = join(dir, "server.cert.pem");
			await generateSelfSignedCertificate({ commonName: "broski", validityDays: 2, keyPath, certPath });
			process.once("exit", () => rmSync(dir, { recursive: true, force: true }));
			return { dir, keyPath, certPath, cleanup: () => {} };
		})();
	}
	return bridgeCertPromise;
}
