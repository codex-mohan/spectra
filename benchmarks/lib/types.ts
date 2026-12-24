export type FailureClass =
	| 'none'
	| 'task_failure'
	| 'verifier_failure'
	| 'timeout'
	| 'budget_exhausted'
	| 'policy_denied'
	| 'agent_error'
	| 'infrastructure_error'
	| 'cancelled';

export type VerifierMode = 'separate' | 'shared';
export type ApprovalMode = 'always-ask' | 'write' | 'yolo';

export interface DatasetPin {
	kind: 'harbor-package' | 'local';
	name: string;
	version: string;
	path?: string;
}

export interface ModelPin {
	id: string;
	provider: string;
	reference: string;
	reasoningEffort: string;
}

export interface BudgetPin {
	maxTurns: number;
	maxTimeMs: number;
	maxCostUsd: number | null;
	totalMaxCostUsd?: number | null;
}

export interface ConditionPin {
	tools: string[];
	toolset: string;
	agent?: string;
	networkMode: 'public' | 'no-network' | 'allowlist';
	allowedHosts: string[];
	verifierMode: VerifierMode;
	unattended: boolean;
}

export interface RepoPin {
	commit: string;
	branch?: string;
	dirty: boolean;
	sourceDigest?: string;
}

export interface Provenance {
	argv: string[];
	cwd: string;
	platform: string;
	startedAt?: string;
	finishedAt?: string;
	operator?: string;
	harborCommand?: string[];
	notes?: string;
}

export interface BenchmarkManifest {
	schemaVersion: 1;
	runId: string;
	smoke: boolean;
	dataset: DatasetPin;
	taskSelection: string[];
	harness: {
		name: 'harbor';
		version: string;
		packageSpec: string;
	};
	repo: RepoPin;
	spectra: {
		version: string;
		buildCommand: string;
		binaryRelativePath: string;
		binarySha256?: string;
		branchcutBinaryRelativePath?: string;
		branchcutSha256?: string;
	};
	model: ModelPin;
	budgets: BudgetPin;
	conditions: ConditionPin;
	trialsPerTask: number;
	provenance: Provenance;
}

export interface TokenUsage {
	inputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	outputTokens: number;
	totalTokens: number;
	costUsd: number | null;
}

export interface AgentOutcome {
	status: string;
	exitCode: number | null;
	elapsedMs: number;
	turns: number;
	calls: number;
	error?: string;
	failureHint?: FailureClass;
}

export interface VerifierOutcome {
	mode: VerifierMode;
	ran: boolean;
	passed: boolean | null;
	rewards: Record<string, number> | null;
	error?: string;
}

export interface RawHarborVerdict {
	exceptionType?: string;
	exceptionMessage?: string;
	verifierResultPresent: boolean;
	rewards: Record<string, number> | null;
	agentResultPresent: boolean;
}

export interface TrialRecord {
	schemaVersion: 1;
	id: string;
	runId: string;
	smoke: boolean;
	taskId: string;
	taskRawName: string;
	attempt: number;
	recordedAt: string;
	startedAt: string | null;
	finishedAt: string | null;
	elapsedMs: number;
	agent: AgentOutcome;
	metrics: TokenUsage;
	verifier: VerifierOutcome;
	raw: RawHarborVerdict;
	failureClass: FailureClass;
	excluded: boolean;
	exclusionReason: string | null;
	trajectoryPath: string | null;
	trajectorySha256: string | null;
	artifacts: {
		harborResultPath: string;
	};
}

export interface ReportMetrics {
	passAt1: {
		successes: number;
		attempts: number;
		rate: number;
		confidenceInterval95: [number, number];
		method: 'wilson-score';
	};
	passAt3: {
		solvedTasks: number;
		eligibleTasks: number;
		rate: number;
		confidenceInterval95: [number, number];
		method: 'wilson-score';
		definition: 'at least one pass in three valid attempts';
	};
	costPerSolveUsd: number | null;
	totalCostUsd: number | null;
	totalTokens: number;
	totalCalls: number;
	totalTurns: number;
}

export interface BenchmarkReport {
	schemaVersion: 1;
	runId: string;
	generatedAt: string;
	smoke: boolean;
	rankingEligible: boolean;
	rankingReason: string | null;
	coverage: {
		selectedTasks: string[];
		observedTasks: string[];
		missingTasks: string[];
		expectedAttempts: number;
		observedAttempts: number;
		validAttempts: number;
		excludedAttempts: number;
		completeTasks: string[];
		incompleteTasks: string[];
	};
	sampleSize: {
		trials: number;
		validTaskAttempts: number;
		eligibleTasksForPassAt3: number;
	};
	metrics: ReportMetrics;
	exclusions: Array<{ id: string; taskId: string; failureClass: FailureClass; reason: string }>;
	failureBreakdown: Record<string, number>;
	provenance: {
		manifestRunId: string;
		repo: RepoPin;
		harness: BenchmarkManifest['harness'];
		spectra: BenchmarkManifest['spectra'];
		dataset: DatasetPin;
		model: ModelPin;
		budgets: BudgetPin;
		conditions: ConditionPin;
		commands: string[];
		rawTrialDigests: Record<string, string>;
	};
	notes: string[];
}

export function isExcludedFailure(failure: FailureClass): boolean {
	return failure === 'infrastructure_error' || failure === 'verifier_failure' || failure === 'cancelled';
}
