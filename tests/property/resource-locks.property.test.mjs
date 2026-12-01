// Property & concurrency tests for WriteLock (per-path FIFO) and BashLock (singleton bounded-lease FIFO).

import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
	createBashQueue,
	isBashTool,
} from "../../host-omp/src/host/bash-serialization.mjs";
import {
	createWriteQueue,
	isWriteTool,
	targetKeys,
} from "../../host-omp/src/host/write-serialization.mjs";

describe("BashLock (singleton FIFO + bounded lease + AbortSignal dequeue + reentrancy)", () => {
	test("strictly serializes concurrent bash/eval calls in FIFO arrival order with concurrency === 1", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.array(fc.integer({ min: 1, max: 12 }), { minLength: 2, maxLength: 8 }),
				async (durations) => {
					const queue = createBashQueue({ defaultLeaseMs: 5000, maxLeaseMs: 10000 });
					let running = 0;
					let maxObserved = 0;
					const startedOrder = [];
					const finishedOrder = [];

					await Promise.all(
						durations.map((ms, idx) =>
							queue.serializeBash(idx % 2 === 0 ? "bash" : "eval", { command: `echo ${idx}` }, async () => {
								running += 1;
								if (running > maxObserved) maxObserved = running;
								startedOrder.push(idx);
								await Bun.sleep(ms);
								running -= 1;
								finishedOrder.push(idx);
								return idx;
							}),
						),
					);

					expect(maxObserved).toBe(1);
					expect(startedOrder).toEqual(durations.map((_, i) => i));
					expect(finishedOrder).toEqual(durations.map((_, i) => i));
					expect(queue.stats()).toEqual({ busy: false, queued: 0 });
				},
			),
			{ numRuns: 25 },
		);
	});

	test("CSP D5 bounded lease aborts a hung command and immediately unblocks queued callers", async () => {
		const queue = createBashQueue({ defaultLeaseMs: 40, maxLeaseMs: 80 });
		let sawSignalAbort = false;

		const hung = queue.serializeBash(
			"bash",
			{ command: "sleep 999", timeout: 0 }, // timeout=0 MUST still be bounded by maxLeaseMs!
			(boundedSignal) =>
				new Promise((_resolve) => {
					boundedSignal.addEventListener("abort", () => {
						sawSignalAbort = true;
					});
					// Deliberately never resolves to simulate a wedged subprocess.
				}),
		);

		const second = queue.serializeBash("bash", { command: "echo ok" }, async () => "unblocked");

		await expect(hung).rejects.toMatchObject({ code: "BASH_LEASE_TIMEOUT" });
		expect(sawSignalAbort).toBe(true);
		expect(await second).toBe("unblocked");
		expect(queue.stats()).toEqual({ busy: false, queued: 0 });
	});

	test("queued caller whose AbortSignal fires leaves queue immediately without stalling others", async () => {
		const queue = createBashQueue({ defaultLeaseMs: 2000, maxLeaseMs: 5000 });
		let releaseFirst;
		const firstGate = new Promise((r) => {
			releaseFirst = r;
		});

		const first = queue.serializeBash("bash", { command: "first" }, () => firstGate);
		const ac = new AbortController();
		let secondRan = false;
		const second = queue.serializeBash("bash", { command: "second" }, () => {
			secondRan = true;
			return "never";
		}, ac.signal);
		const third = queue.serializeBash("bash", { command: "third" }, () => "third-ok");

		expect(queue.stats()).toEqual({ busy: true, queued: 2 });
		ac.abort(new Error("cancelled by operator"));
		await expect(second).rejects.toThrow("cancelled by operator");
		expect(queue.stats()).toEqual({ busy: true, queued: 1 });

		releaseFirst("first-ok");
		expect(await first).toBe("first-ok");
		expect(await third).toBe("third-ok");
		expect(secondRan).toBe(false);
	});

	test("nested bash call inside an active lease runs reentrantly without self-deadlock", async () => {
		const queue = createBashQueue({ defaultLeaseMs: 2000, maxLeaseMs: 5000 });
		const out = await queue.serializeBash("bash", { command: "outer" }, async () => {
			const inner = await queue.serializeBash("eval", { code: "1+1" }, async () => "inner-ok");
			return `outer+${inner}`;
		});
		expect(out).toBe("outer+inner-ok");
		expect(isBashTool("bash")).toBe(true);
		expect(isBashTool("eval")).toBe(true);
		expect(isBashTool("read")).toBe(false);
	});
});

describe("WriteLock (per-path canonical FIFO + symlink aliasing + parallel disjoint files)", () => {
	test("different files write concurrently while same file (including symlink alias) serializes", async () => {
		const tmp = mkdtempSync(path.join(os.tmpdir(), "herd3-wlock-"));
		try {
			const fileA = path.join(tmp, "a.txt");
			const linkA = path.join(tmp, "a-link.txt");
			const fileB = path.join(tmp, "b.txt");
			writeFileSync(fileA, "init", "utf8");
			writeFileSync(fileB, "init", "utf8");
			symlinkSync(fileA, linkA);

			expect(targetKeys("edit", { path: "a.txt" }, tmp)).toEqual(
				targetKeys("write", { path: "a-link.txt" }, tmp),
			);
			expect(isWriteTool("edit")).toBe(true);
			expect(isWriteTool("read")).toBe(false);

			const queue = createWriteQueue();
			let concurrentA = 0;
			let maxConcurrentA = 0;
			let bStartedWhileARunning = false;
			let aRunning = false;

			const p1 = queue.serializeWrite("edit", { path: "a.txt" }, tmp, async () => {
				aRunning = true;
				concurrentA += 1;
				maxConcurrentA = Math.max(maxConcurrentA, concurrentA);
				await Bun.sleep(30);
				concurrentA -= 1;
				aRunning = false;
				return "a1";
			});
			const p2 = queue.serializeWrite("write", { path: "a-link.txt" }, tmp, async () => {
				concurrentA += 1;
				maxConcurrentA = Math.max(maxConcurrentA, concurrentA);
				await Bun.sleep(10);
				concurrentA -= 1;
				return "a2";
			});
			const p3 = queue.serializeWrite("write", { path: "b.txt" }, tmp, async () => {
				if (aRunning) bStartedWhileARunning = true;
				return "b1";
			});

			expect(await Promise.all([p1, p2, p3])).toEqual(["a1", "a2", "b1"]);
			expect(maxConcurrentA).toBe(1);
			expect(bStartedWhileARunning).toBe(true);
		} finally {
			rmSync(tmp, { recursive: true, force: true });
		}
	});
});
