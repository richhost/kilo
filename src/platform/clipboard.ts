import path from 'node:path';
import { getOriginalWaylandDisplay } from './titlebar.ts';

const MAC_CLIPBOARD_JXA = `
ObjC.import('AppKit');
ObjC.import('Foundation');
const raw = ObjC.unwrap($.NSProcessInfo.processInfo.environment.objectForKey("KILO_CLIPBOARD_PATHS"));
const paths = JSON.parse(raw || "[]");
const urls = $.NSMutableArray.alloc.init;
for (const p of paths) {
  urls.addObject($.NSURL.fileURLWithPath(p));
}
const pb = $.NSPasteboard.generalPasteboard;
pb.clearContents;
if (!pb.writeObjects(urls)) {
  throw new Error("Failed to write file URLs to NSPasteboard.");
}
`;

// Win32 clipboard constants for CF_HDROP, CF_DIB, CF_DIBV5, and movable global memory.
const CF_DIB = 8;
const CF_HDROP = 15;
const CF_DIBV5 = 17;
const GHND = 0x0042;
const DROPFILES_SIZE = 20;

export type ClipboardPayload =
	| { kind: 'files'; paths: string[] }
	| { kind: 'image'; buffer: Buffer; ext: 'png' }
	| null;

type Win32Clipboard = {
	writeFilePaths: (filepaths: string[]) => Promise<void>;
	readPayload: () => Promise<ClipboardPayload | { kind: 'dib' }>;
};

let win32Clipboard: Win32Clipboard | null | 'unavailable' = null;
let win32InitPromise: Promise<Win32Clipboard | null> | null = null;

function buildDropFilesPayload(filepaths: string[]): Buffer {
	const pathsBuffer = Buffer.from(`${filepaths.join('\0')}\0\0`, 'utf16le');
	const payload = Buffer.alloc(DROPFILES_SIZE + pathsBuffer.byteLength);
	payload.writeUInt32LE(DROPFILES_SIZE, 0); // pFiles
	payload.writeUInt32LE(1, 16); // fWide = TRUE (UTF-16LE)
	pathsBuffer.copy(payload, DROPFILES_SIZE);
	return payload;
}

export function parseDropFilesPayload(payload: Buffer): string[] {
	if (payload.byteLength < DROPFILES_SIZE) return [];
	const offset = payload.readUInt32LE(0);
	const fWide = payload.readUInt32LE(16) !== 0;
	if (offset >= payload.byteLength) return [];
	const slice = payload.subarray(offset);
	const decoded = fWide ? slice.toString('utf16le') : slice.toString('latin1');
	const paths: string[] = [];
	for (const entry of decoded.split('\0')) {
		if (!entry) break;
		paths.push(entry);
	}
	return paths;
}

export function parseUriList(text: string): string[] {
	const paths: string[] = [];
	for (const rawLine of text.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line || line.startsWith('#')) continue;
		if (line.startsWith('file://')) {
			try {
				paths.push(Bun.fileURLToPath(line));
			} catch {
				// Skip malformed file URI entries.
			}
		} else {
			paths.push(line);
		}
	}
	return paths;
}

const isEnoent = (error: unknown): boolean =>
	typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';

async function runCommand(
	command: string,
	args: string[],
	options?: { env?: Record<string, string | undefined>; windowsHide?: boolean }
): Promise<void> {
	const proc = Bun.spawn([command, ...args], {
		stdin: 'ignore',
		stdout: 'ignore',
		stderr: 'pipe',
		...(options?.env ? { env: options.env } : {}),
		...(options?.windowsHide !== undefined ? { windowsHide: options.windowsHide } : {})
	});
	const [code, stderrText] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
	if (code !== 0) {
		throw new Error(stderrText.trim() || `${command} exited with code ${code}.`);
	}
}

