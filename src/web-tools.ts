import { readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DefaultPackageManager, SettingsManager, type ResolvedResource } from "@earendil-works/pi-coding-agent";

/**
 * Locate the installed `pi-web-tools` extension entry through Pi package
 * metadata, without evaluating any extension or installing anything
 * (`resolve` is told to skip missing sources). Returns the entry file to
 * load explicitly in a worker with `-e`, or undefined when no enabled
 * pi-web-tools package resource exists.
 */
export interface WebToolsResolveDeps {
	cwd: string;
	agentDir: string;
	projectTrusted: boolean;
	/** Reads a package.json `name` field; injectable for tests. */
	readPackageName?: (packageRoot: string) => string | undefined;
}

const WEB_PACKAGE_NAMES = new Set(["pi-web-tools", "pi-web-tools-extension"]);

function defaultReadPackageName(packageRoot: string): string | undefined {
	try {
		const parsed = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as { name?: unknown };
		return typeof parsed.name === "string" ? parsed.name : undefined;
	} catch {
		return undefined;
	}
}

function resourceLooksLikeWebTools(
	resource: ResolvedResource,
	readPackageName: (packageRoot: string) => string | undefined,
): boolean {
	const { source } = resource.metadata;
	if (/pi-web-tools/.test(source)) return true;
	const packageRoot = resource.metadata.packageRoot;
	if (packageRoot) {
		if (basename(packageRoot) === "pi-web-tools") return true;
		const name = readPackageName(packageRoot);
		if (name && WEB_PACKAGE_NAMES.has(name)) return true;
	}
	// Top-level extension path pointing inside a pi-web-tools directory.
	const parent = basename(dirname(resource.path));
	if (parent === "pi-web-tools") return true;
	return false;
}

export function findWebToolsEntry(
	resources: readonly ResolvedResource[],
	readPackageName: (packageRoot: string) => string | undefined = defaultReadPackageName,
): string | undefined {
	for (const resource of resources) {
		if (!resource.enabled) continue;
		if (resourceLooksLikeWebTools(resource, readPackageName)) return resource.path;
	}
	return undefined;
}

export async function resolveWebToolsEntry(deps: WebToolsResolveDeps): Promise<string | undefined> {
	const settingsManager = SettingsManager.create(deps.cwd, deps.agentDir, {
		projectTrusted: deps.projectTrusted,
	});
	const packageManager = new DefaultPackageManager({
		cwd: deps.cwd,
		agentDir: deps.agentDir,
		settingsManager,
	});
	const resolved = await packageManager.resolve(async () => "skip");
	return findWebToolsEntry(resolved.extensions, deps.readPackageName);
}

/** Actionable message used when research/full is requested but web tools are unavailable. */
export const WEB_TOOLS_MISSING_MESSAGE =
	"pi-web-tools is not installed or not enabled in Pi's package settings, and the requested worker type needs websearch/webfetch. " +
	"Install or enable pi-web-tools (without starting this worker), then try again; no substitute web tool was loaded.";
