<script lang="ts">
	import { set_image, type ShadowNode } from 'gpuix-svelte';
	import { Icon, Tooltip } from 'gpuix-svelte-ui';
	import { isSamePath } from '../core/paths.ts';
	import type { Row } from '../core/types.ts';
	import { hasClipboardSupport } from '../platform/desktop.ts';
	import {
		clearCurrent,
		compressAgain,
		copyFile,
		deleteOutput,
		ingest,
		openFiles,
		openFolder,
		pasteFromClipboard,
		removeRow,
		retryRow,
		showFile
	} from '../state/actions.ts';
	import { currentSpace, rowsOf, ui } from '../state/spaces.svelte.ts';
	import FadeMenu from './FadeMenu.svelte';
	import FileRow from './FileRow.svelte';
	import PillButton from './PillButton.svelte';
	import VirtualList from './VirtualList.svelte';
	import { APP_ICONS, emptyIllustrationSvg } from './icons.ts';

	const space = $derived(currentSpace());
	const rows = $derived(space ? rowsOf(space.id) : []);

	const ROW_HEIGHT = 61;
	const THUMB_OVERSCAN = 6;
	const INITIAL_THUMB_END = 36;

	let loadStart = $state(0);
	let loadEnd = $state(INITIAL_THUMB_END);

	const handleVisibleRange = (start: number, end: number) => {
		const nextStart = Math.max(0, start - THUMB_OVERSCAN);
		const nextEnd = end + THUMB_OVERSCAN;
		if (nextStart !== loadStart) loadStart = nextStart;
		if (nextEnd !== loadEnd) loadEnd = nextEnd;
	};

	$effect(() => {
		if (rows.length === 0) {
			loadStart = 0;
			loadEnd = INITIAL_THUMB_END;
		}
	});

	const mod = process.platform === 'darwin' ? '⌘' : 'Ctrl+';
	const shortcutHint = `${mod}O`;
	const folderShortcut = `${mod}Shift+O`;
	const pasteShortcut = `${mod}V`;
	const compressShortcut = `${mod}Enter`;
	const illustrationBytes = $derived(new TextEncoder().encode(emptyIllustrationSvg(ui.dark)));

	let spotReady = $state(false);
	let spotNode: ShadowNode | null = null;
	let openMenuOpen = $state(false);
	let menuOpen = $state(false);
	let menuPos = $state<{ x: number; y: number } | null>(null);
	let menuTarget = $state<Row | null>(null);
	const canCopy = hasClipboardSupport();

	const openMenuItems = [
		{
			label: 'Open files',
			shortcut: shortcutHint,
			onselect: () => void openFiles()
		},
		{
			label: 'Open folder',
			shortcut: folderShortcut,
			onselect: () => void openFolder()
		},
		{ separator: true as const },
		{
			label: 'Paste from clipboard',
			shortcut: pasteShortcut,
			onselect: () => void pasteFromClipboard()
		}
	];

	const activeMenuFile = $derived(
		menuTarget
			? (rows.find(
					(row) => row.spaceId === menuTarget?.spaceId && row.filepath === menuTarget?.filepath
				) ?? menuTarget)
			: null
	);

	const openRowMenu = (file: Row, pos: { x: number; y: number } | null) => {
		if (!pos) return;
		menuTarget = file;
		menuPos = pos;
		menuOpen = true;
	};

	const closeRowMenu = () => {
		menuOpen = false;
	};

	const menuItems = $derived.by(() => {
		const target = activeMenuFile;
		if (!target) return [];
		const overwritesSource = isSamePath(target.filepath, target.outputPath);
		return [
			{
				label: 'Show in folder',
				disabled: target.status !== 'completed',
				onselect: () => showFile(target)
			},
			{
				label: 'Copy',
				disabled: target.status !== 'completed' || !canCopy,
				onselect: () => copyFile(target)
			},
			{
				label: 'Retry',
				disabled: target.status === 'processing',
				onselect: () => retryRow(target)
			},
			{ label: 'Remove', onselect: () => removeRow(target) },
			{ separator: true as const },
			{
				label: 'Delete',
				danger: true,
				disabled: target.status !== 'completed' || overwritesSource,
				onselect: () => deleteOutput(target)
			}
		];
	});

	$effect(() => {
		if (!spotReady || !spotNode) return;
		set_image(spotNode, illustrationBytes);
	});
</script>