async function initWin32Clipboard(): Promise<Win32Clipboard | null> {
	try {
		const { dlopen, FFIType, ptr, toArrayBuffer } = await import('bun:ffi');

		const user32 = dlopen('user32.dll', {
			OpenClipboard: { args: [FFIType.ptr], returns: FFIType.i32 },
			EmptyClipboard: { args: [], returns: FFIType.i32 },
			GetClipboardData: { args: [FFIType.u32], returns: FFIType.ptr },
			SetClipboardData: { args: [FFIType.u32, FFIType.ptr], returns: FFIType.ptr },
			CloseClipboard: { args: [], returns: FFIType.i32 },
			IsClipboardFormatAvailable: { args: [FFIType.u32], returns: FFIType.i32 },
			RegisterClipboardFormatW: { args: [FFIType.ptr], returns: FFIType.u32 }
		} as const);

		const kernel32 = dlopen('kernel32.dll', {
			GlobalAlloc: { args: [FFIType.u32, FFIType.u64], returns: FFIType.ptr },
			GlobalSize: { args: [FFIType.ptr], returns: FFIType.u64 },
			GlobalLock: { args: [FFIType.ptr], returns: FFIType.ptr },
			GlobalUnlock: { args: [FFIType.ptr], returns: FFIType.i32 },
			GlobalFree: { args: [FFIType.ptr], returns: FFIType.ptr },
			RtlMoveMemory: { args: [FFIType.ptr, FFIType.ptr, FFIType.u64], returns: FFIType.void }
		} as const);

		const pngFormatName = Buffer.from('PNG\0', 'utf16le');
		const pngFormat = user32.symbols.RegisterClipboardFormatW(ptr(pngFormatName));

		const openWithRetry = async (): Promise<boolean> => {
			for (let attempt = 0; attempt < 5; attempt++) {
				if (user32.symbols.OpenClipboard(0n) !== 0) return true;
				if (attempt < 4) await Bun.sleep(15);
			}
			return false;
		};

		const readFormatBytes = (format: number): Buffer | null => {
			const hMem = user32.symbols.GetClipboardData(format);
			if (!hMem) return null;
			const size = Number(kernel32.symbols.GlobalSize(hMem));
			if (!Number.isFinite(size) || size <= 0) return null;
			const locked = kernel32.symbols.GlobalLock(hMem);
			if (!locked) return null;
			try {
				const view = new Uint8Array(toArrayBuffer(locked, 0, size));
				return Buffer.from(view);
			} finally {
				kernel32.symbols.GlobalUnlock(hMem);
			}
		};

		const instance: Win32Clipboard = {
			async writeFilePaths(filepaths) {
				const payload = buildDropFilesPayload(filepaths);
				const hMem = kernel32.symbols.GlobalAlloc(GHND, BigInt(payload.byteLength));
				if (!hMem) {
					throw new Error('GlobalAlloc failed while preparing clipboard data.');
				}

				const locked = kernel32.symbols.GlobalLock(hMem);
				if (!locked) {
					kernel32.symbols.GlobalFree(hMem);
					throw new Error('GlobalLock failed while preparing clipboard data.');
				}
				try {
					kernel32.symbols.RtlMoveMemory(locked, ptr(payload), BigInt(payload.byteLength));
				} finally {
					kernel32.symbols.GlobalUnlock(hMem);
				}

				const opened = await openWithRetry();
				if (!opened) {
					kernel32.symbols.GlobalFree(hMem);
					throw new Error('Could not open the Windows clipboard.');
				}

				// Once SetClipboardData succeeds, the OS owns hMem; only free on failure.
				let transferred = false;
				try {
					if (user32.symbols.EmptyClipboard() === 0) {
						throw new Error('Could not empty the Windows clipboard.');
					}
					if (!user32.symbols.SetClipboardData(CF_HDROP, hMem)) {
						throw new Error('Could not write file list to the Windows clipboard.');
					}
					transferred = true;
				} finally {
					user32.symbols.CloseClipboard();
					if (!transferred) {
						kernel32.symbols.GlobalFree(hMem);
					}
				}
			},
			async readPayload() {
				const opened = await openWithRetry();
				if (!opened) return null;
				try {
					if (user32.symbols.IsClipboardFormatAvailable(CF_HDROP) !== 0) {
						const drop = readFormatBytes(CF_HDROP);
						if (drop) {
							const paths = parseDropFilesPayload(drop);
							if (paths.length > 0) return { kind: 'files', paths };
						}
					}
					if (pngFormat !== 0 && user32.symbols.IsClipboardFormatAvailable(pngFormat) !== 0) {
						const pngBytes = readFormatBytes(pngFormat);
						if (pngBytes && pngBytes.byteLength > 0) {
							return { kind: 'image', buffer: pngBytes, ext: 'png' };
						}
					}
					if (
						user32.symbols.IsClipboardFormatAvailable(CF_DIB) !== 0 ||
						user32.symbols.IsClipboardFormatAvailable(CF_DIBV5) !== 0
					) {
						return { kind: 'dib' };
					}
					return null;
				} finally {
					user32.symbols.CloseClipboard();
				}
			}
		};

		win32Clipboard = instance;
		return instance;
	} catch {
		win32Clipboard = 'unavailable';
		return null;
	}
}

