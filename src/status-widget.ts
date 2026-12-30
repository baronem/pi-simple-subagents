import type { ActivityPhase } from "./types.ts";

export interface ActiveWidgetJob {
	name: string;
	model: string;
	inherited: boolean;
	startedMono: number;
	activity: {
		phase: ActivityPhase;
		tool?: string;
		startedMono: number;
	};
}

export interface PendingWidgetNotice {
	name: string;
	model: string;
	inherited: boolean;
	runtime: string;
}

const ACTIVE_WIDGET_LIMIT = 5;
const ACTIVE_VISIBLE_LIMIT = ACTIVE_WIDGET_LIMIT - 1;

export function formatElapsed(ms: number): string {
	const seconds = Math.max(0, Math.floor(ms / 1000));
	const minutes = Math.floor(seconds / 60);
	if (!minutes) return `${seconds}s`;
	return `${minutes}m${seconds % 60 ? `${seconds % 60}s` : ""}`;
}

/** Keep untrusted labels from injecting extra widget lines or terminal controls. */
function singleLine(value: string): string {
	return value.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ");
}

function formatName(name: string): string {
	const safe = singleLine(name);
	const chars = Array.from(safe);
	return chars.length <= 40 ? safe : `${chars.slice(0, 35).join("")}…`;
}

function activeRow(job: ActiveWidgetJob, nowMono: number): string {
	const { phase, tool, startedMono } = job.activity;
	const rawActivity = phase === "responding" ? "thinking" : phase === "tool" ? tool || phase : phase;
	const activity = singleLine(rawActivity);
	const label = `${job.inherited ? "●" : "○"} [${singleLine(job.model)}] ${formatName(job.name)} · `;
	return label + `${activity} · ${formatElapsed(nowMono - startedMono)} / ${formatElapsed(nowMono - job.startedMono)}`;
}

function finishedRow(notice: PendingWidgetNotice): string {
	return `${notice.inherited ? "●" : "○"} [${singleLine(notice.model)}] ${formatName(notice.name)} · finished · ${singleLine(notice.runtime)} total`;
}

/**
 * Build the below-editor widget from active workers (admission order) and
 * pending completion notices (insertion order). The active section is capped
 * at five lines; the completion section is separate and capped at one.
 */
export function formatStatusWidget(
	activeJobs: ReadonlyArray<ActiveWidgetJob>,
	pendingNotices: ReadonlyArray<PendingWidgetNotice>,
	nowMono: number,
	styleFinishedRow?: (row: string) => string,
): string[] | undefined {
	const rows = activeJobs.length <= ACTIVE_WIDGET_LIMIT
		? activeJobs.map((job) => activeRow(job, nowMono))
		: [
			...activeJobs.slice(0, ACTIVE_VISIBLE_LIMIT).map((job) => activeRow(job, nowMono)),
			`↳ ${activeJobs.length - ACTIVE_VISIBLE_LIMIT} more active (${ACTIVE_VISIBLE_LIMIT}/${activeJobs.length} shown)`,
		];
	if (pendingNotices.length === 1) {
		const row = finishedRow(pendingNotices[0]!);
		rows.push(styleFinishedRow ? styleFinishedRow(row) : row);
	} else if (pendingNotices.length > 1) {
		const row = `↳ ${pendingNotices.length} finished · notices pending`;
		rows.push(styleFinishedRow ? styleFinishedRow(row) : row);
	}
	return rows.length ? rows : undefined;
}
