import sharp from 'sharp';
import { pathKey } from '../core/paths.ts';

sharp.cache(false);

export type ThumbPixels = {
	width: number;
	height: number;
	pixels: Buffer;
};

const MAX_THUMB_CACHE = 1000;
const MAX_CONCURRENCY = 2;
const PNG_THUMB_SIZE = 96;
const PIXEL_THUMB_SIZE = 72;

type QueuedJob = {
	start: () => void;
	shouldSkip?: () => boolean;
	skip?: () => void;
};

type InflightPixels = {
	promise: Promise<ThumbPixels | null>;
	checks: Array<() => boolean>;
};

const cache = new Map<string, Buffer>();
const inflight = new Map<string, Promise<Buffer | null>>();
const pixelCache = new Map<string, ThumbPixels>();
const pixelInflight = new Map<string, InflightPixels>();
const waiting: QueuedJob[] = [];
let active = 0;
let cacheEpoch = 0;

const pump = () => {
	while (active < MAX_CONCURRENCY && waiting.length > 0) {
		// LIFO keeps visible rows ahead of scrolled-past entries when scrolling fast.
		const job = waiting.pop();
		if (!job) return;
		if (job.shouldSkip?.()) {
			job.skip?.();
			continue;
		}
		active++;
		job.start();
	}
};

const enqueue = <T>(
	work: () => Promise<T>,
	shouldSkip?: () => boolean,
	fallback?: T
): Promise<T> => {
	return new Promise<T>((resolve, reject) => {
		waiting.push({
			shouldSkip,
			skip: () => resolve(fallback as T),
			start: () => {
				work()
					.then(resolve, reject)
					.finally(() => {
						active--;
						pump();
					});
			}
		});
		pump();
	});
};

const setCached = <T>(map: Map<string, T>, key: string, value: T) => {
	map.delete(key);
	map.set(key, value);
	while (map.size > MAX_THUMB_CACHE) {
		const oldest = map.keys().next().value;
		if (oldest === undefined) break;
		map.delete(oldest);
	}
};

const touchCached = <T>(map: Map<string, T>, key: string): T | undefined => {
	const hit = map.get(key);
	if (hit !== undefined) {
		map.delete(key);
		map.set(key, hit);
	}
	return hit;
};

export const getThumb = (filepath: string): Promise<Buffer | null> => {
	const key = pathKey(filepath);
	const hit = touchCached(cache, key);
	if (hit) return Promise.resolve(hit);

	const pending = inflight.get(key);
	if (pending) return pending;

	const epoch = cacheEpoch;
	const task = enqueue(async () => {
		try {
			const buffer = await sharp(filepath, { pages: 1 })
				.rotate()
				.resize({
					width: PNG_THUMB_SIZE,
					height: PNG_THUMB_SIZE,
					fit: 'inside',
					withoutEnlargement: true
				})
				.png()
				.toBuffer();
			if (epoch === cacheEpoch) {
				setCached(cache, key, buffer);
			}
			return buffer;
		} catch {
			return null;
		} finally {
			if (inflight.get(key) === task) inflight.delete(key);
		}
	});

	inflight.set(key, task);
	return task;
};

/** Decodes straight to 2× RGBA pixels so GPUI skips PNG decode and off-screen rows can be skipped. */
export const getThumbPixels = (
	filepath: string,
	isAlive?: () => boolean
): Promise<ThumbPixels | null> => {
	const key = pathKey(filepath);
	const hit = touchCached(pixelCache, key);
	if (hit) return Promise.resolve(hit);

	const pending = pixelInflight.get(key);
	if (pending) {
		if (isAlive) pending.checks.push(isAlive);
		return pending.promise;
	}

	const epoch = cacheEpoch;
	const checks: Array<() => boolean> = isAlive ? [isAlive] : [];
	const shouldSkip = () => checks.length > 0 && checks.every((fn) => !fn());

	const entry: InflightPixels = { promise: null as unknown as Promise<ThumbPixels | null>, checks };
	const promise = enqueue<ThumbPixels | null>(
		async () => {
			try {
				const { data, info } = await sharp(filepath, { pages: 1 })
					.rotate()
					.resize({
						width: PIXEL_THUMB_SIZE,
						height: PIXEL_THUMB_SIZE,
						fit: 'inside',
						withoutEnlargement: true
					})
					.ensureAlpha()
					.raw()
					.toBuffer({ resolveWithObject: true });
				const result: ThumbPixels = {
					width: info.width,
					height: info.height,
					pixels: data
				};
				if (epoch === cacheEpoch) {
					setCached(pixelCache, key, result);
				}
				return result;
			} catch {
				return null;
			}
		},
		shouldSkip,
		null
	).then((res) => {
		if (pixelInflight.get(key) === entry) pixelInflight.delete(key);
		return res;
	});

	entry.promise = promise;
	pixelInflight.set(key, entry);
	return promise;
};

export const invalidateThumb = (filepath: string) => {
	const key = pathKey(filepath);
	cache.delete(key);
	inflight.delete(key);
	pixelCache.delete(key);
	pixelInflight.delete(key);
};

export const clearThumbCache = () => {
	cacheEpoch++;
	cache.clear();
	inflight.clear();
	pixelCache.clear();
	pixelInflight.clear();
};