async function ensureWin32Clipboard(): Promise<Win32Clipboard | null> {
	if (win32Clipboard === 'unavailable') return null;
	if (win32Clipboard !== null) return win32Clipboard;
	if (!win32InitPromise) win32InitPromise = initWin32Clipboard();
	return win32InitPromise;
}

async function copyWindowsFallback(filepaths: string[]): Promise<void> {
	const script =
		"$ErrorActionPreference = 'Stop'; Add-Type -AssemblyName System.Windows.Forms; $files = New-Object System.Collections.Specialized.StringCollection; foreach ($p in @(ConvertFrom-Json $env:KILO_CLIPBOARD_PATHS)) { [void]$files.Add([string]$p) }; [System.Windows.Forms.Clipboard]::SetFileDropList($files)";
	const args = ['-NoProfile', '-NonInteractive', '-STA', '-Command', script];
	const env = { ...Bun.env, KILO_CLIPBOARD_PATHS: JSON.stringify(filepaths) };
	try {
		await runCommand('powershell.exe', args, { windowsHide: true, env });
	} catch (error) {
		if (isEnoent(error)) {
			await runCommand('pwsh', args, { windowsHide: true, env });
			return;
		}
		throw error;
	}
}

type LinuxClipboardTool = 'wl-copy' | 'xclip';

function findLinuxClipboardTool(): LinuxClipboardTool | null {
	const waylandDisplay = Bun.env.WAYLAND_DISPLAY || getOriginalWaylandDisplay();
	const candidates: LinuxClipboardTool[] = waylandDisplay
		? ['wl-copy', 'xclip']
		: ['xclip', 'wl-copy'];
	return candidates.find((tool) => Bun.which(tool) !== null) ?? null;
}

async function writeToSpawnStdin(
	command: string,
	args: string[],
	input: string,
	env?: Record<string, string | undefined>
): Promise<void> {
	// Ignore stdout/stderr so clipboard daemons spawned by wl-copy/xclip do not keep the pipe open.
	const proc = Bun.spawn([command, ...args], {
		stdin: new TextEncoder().encode(input),
		stdout: 'ignore',
		stderr: 'ignore',
		...(env ? { env } : {})
	});
	const code = await proc.exited;
	if (code !== 0) {
		throw new Error(`${command} exited with code ${code}.`);
	}
}

export const hasClipboardSupport = (): boolean => {
	if (process.platform === 'darwin' || process.platform === 'win32') return true;
	return Boolean(findLinuxClipboardTool());
};