<div class="stage" testid="stage" onfiledrop={(event) => ingest(event.paths ?? [])}>
	<div class="bar">
		<div class="actions">
			<FadeMenu
				open={openMenuOpen}
				items={openMenuItems}
				side="bottom"
				align="start"
				testid="open-menu"
				onclose={() => (openMenuOpen = false)}
			>
				<PillButton
					size="sm"
					variant={rows.length === 0 ? 'ghost' : 'soft'}
					testid="open-menu-trigger"
					onclick={() => (openMenuOpen = !openMenuOpen)}
				>
					<Icon source={APP_ICONS.files} size={14} />
					Open
					<Icon name="chevron-down" size={13} />
				</PillButton>
			</FadeMenu>
		</div>
		<div class="spacer"></div>
		<div class="actions">
			<Tooltip content={`Compress all (${compressShortcut})`} side="bottom" align="end">
				{#snippet children(hover, focus)}
					<PillButton
						size="sm"
						testid="compress-btn"
						variant={rows.length > 0 ? 'ink' : 'soft'}
						disabled={rows.length === 0}
						onclick={compressAgain}
						{...hover}
						{...focus}
					>
						<Icon source={APP_ICONS.play} size={13} />
						Compress
					</PillButton>
				{/snippet}
			</Tooltip>
			<PillButton
				size="sm"
				variant="ghost"
				testid="clear-btn"
				disabled={rows.length === 0}
				onclick={clearCurrent}
			>
				Clear
			</PillButton>
		</div>
	</div>

	{#if rows.length === 0}
		<div class="empty">
			<div class="editorial">
				<div class="headline">
					<div class="headline-main">No images yet.</div>
					<div class="headline-sub">Drop images here</div>
				</div>
				<img
					class="spot"
					alt=""
					{@attach (node) => {
						spotNode = node;
						spotReady = true;
						return () => {
							spotNode = null;
							spotReady = false;
						};
					}}
				/>
				<div class="copy">
					Drag files or folders onto this canvas, or press {shortcutHint}. Supports JPG, PNG, WebP,
					AVIF, and GIF.
				</div>
				<div class="cta">
					<PillButton size="md" variant="ink" onclick={openFiles}>
						Open files
						<Icon source={APP_ICONS.arrowRight} size={14} />
					</PillButton>
				</div>
			</div>
		</div>
	{:else}
		<VirtualList
			items={rows}
			rowHeight={ROW_HEIGHT}
			keyOf={(file) => `${file.spaceId}:${file.filepath}`}
			pad="8px 16px 8px 14px"
			padY={8}
			resetKey={space?.id ?? ''}
			onrange={handleVisibleRange}
		>
			{#snippet row(file, index)}
				<FileRow
					{file}
					visible={index >= loadStart && index < loadEnd}
					menuOpen={
						menuOpen &&
						activeMenuFile?.spaceId === file.spaceId &&
						activeMenuFile?.filepath === file.filepath
					}
					onopenmenu={openRowMenu}
				/>
			{/snippet}
		</VirtualList>
	{/if}

	<FadeMenu open={menuOpen} items={menuItems} position={menuPos} onclose={closeRowMenu} align="end">
		<div class="menu-anchor"></div>
	</FadeMenu>
</div>

<style>
	.stage {
		display: flex;
		flex-direction: column;
		flex-grow: 1;
		width: 0;
		height: 100%;
		min-height: 0;
		overflow: hidden;
		background-color: var(--surface-stage);
	}
	.bar {
		display: flex;
		flex-direction: row;
		align-items: center;
		gap: 8px;
		height: 48px;
		flex-shrink: 0;
		padding: 0 12px;
		border-bottom-width: 1px;
		border-bottom-style: solid;
		border-bottom-color: var(--ui-border);
	}
	.actions {
		display: flex;
		flex-direction: row;
		align-items: center;
		gap: 6px;
		flex-shrink: 0;
	}
	.spacer {
		flex-grow: 1;
	}
	.empty {
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		flex-grow: 1;
		padding: 24px 32px 44px;
	}
	.editorial {
		display: flex;
		flex-direction: column;
		align-items: flex-start;
		width: 332px;
	}
	.headline {
		display: flex;
		flex-direction: column;
		gap: 1px;
	}
	.headline-main {
		font-size: 22px;
		line-height: 28px;
		font-weight: 600;
		color: var(--ui-ink);
	}
	.headline-sub {
		font-size: 22px;
		line-height: 28px;
		font-weight: 500;
		color: var(--ui-muted);
	}
	.spot {
		width: 184px;
		height: 136px;
		flex-shrink: 0;
		margin-top: 22px;
		margin-bottom: 16px;
	}
	.copy {
		font-size: 13px;
		line-height: 19px;
		color: var(--ui-muted);
		margin-bottom: 18px;
	}
	.cta {
		display: flex;
		flex-direction: row;
		align-items: center;
	}
	.menu-anchor {
		width: 0;
		height: 0;
	}
</style>
