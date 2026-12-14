// Sissy's cheap, fast LLM on OpenRouter: turn-taking judge, history compaction and DM memory extraction.
// Change MODEL_FAST here only.
//
// Must be a NON-reasoning model: these calls use small max_tokens (200-800) and a
// reasoning model (e.g. ibm-granite/granite-4.2-8b, qwen/qwen3.7-flash) spends the
// whole budget thinking and returns `content: null` with finish_reason "length".
// google/gemini-3.5-flash-lite scored 12/12 on the turn-taking scenarios at ~0.9s per call.

export const MODEL_FAST = 'google/gemini-3.5-flash-lite';
