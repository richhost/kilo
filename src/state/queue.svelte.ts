import { statSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { compressToFile } from '../core/compress.ts';
import { pathKey, targetExtname, uniqueOutputPath, uniquePathWithExt } from '../core/paths.ts';
import type { Row, Space } from '../core/types.ts';
import { replaceRows, rowsOf, settleBatch, upsertRows } from './spaces.svelte.ts';
import { invalidateThumb } from './thumbs.ts';

type Job = {
	space: Space;
	filepath: string;
	outputPath: string;
	targetExtname: string;
	token: number;
};

type SettleUpdate = { filepath: string; token: number; patch: Partial<Row> };

const MAX_CONCURRENCY = Math.max(2, Math.min(4, Math.floor(availableParallelism() / 2)));
const SETTLE_FLUSH_MS = 50;

const pending: Job[] = [];
const activeTokens = new Map<string, number>();
const reservedOutputs = new Map<string, Map<string, string>>();
const pendingSettles = new Map<string, SettleUpdate[]>();
let settleTimer: ReturnType<typeof setTimeout> | null = null;
let running = 0;

const jobKey = (spaceId: string, filepath: string) => `${spaceId}\0${filepath}`;

const setReservedOutput = (spaceId: string, filepath: string, outputPath: string) => {
	let map = reservedOutputs.get(spaceId);
	if (!map) {
		map = new Map<string, string>();
		reservedOutputs.set(spaceId, map);
	}
	map.set(filepath, outputPath);
};

const reservedSetFor = (spaceId: string, excludeFilepath?: string): Set<string> => {
	const reserved = new Set<string>();
	for (const row of rowsOf(spaceId)) {
		if (row.filepath !== excludeFilepath) reserved.add(pathKey(row.outputPath));
	}
	const tracked = reservedOutputs.get(spaceId);
	if (tracked) {
		for (const [filepath, outputPath] of tracked) {
			if (filepath !== excludeFilepath) reserved.add(pathKey(outputPath));
		}
	}
	return reserved;
};

const flushSettles = () => {
	if (settleTimer !== null) {
		clearTimeout(settleTimer);
		settleTimer = null;
	}
	if (pendingSettles.size === 0) return;
	const snapshot = Array.from(pendingSettles.entries());
	pendingSettles.clear();
	for (const [spaceId, updates] of snapshot) {
		settleBatch(spaceId, updates);
	}
};

const queueSettle = (spaceId: string, update: SettleUpdate) => {
	let list = pendingSettles.get(spaceId);
	if (!list) {
		list = [];
		pendingSettles.set(spaceId, list);
	}
	list.push(update);
	if (settleTimer === null) {
		settleTimer = setTimeout(flushSettles, SETTLE_FLUSH_MS);
	}
};

const dropPendingSettles = (spaceId: string, filepath?: string) => {
	if (filepath === undefined) {
		pendingSettles.delete(spaceId);
	} else {
		const list = pendingSettles.get(spaceId);
		if (!list) return;
		const next = list.filter((item) => item.filepath !== filepath);
		if (next.length === 0) pendingSettles.delete(spaceId);
		else pendingSettles.set(spaceId, next);
	}
	if (pendingSettles.size === 0 && settleTimer !== null) {
		clearTimeout(settleTimer);
		settleTimer = null;
	}
};

const makeRow = (
	space: Space,
	filepath: string,
	fileSize: number,
	token = 1,
	reserved?: Set<string>
): Row => {
	const ext = targetExtname(filepath, 'original');
	const used = reserved ?? new Set<string>();
	return {
		spaceId: space.id,
		filepath,
		status: 'processing',
		outputPath: uniqueOutputPath(filepath, space, used),
		fileSize,
		outSize: 0,
		extname: ext,
		targetExtname: targetExtname(filepath, space.format),
		token,
		error: ''
	};
};

const isCurrentJob = (job: Job): boolean => {
	return activeTokens.get(jobKey(job.space.id, job.filepath)) === job.token;
};

const pump = () => {
	while (running < MAX_CONCURRENCY && pending.length > 0) {
		const job = pending.shift();
		if (!job) return;
		if (!isCurrentJob(job)) continue;
		running++;
		run(job).finally(() => {
			running--;
			pump();
		});
	}
};

const run = async (job: Job) => {
	if (!isCurrentJob(job)) return;
	try {
		const task = {
			...job.space,
			filepath: job.filepath,
			outputPath: job.outputPath,
			targetExtname: job.targetExtname
		};
		const written = await compressToFile(task, {
			shouldCommit: () => isCurrentJob(job),
			resolveOutputPath: (format) => {
				const actualFormat = String(format);
				if (actualFormat === task.targetExtname) return task.outputPath;
				const reserved = reservedSetFor(job.space.id, job.filepath);
				const resolved = uniquePathWithExt(task.outputPath, actualFormat, reserved);
				setReservedOutput(job.space.id, job.filepath, resolved);
				return resolved;
			}
		});
		if (!written || !isCurrentJob(job)) return;
		queueSettle(job.space.id, {
			filepath: job.filepath,
			token: job.token,
			patch: {
				status: 'completed',
				outputPath: written.filepath,
				targetExtname: String(written.format),
				outSize: written.size,
				error: ''
			}
		});
	} catch (error) {
		if (!isCurrentJob(job)) return;
		const message = error instanceof Error && error.message ? error.message : 'Compression failed';
		queueSettle(job.space.id, {
			filepath: job.filepath,
			token: job.token,
			patch: { status: 'failed', error: message }
		});
	}
};

const snapshotOf = (space: Space): Space => ({
	id: space.id,
	name: space.name,
	width: space.width,
	height: space.height,
	suffix: space.suffix,
	format: space.format,
	level: space.level,
	originalOutput: space.originalOutput,
	outputDir: space.outputDir,
	keepExif: space.keepExif
});

export const enqueueRows = (rows: Row[], space: Space) => {
	const snapshot = snapshotOf(space);
	for (const row of rows) {
		activeTokens.set(jobKey(snapshot.id, row.filepath), row.token);
		pending.push({
			space: snapshot,
			filepath: row.filepath,
			outputPath: row.outputPath,
			targetExtname: row.targetExtname,
			token: row.token
		});
	}
	pump();
};

export const addFiles = (space: Space, files: { path: string; size: number }[]) => {
	const existing = rowsOf(space.id);
	const known = new Set(existing.map((row) => pathKey(row.filepath)));
	const reserved = reservedSetFor(space.id);
	const fresh = files.filter((file) => {
		const key = pathKey(file.path);
		if (known.has(key)) return false;
		known.add(key);
		return true;
	});
	const rows = fresh.map((file) => makeRow(space, file.path, file.size, 1, reserved));
	if (rows.length === 0) return 0;
	for (const row of rows) {
		setReservedOutput(space.id, row.filepath, row.outputPath);
	}
	upsertRows(space.id, rows);
	enqueueRows(rows, space);
	return rows.length;
};

const refreshFileSize = (filepath: string, fallback: number): number => {
	try {
		return statSync(filepath).size;
	} catch {
		return fallback;
	}
};

export const recompress = (space: Space) => {
	for (let i = pending.length - 1; i >= 0; i--) {
		if (pending[i].space.id === space.id) pending.splice(i, 1);
	}
	dropPendingSettles(space.id);
	const reserved = new Set<string>();
	const next = rowsOf(space.id).map((row) => {
		invalidateThumb(row.filepath);
		return makeRow(
			space,
			row.filepath,
			refreshFileSize(row.filepath, row.fileSize),
			row.token + 1,
			reserved
		);
	});
	replaceRows(space.id, next);
	reservedOutputs.set(space.id, new Map(next.map((row) => [row.filepath, row.outputPath])));
	enqueueRows(next, space);
};

export const retryFile = (space: Space, filepath: string): boolean => {
	const current = rowsOf(space.id);
	const index = current.findIndex((row) => row.filepath === filepath);
	if (index < 0) return false;

	for (let i = pending.length - 1; i >= 0; i--) {
		if (pending[i].space.id === space.id && pending[i].filepath === filepath) pending.splice(i, 1);
	}
	dropPendingSettles(space.id, filepath);

	const target = current[index];
	invalidateThumb(target.filepath);
	const reserved = reservedSetFor(space.id, filepath);
	const updated = makeRow(
		space,
		target.filepath,
		refreshFileSize(target.filepath, target.fileSize),
		target.token + 1,
		reserved
	);
	setReservedOutput(space.id, updated.filepath, updated.outputPath);

	const next = current.slice();
	next[index] = updated;
	replaceRows(space.id, next);
	enqueueRows([updated], space);
	return true;
};

export const clearSpace = (spaceId: string) => {
	for (let i = pending.length - 1; i >= 0; i--) {
		if (pending[i].space.id === spaceId) pending.splice(i, 1);
	}
	dropPendingSettles(spaceId);
	const prefix = `${spaceId}\0`;
	for (const key of activeTokens.keys()) {
		if (key.startsWith(prefix)) activeTokens.delete(key);
	}
	reservedOutputs.delete(spaceId);
	replaceRows(spaceId, []);
};

export const removeFile = (spaceId: string, filepath: string) => {
	for (let i = pending.length - 1; i >= 0; i--) {
		if (pending[i].space.id === spaceId && pending[i].filepath === filepath) pending.splice(i, 1);
	}
	dropPendingSettles(spaceId, filepath);
	activeTokens.delete(jobKey(spaceId, filepath));
	reservedOutputs.get(spaceId)?.delete(filepath);
	replaceRows(
		spaceId,
		rowsOf(spaceId).filter((row) => row.filepath !== filepath)
	);
};