export const copyFilePaths = async (filepaths: string[]): Promise<void> => {
	if (filepaths.length === 0) {
		throw new Error('At least one file path is required to copy to the clipboard.');
	}
	const resolved = filepaths.map((filepath) => path.resolve(filepath));

	if (process.platform === 'darwin') {
		await runCommand('osascript', ['-l', 'JavaScript', '-e', MAC_CLIPBOARD_JXA], {
			env: { ...Bun.env, KILO_CLIPBOARD_PATHS: JSON.stringify(resolved) }
		});
		return;
	}

	if (process.platform === 'win32') {
		const nativeClipboard = await ensureWin32Clipboard();
		if (nativeClipboard) {
			try {
				await nativeClipboard.writeFilePaths(resolved);
				return;
			} catch {
				// Fall back to PowerShell STA clipboard if native Win32 open/write fails transiently.
			}
		}
		await copyWindowsFallback(resolved);
		return;
	}

	const tool = findLinuxClipboardTool();
	if (!tool) {
		throw new Error('Clipboard requires wl-copy or xclip on Linux.');
	}
	const uriList = `${resolved.map((p) => Bun.pathToFileURL(p).href).join('\r\n')}\r\n`;
	const args =
		tool === 'wl-copy'
			? ['--type', 'text/uri-list']
			: ['-selection', 'clipboard', '-t', 'text/uri-list', '-i'];
	const waylandDisplay = getOriginalWaylandDisplay();
	const spawnEnv =
		tool === 'wl-copy' && !Bun.env.WAYLAND_DISPLAY && waylandDisplay
			? { ...Bun.env, WAYLAND_DISPLAY: waylandDisplay }
			: undefined;
	await writeToSpawnStdin(tool, args, uriList, spawnEnv);
};

export const copyFilePath = (filepath: string): Promise<void> => copyFilePaths([filepath]);

async function runCommandCapture(
	command: string,
	args: string[],
	options?: { env?: Record<string, string | undefined>; windowsHide?: boolean }
): Promise<{ code: number; stdout: Buffer }> {
	const proc = Bun.spawn([command, ...args], {
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'ignore',
		...(options?.env ? { env: options.env } : {}),
		...(options?.windowsHide !== undefined ? { windowsHide: options.windowsHide } : {})
	});
	const [code, stdoutArr] = await Promise.all([
		proc.exited,
		new Response(proc.stdout).arrayBuffer()
	]);
	return { code, stdout: Buffer.from(stdoutArr) };
}

async function readWindowsImageFallback(): Promise<Buffer | null> {
	const script =
		"$ErrorActionPreference = 'Stop'; Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing; $img = [System.Windows.Forms.Clipboard]::GetImage(); if ($null -eq $img) { exit 2 }; try { $ms = New-Object System.IO.MemoryStream; $img.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png); [Console]::Write([Convert]::ToBase64String($ms.ToArray())) } finally { $img.Dispose() }";
	const args = ['-NoProfile', '-NonInteractive', '-STA', '-Command', script];
	try {
		const res = await runCommandCapture('powershell.exe', args, { windowsHide: true });
		if (res.code !== 0) return null;
		const b64 = res.stdout.toString('utf8').trim();
		return b64 ? Buffer.from(b64, 'base64') : null;
	} catch (error) {
		if (!isEnoent(error)) return null;
		try {
			const res = await runCommandCapture('pwsh', args, { windowsHide: true });
			if (res.code !== 0) return null;
			const b64 = res.stdout.toString('utf8').trim();
			return b64 ? Buffer.from(b64, 'base64') : null;
		} catch {
			return null;
		}
	}
}

