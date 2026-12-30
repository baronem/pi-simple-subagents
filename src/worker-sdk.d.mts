export interface PiCompatibility {
	applyHttpProxySettings(httpProxy?: string): void;
	configureHttpDispatcher(timeoutMs?: number): void;
	takeOverStdout(): void;
}

export interface WorkerSettingsManagerLike {
	getGlobalSettings?: () => { httpProxy?: string };
	getSettings?: () => { httpProxy?: string };
	getHttpIdleTimeoutMs(): number;
}

export interface LoadedExtensionLike {
	path?: string;
	resolvedPath?: string;
	tools?: Map<string, unknown>;
}

export interface ToolCollision {
	name: string;
	entries: string[];
}

export function loadPiCompatibility(sdkEntry: string): Promise<PiCompatibility>;
export function applyPiHttpSettings(compat: PiCompatibility, settingsManager: WorkerSettingsManagerLike): void;
export function prepareRequestedEntries(entries: readonly string[], cwd?: string): string[];
export function findToolCollisions(extensions: readonly LoadedExtensionLike[]): ToolCollision[];
export function formatCollisionMessage(conflicts: readonly ToolCollision[]): string;
