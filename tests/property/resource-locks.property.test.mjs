// Concurrency tests for per-path WriteLock.

import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { parseTodoUri } from "../../src/station/domain/uri-policy.mjs";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
	createWriteQueue,
	isWriteTool,
	targetKeys,
} from "../../host-omp/src/host/write-serialization.mjs";

test("todo:// URI parser accepts valid entity/draft field paths and rejects directory listing or traversal", () => {
	fc.assert(
		fc.property(
			fc.integer({ min: 1, max: 999 }),
			fc.constantFrom("key", "value", "depend", "status", "note"),
			fc.stringMatching(/^[a-z0-9._-]{1,16}$/),
			(seq, field, slug) => {
				const parsed = parseTodoUri(`todo://T-${seq}/${field}`);
				expect(parsed.ok).toBe(true);
				expect(parsed.field).toBe(field);
				if (field !== "status") {
					expect(parseTodoUri(`todo://new:${slug}/${field}`).ok).toBe(true);
				}
				for (const forbidden of ["todo://", "todo://index", `todo://T-${seq}/`, `todo://T-${seq}/../secret`, `todo://T-${seq}/${field}/extra`]) {
					expect(parseTodoUri(forbidden).ok).toBe(false);
				}
			},
		),
	);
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
			for (const name of ["edit", "write", "ast_edit", "apply_patch", "manage_skill"]) expect(isWriteTool(name)).toBe(true);
			for (const name of ["read", "bash", "eval"]) expect(isWriteTool(name)).toBe(false);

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
