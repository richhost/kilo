<script lang="ts">
	import { read_native, set_image_pixels, type GpuixEvent, type ShadowNode } from 'gpuix-svelte';
	import { Icon } from 'gpuix-svelte-ui';
	import { activates } from 'gpuix-svelte-ui/keys';
	import { own_hitbox } from 'gpuix-svelte-ui/shared';
	import { bytes, parentFolderName, savedPercent } from '../core/paths.ts';
	import type { Row } from '../core/types.ts';
	import { retryRow, showFile } from '../state/actions.ts';
	import { getThumbPixels } from '../state/thumbs.ts';
	import { APP_ICONS } from './icons.ts';
	import PillButton from './PillButton.svelte';

	const {
		file,
		visible = true,
		menuOpen = false,
		onopenmenu
	}: {
		file: Row;
		visible?: boolean;
		menuOpen?: boolean;
		onopenmenu: (file: Row, pos: { x: number; y: number } | null) => void;
	} = $props();

	let ready = $state(false);
	let image: ShadowNode | null = null;
	let moreWrap: ShadowNode | null = null;
	let loadedKey = '';

	const filepath = $derived(file.filepath);
	const name = $derived(file.filepath.split(/[/\\]/).pop() ?? file.filepath);
	const parentDir = $derived(parentFolderName(file.filepath));
	const percent = $derived(
		file.status === 'completed' ? savedPercent(file.fileSize, file.outSize) : null
	);

	const extLabel = (ext: string) => {
		const key = ext.toLowerCase();
		if (key === 'jpg' || key === 'jpeg') return 'JPG';
		if (key === 'png') return 'PNG';
		if (key === 'webp') return 'WebP';
		if (key === 'avif') return 'AVIF';
		if (key === 'gif') return 'GIF';
		return ext.toUpperCase();
	};

	const fromLabel = $derived(extLabel(file.extname));
	const toLabel = $derived(extLabel(file.targetExtname));
	const converted = $derived(fromLabel !== toLabel);
	const percentLabel = $derived.by(() => {
		if (percent === null) return '';
		const abs = Math.abs(percent);
		if (percent > 0) return `−${abs}%`;
		if (percent < 0) return `+${abs}%`;
		return '0%';
	});

	const openContextMenu = (e?: GpuixEvent) => {
		if (e?.x !== undefined && e?.y !== undefined) {
			onopenmenu(file, { x: e.x, y: e.y });
			return;
		}
		const id = moreWrap?.nativeId;
		const box = id == null ? null : read_native((native) => native.getElementBounds(id));
		onopenmenu(file, box ? { x: box.x + box.width, y: box.y + box.height } : null);
	};

	$effect(() => {
		if (!visible || !ready || !image) return;
		const targetPath = filepath;
		const key = `${targetPath}:${file.token}`;
		if (loadedKey === key) return;
		const node = image;
		let alive = true;
		void getThumbPixels(targetPath, () => alive).then((thumb) => {
			if (!alive || !thumb) return;
			loadedKey = key;
			set_image_pixels(node, thumb.width, thumb.height, thumb.pixels, 'rgba');
		});
		return () => {
			alive = false;
		};
	});
</script>

<div
	class="row"
	class:open={menuOpen}
	onauxclick={(e) => {
		if (e.button === 2) openContextMenu(e);
	}}
	onclick={(e) => {
		if (e.modifiers?.ctrl) openContextMenu(e);
	}}
