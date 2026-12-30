import type { Access } from "./types.ts";

export const MANIFEST_ENV: string;
export const EXTENSIONS_REPORT_SUFFIX: string;

export interface ExpectedSelection {
	provider: string;
	modelId: string;
	thinking: string;
}

export interface WorkerManifest {
	access: Access;
	entries: string[];
	sources: Record<string, string[]>;
	missing: string[];
	marker: string;
	token: string;
	expected: ExpectedSelection;
	cwd?: string;
	agentDir?: string;
	sessionDir?: string;
	sessionFile?: string;
	projectTrusted?: boolean;
	sdkEntry?: string;
}

export interface WorkerStartupManifest extends WorkerManifest {
	cwd: string;
	agentDir: string;
	sessionFile: string;
	projectTrusted: boolean;
	sdkEntry: string;
}

export type ExtensionStartupReport =
	| { token: string; kind: "success" }
	| { token: string; kind: "load_failure"; message: string }
	| { token: string; kind: "collision"; conflicts: Array<{ name: string; entries: string[] }> };

export function validateWorkerManifest(
	value: unknown,
	options?: { requireStartup?: boolean },
): WorkerManifest;
export function readWorkerManifest(env?: NodeJS.ProcessEnv, options?: { requireStartup?: boolean }): WorkerManifest;
export function readWorkerManifest(env?: NodeJS.ProcessEnv, options: { requireStartup: true }): WorkerStartupManifest;
export function canonicalEntry(path: string): string;
export function extensionEntryId(extension: { path?: string; resolvedPath?: string }): string;
export function extensionReportPath(marker: string): string;
export function validateExtensionReport(value: unknown, expectedToken?: string): ExtensionStartupReport;
export function writeExtensionReport(marker: string, report: ExtensionStartupReport): string;
export function readExtensionReport(marker: string, expectedToken?: string): ExtensionStartupReport | undefined;