const MAC_READ_CLIPBOARD_JXA = `
ObjC.import('AppKit');
ObjC.import('Foundation');
const pb = $.NSPasteboard.generalPasteboard;
const urls = pb.readObjectsForClassesOptions($([$.NSURL]), $({ NSPasteboardURLReadingFileURLsOnlyKey: true }));
if (urls && urls.count > 0) {
  const out = [];
  for (let i = 0; i < urls.count; i++) {
    out.push(ObjC.unwrap(urls.objectAtIndex(i).path));
  }
  JSON.stringify({ kind: 'files', paths: out });
} else {
  let pngData = pb.dataForType('public.png');
  if (!pngData) {
    const tiff = pb.dataForType('public.tiff');
    if (tiff) {
      const rep = $.NSBitmapImageRep.imageRepWithData(tiff);
      if (rep) pngData = rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $({}));
    }
  }
  if (pngData && pngData.length > 0) {
    JSON.stringify({ kind: 'image', base64: ObjC.unwrap(pngData.base64EncodedStringWithOptions(0)) });
  } else {
    JSON.stringify({ kind: 'none' });
  }
}
`;

export const readClipboardPayload = async (): Promise<ClipboardPayload> => {
	if (process.platform === 'win32') {
		const nativeClipboard = await ensureWin32Clipboard();
		if (nativeClipboard) {
			try {
				const result = await nativeClipboard.readPayload();
				if (result && result.kind !== 'dib') return result;
			} catch {
				// Fall through to PowerShell clipboard reader below.
			}
		}
		const img = await readWindowsImageFallback();
		return img && img.byteLength > 0 ? { kind: 'image', buffer: img, ext: 'png' } : null;
	}

	if (process.platform === 'darwin') {
		const res = await runCommandCapture('osascript', [
			'-l',
			'JavaScript',
			'-e',
			MAC_READ_CLIPBOARD_JXA
		]);
		if (res.code !== 0) return null;
		try {
			const parsed = JSON.parse(res.stdout.toString('utf8').trim()) as
				| { kind: 'files'; paths: string[] }
				| { kind: 'image'; base64: string }
				| { kind: 'none' };
			if (parsed.kind === 'files' && parsed.paths.length > 0) {
				return { kind: 'files', paths: parsed.paths };
			}
			if (parsed.kind === 'image' && parsed.base64) {
				return { kind: 'image', buffer: Buffer.from(parsed.base64, 'base64'), ext: 'png' };
			}
		} catch {
			return null;
		}
		return null;
	}

	const waylandDisplay = Bun.env.WAYLAND_DISPLAY || getOriginalWaylandDisplay();
	const spawnEnv =
		!Bun.env.WAYLAND_DISPLAY && waylandDisplay
			? { ...Bun.env, WAYLAND_DISPLAY: waylandDisplay }
			: undefined;

	if (Bun.which('wl-paste')) {
		const uriRes = await runCommandCapture('wl-paste', ['--type', 'text/uri-list'], {
			env: spawnEnv
		});
		if (uriRes.code === 0) {
			const paths = parseUriList(uriRes.stdout.toString('utf8'));
			if (paths.length > 0) return { kind: 'files', paths };
		}
		const imgRes = await runCommandCapture('wl-paste', ['--type', 'image/png'], { env: spawnEnv });
		if (imgRes.code === 0 && imgRes.stdout.byteLength > 0) {
			return { kind: 'image', buffer: imgRes.stdout, ext: 'png' };
		}
		return null;
	}

	if (Bun.which('xclip')) {
		const uriRes = await runCommandCapture('xclip', [
			'-selection',
			'clipboard',
			'-t',
			'text/uri-list',
			'-o'
		]);
		if (uriRes.code === 0) {
			const paths = parseUriList(uriRes.stdout.toString('utf8'));
			if (paths.length > 0) return { kind: 'files', paths };
		}
		const imgRes = await runCommandCapture('xclip', [
			'-selection',
			'clipboard',
			'-t',
			'image/png',
			'-o'
		]);
		if (imgRes.code === 0 && imgRes.stdout.byteLength > 0) {
			return { kind: 'image', buffer: imgRes.stdout, ext: 'png' };
		}
	}

	return null;
};