>
	<div class="frame">
		<img
			class="thumb"
			alt=""
			{@attach (node) => {
				image = node;
				ready = true;
				return () => {
					image = null;
					ready = false;
					loadedKey = '';
				};
			}}
		/>
	</div>

	<div class="meta">
		<div class="title">
			<div class="name">{name}</div>
			{#if parentDir}
				<div class="folder">{parentDir}</div>
			{/if}
		</div>
		<div class="sub">
			{#if converted}
				<div class="fmt">{fromLabel} →</div>
				<div class="fmt changed">{toLabel}</div>
			{:else}
				<div class="fmt">{fromLabel} → {toLabel}</div>
			{/if}
			{#if file.status === 'failed'}
				<div class="fail">{file.error || 'Failed'}</div>
			{/if}
		</div>
	</div>

	<div class="result">
		{#if file.status === 'completed'}
			<div class="sizes">{bytes(file.fileSize)} → {bytes(file.outSize)}</div>
			<div
				class="pill"
				class:saved={percent !== null && percent > 0}
				class:grew={percent !== null && percent < 0}
			>
				{percentLabel}
			</div>
		{:else if file.status === 'failed'}
			<PillButton size="sm" variant="soft" onclick={() => retryRow(file)}>
				<Icon source={APP_ICONS.refresh} size={13} />
				Retry
			</PillButton>
		{:else}
			<div class="wait-pill">Working</div>
		{/if}
	</div>

	<div class="row-actions">
		{#if file.status === 'completed'}
			<div
				class="act"
				role="button"
				aria-label="Show in folder"
				tabindex="0"
				{...own_hitbox}
				onclick={() => showFile(file)}
				onkeydown={(e) => activates(e) && showFile(file)}
			>
				<Icon source={APP_ICONS.folder} size={14} />
			</div>
		{/if}

		<div
			class="act"
			role="button"
			aria-label="File actions"
			tabindex="0"
			{...own_hitbox}
			{@attach (node: ShadowNode) => {
				moreWrap = node;
				return () => {
					moreWrap = null;
				};
			}}
			onclick={openContextMenu}
			onkeydown={(e) => activates(e) && openContextMenu()}
		>
			<Icon source={APP_ICONS.more} size={14} />
		</div>
	</div>
</div>

<style>
	.row {
		display: flex;
		flex-direction: row;
		align-items: center;
		gap: 10px;
		height: 58px;
		box-sizing: border-box;
		margin-bottom: 3px;
		padding: 8px 10px;
		border-radius: 9px;
	}
	.row:hover {
		background-color: var(--ui-raised);
	}
	.open {
		background-color: var(--ui-raised);
	}
	.open:hover {
		background-color: var(--ui-raised);
	}
	.frame {
		display: flex;
		align-items: center;
		justify-content: center;
		width: 36px;
		height: 36px;
		border-radius: 6px;
		border-width: 1px;
		border-style: solid;
		border-color: var(--ui-border);
		flex-shrink: 0;
		overflow: hidden;
		pointer-events: none;
		background-color: var(--ui-raised);
	}
	.thumb {
		width: 36px;
		height: 36px;
	}
	.meta {
		display: flex;
		flex-direction: column;
		gap: 3px;
		flex-grow: 1;
		width: 0;
		min-width: 0;
	}
	.title {
		display: flex;
		flex-direction: row;
		align-items: center;
		gap: 6px;
		min-width: 0;
		overflow: hidden;
	}
	.name {
		flex-shrink: 1;
		min-width: 0;
		overflow: hidden;
		font-size: 13px;
		font-weight: 500;
		white-space: nowrap;
		text-overflow: ellipsis;
		color: var(--ui-ink);
	}
	.folder {
		flex-shrink: 0;
		max-width: 140px;
		overflow: hidden;
		font-size: 11px;
		white-space: nowrap;
		text-overflow: ellipsis;
		color: var(--ui-muted);
	}
	.sub {
		display: flex;
		flex-direction: row;
		align-items: center;
		gap: 4px;
		min-width: 0;
		overflow: hidden;
	}
	.fmt {
		flex-shrink: 0;
		font-family: var(--ui-mono);
		font-size: 11px;
		white-space: nowrap;
		color: var(--ui-muted);
	}
	.changed {
		font-weight: 600;
		color: var(--ui-ink);
	}
	.result {
		display: flex;
		flex-direction: row;
		align-items: center;
		gap: 8px;
		flex-shrink: 0;
	}
	.row-actions {
		display: flex;
		flex-direction: row;
		align-items: center;
		gap: 2px;
		flex-shrink: 0;
	}
	.act {
		display: flex;
		align-items: center;
		justify-content: center;
		width: 28px;
		height: 28px;
		border-radius: 999px;
		color: var(--ui-muted);
		cursor: pointer;
		user-select: none;
	}
	.act:hover {
		background-color: var(--ui-raised-hover);
		color: var(--ui-ink);
	}
	.act:active {
		background-color: var(--ui-border-strong);
		color: var(--ui-ink);
	}
	.act:focus-visible {
		outline-width: 2px;
		outline-color: var(--ui-ink);
		outline-offset: 2px;
	}
	.sizes {
		flex-shrink: 0;
		font-family: var(--ui-mono);
		font-size: 12px;
		white-space: nowrap;
		color: var(--ui-muted);
	}
	.pill,
	.wait-pill {
		flex-shrink: 0;
		padding: 2px 8px;
		border-radius: 999px;
		font-family: var(--ui-mono);
		font-size: 11px;
		font-weight: 600;
		white-space: nowrap;
		pointer-events: none;
		background-color: var(--ui-raised);
		color: var(--ui-muted);
	}
	.saved {
		background-color: var(--ui-success-wash);
		color: var(--ui-success);
	}
	.grew {
		background-color: var(--ui-warning-wash);
		color: var(--ui-warning);
	}
	.fail {
		flex-grow: 1;
		width: 0;
		overflow: hidden;
		font-size: 11px;
		white-space: nowrap;
		text-overflow: ellipsis;
		color: var(--ui-danger);
	}
</style>
