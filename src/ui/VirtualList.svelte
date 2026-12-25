<script lang="ts" generics="T">
	import type { Snippet } from 'svelte';
	import { get_native, read_native, type GpuixEvent, type ShadowNode } from 'gpuix-svelte';

	const {
		items,
		rowHeight,
		keyOf,
		row,
		pad = '0',
		padY = 0,
		resetKey = '',
		onrange,
		testid
	}: {
		items: T[];
		rowHeight: number;
		keyOf: (item: T) => string;
		row: Snippet<[T, number]>;
		pad?: string;
		padY?: number;
		resetKey?: string;
		onrange?: (start: number, end: number) => void;
		testid?: string;
	} = $props();

	const NATIVE_THUMB_MIN = 20;

	let listNode: ShadowNode | null = null;
	let stripNode: ShadowNode | null = null;
	let stripHovered = $state(false);
	let drag = $state<{
		startY: number;
		startOffset: number;
		maxScroll: number;
		travel: number;
		viewport: number;
		pastEnd: boolean;
	} | null>(null);

	let initialized = false;
	let lastResetKey = '';

	$effect(() => {
		const key = resetKey;
		if (!initialized) {
			initialized = true;
			lastResetKey = key;
			return;
		}
		if (key !== lastResetKey) {
			lastResetKey = key;
			drag = null;
			const id = listNode?.nativeId;
			if (id != null) get_native()?.scrollTo(id, 0, 0);
			onrange?.(0, 24);
		}
	});

	function handleVisibleRange(e: GpuixEvent) {
		if (e.startIndex !== undefined && e.endIndex !== undefined) {
			onrange?.(e.startIndex, e.endIndex);
		}
	}

	function reportOffsetRange(scrollYPos: number, viewport: number) {
		const start = Math.max(0, Math.floor(Math.max(0, scrollYPos - padY) / rowHeight));
		const end = Math.min(items.length, start + Math.ceil(viewport / rowHeight) + 2);
		onrange?.(start, end);
	}

	function canScroll(): boolean {
		const id = listNode?.nativeId;
		if (id == null) return false;
		const top = read_native((n) => n.getListScrollTop(id));
		if (!top || !top[2]) return false;
		return items.length * rowHeight + padY * 2 > top[2] + 0.5;
	}

	function grabStrip(e: GpuixEvent) {
		if (e.button !== 0 || e.y === undefined || listNode?.nativeId == null) return;
		const id = listNode.nativeId;
		const top = read_native((n) => n.getListScrollTop(id));
		const at = read_native((n) => n.getScrollOffset(id));
		if (!top || !at || !top[2]) return;

		const viewport = top[2];
		const estTotal = items.length * rowHeight + padY * 2;
		const total = Math.max(estTotal, -at[1] + viewport);
		const maxScroll = total - viewport;
		if (maxScroll <= 0.5) return;

		const thumbH = Math.min(viewport, Math.max(NATIVE_THUMB_MIN, (viewport * viewport) / total));
		const travel = viewport - thumbH;
		if (travel <= 0) return;

		const stripId = stripNode?.nativeId;
		const box = stripId == null ? null : read_native((n) => n.getElementBounds(stripId));
		let startOffset = at[1];
		if (box) {
			const localY = e.y - box.y;
			const thumbTop = Math.max(0, Math.min(travel, (-at[1] / maxScroll) * travel));
			if (localY < thumbTop - 4 || localY > thumbTop + thumbH + 4) {
				const wantedTop = Math.max(0, Math.min(travel, localY - thumbH / 2));
				startOffset = -(wantedTop / travel) * maxScroll;
				get_native()?.scrollTo(id, 0, startOffset);
				reportOffsetRange(-startOffset, viewport);
			}
		}

		drag = {
			startY: e.y,
			startOffset,
			maxScroll,
			travel,
			viewport,
			pastEnd: startOffset <= -maxScroll + 1
		};
	}

	function dragStrip(e: GpuixEvent) {
		if (drag === null) return;
		if (e.pressedButton == null || e.y === undefined) {
			releaseStrip();
			return;
		}
		const id = listNode?.nativeId;
		if (id == null) return;

		const rawOffset = drag.startOffset - ((e.y - drag.startY) / drag.travel) * drag.maxScroll;
		const offset = Math.min(0, rawOffset);
		drag.pastEnd = offset <= -drag.maxScroll + 1;
		get_native()?.scrollTo(id, 0, offset);
		reportOffsetRange(Math.min(drag.maxScroll, -offset), drag.viewport);
	}

	function releaseStrip() {
		if (drag !== null && drag.pastEnd && listNode?.nativeId != null) {
			get_native()?.scrollToItem(listNode.nativeId, items.length);
		}
		drag = null;
	}
</script>

<div class="frame">
	<virtual-list
		{@attach (node: ShadowNode) => {
			listNode = node;
			return () => {
				listNode = null;
			};
		}}
		class="list"
		class:hot={stripHovered || drag !== null}
		style="padding: {pad}"
		estimatedItemHeight={rowHeight}
		testId={testid}
		onvisiblerange={handleVisibleRange}
	>
		{#each items as item, index (keyOf(item))}
			{@render row(item, index)}
		{/each}
	</virtual-list>
	<div
		class="strip"
		{@attach (node: ShadowNode) => {
			stripNode = node;
			return () => {
				stripNode = null;
			};
		}}
		onmousedown={grabStrip}
		onmousemove={dragStrip}
		onmouseup={releaseStrip}
		onmouseenter={() => {
			if (canScroll()) stripHovered = true;
		}}
		onmouseleave={() => {
			if (stripHovered) stripHovered = false;
		}}
	></div>
</div>

<style>
	.frame {
		position: relative;
		display: flex;
		flex-direction: column;
		flex-grow: 1;
		min-height: 0;
		min-width: 0;
	}
	.list {
		display: flex;
		flex-direction: column;
		flex-grow: 1;
		min-height: 0;
		min-width: 0;
		scrollbar-width: 8px;
		scrollbar-color: var(--scroller-thumb, #c4c4be);
	}
	.list.hot {
		scrollbar-color: var(--scroller-thumb-hover, #9c9c95);
	}
	.strip {
		position: absolute;
		top: 0;
		right: 0;
		bottom: 0;
		width: 10px;
		cursor: default;
		user-select: none;
	}
</style>
