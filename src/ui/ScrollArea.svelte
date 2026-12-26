<script lang="ts">
	import type { Snippet } from 'svelte';
	import { get_native, read_native, type GpuixEvent, type ShadowNode } from 'gpuix-svelte';

	const {
		children,
		gap = 8,
		pad = '0',
		stripTop = 0
	}: {
		children: Snippet;
		gap?: number;
		pad?: string;
		stripTop?: number;
	} = $props();

	const NATIVE_THUMB_MIN = 20;

	let column: ShadowNode | null = null;
	let stripNode: ShadowNode | null = null;
	let stripHovered = $state(false);
	let drag = $state<{
		startY: number;
		startOffset: number;
		maxScroll: number;
		travel: number;
	} | null>(null);

	function verticalPadding(padText: string): number {
		const parts = padText
			.trim()
			.split(/\s+/)
			.filter(Boolean)
			.map((token) => Number.parseFloat(token));
		if (parts.length === 0 || parts.some((n) => !Number.isFinite(n))) return 0;
		if (parts.length === 1) return parts[0] * 2;
		if (parts.length === 2) return parts[0] * 2;
		return parts[0] + parts[2];
	}

	function measureColumn(col: ShadowNode): {
		viewport: number;
		total: number;
		offset: number;
	} | null {
		const id = col.nativeId;
		if (id == null) return null;
		return read_native((native) => {
			const colBox = native.getElementBounds(id);
			const at = native.getScrollOffset(id);
			if (!colBox || !at || colBox.height <= 0) return null;

			let contentH = 0;
			let count = 0;
			const visit = (node: ShadowNode | null) => {
				for (let c = node; c; c = c.next) {
					if (c.nativeId != null) {
						const box = native.getElementBounds(c.nativeId);
						if (box && box.height > 0) {
							contentH += box.height;
							count++;
						}
					} else if (c.first) {
						visit(c.first);
					}
				}
			};
			visit(col.first);
			if (count > 1) contentH += (count - 1) * gap;
			contentH += verticalPadding(pad);

			return {
				viewport: colBox.height,
				total: Math.max(contentH, -at[1] + colBox.height),
				offset: at[1]
			};
		});
	}

	function grabStrip(e: GpuixEvent) {
		if (e.button !== 0 || e.y === undefined || !column || column.nativeId == null) return;
		const m = measureColumn(column);
		if (!m) return;

		const maxScroll = m.total - m.viewport;
		if (maxScroll <= 0.5) return;

		const thumbH = Math.min(
			m.viewport,
			Math.max(NATIVE_THUMB_MIN, (m.viewport * m.viewport) / m.total)
		);
		const travel = m.viewport - thumbH;
		if (travel <= 0) return;

		const id = column.nativeId;
		const stripId = stripNode?.nativeId;
		const box = stripId == null ? null : read_native((n) => n.getElementBounds(stripId));
		let startOffset = m.offset;
		if (box) {
			const localY = e.y - box.y;
			const thumbTop = Math.max(0, Math.min(travel, (-m.offset / maxScroll) * travel));
			if (localY < thumbTop - 4 || localY > thumbTop + thumbH + 4) {
				const wantedTop = Math.max(0, Math.min(travel, localY - thumbH / 2));
				startOffset = -(wantedTop / travel) * maxScroll;
				get_native()?.scrollTo(id, 0, startOffset);
			}
		}

		drag = { startY: e.y, startOffset, maxScroll, travel };
	}

	function dragStrip(e: GpuixEvent) {
		if (drag === null) return;
		if (e.pressedButton == null || e.y === undefined) {
			releaseStrip();
			return;
		}
		const id = column?.nativeId;
		if (id == null) return;
		const offset = Math.max(
			-drag.maxScroll,
			Math.min(0, drag.startOffset - ((e.y - drag.startY) / drag.travel) * drag.maxScroll)
		);
		get_native()?.scrollTo(id, 0, offset);
	}

	function releaseStrip() {
		drag = null;
	}
</script>

<div
	{@attach (node: ShadowNode) => {
		column = node;
		return () => {
			column = null;
		};
	}}
	class="column"
	class:hot={stripHovered || drag !== null}
	style="gap: {gap}px; padding: {pad}"
>
	{@render children()}
</div>

<div
	class="strip"
	style:top="{stripTop}px"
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
		const m = column ? measureColumn(column) : null;
		if (m && m.total > m.viewport + 0.5) stripHovered = true;
	}}
	onmouseleave={() => {
		if (stripHovered) stripHovered = false;
	}}
></div>

<style>
	.column {
		display: flex;
		flex-direction: column;
		flex-grow: 1;
		min-height: 0;
		overflow-y: scroll;
		scrollbar-width: 8px;
		scrollbar-color: var(--scroller-thumb, #c4c4be);
	}
	.column.hot {
		scrollbar-color: var(--scroller-thumb-hover, #9c9c95);
	}
	.strip {
		position: absolute;
		right: 0;
		bottom: 0;
		width: 10px;
		cursor: default;
		user-select: none;
	}
</style>
