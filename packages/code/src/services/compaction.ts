// Keep existing Spectra Code imports stable while using the SDK implementation.
export {
	buildCompactionPrompt,
	compactMessages,
	contextTokensForCompaction,
	createTransformContextFn,
	estimateMessageTokens,
	estimateTokens,
	estimateTotalTokens,
	findCompactionCutPoint,
	latestProviderPromptTokens,
	needsCompaction,
	promptTokensFromUsage,
	resolveCompactionBudget,
	type CompactionBudget,
	type CompactionCallbacks,
	type CompactionModelInfo,
	type CompactionOptions,
} from '@mohanscodex/spectra-agent';
