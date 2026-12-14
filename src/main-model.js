// Sissy's main (tool-calling, user-facing) LLM served through OpenRouter.
// Change MODEL_MAIN here only; everything else derives from it.
//
// Gemini 4 Hydrogen quirks handled by buildMainChatRequest():
//  - Reasoning is mandatory on this model and reasoning tokens are billed against
//    max_tokens, so effort is pinned low (short chat replies) and the token budget
//    leaves room for thinking, otherwise `content` can come back empty.
//  - Tool-call turns carry an encrypted thought signature in `reasoning_details`.
//    It must be sent back untouched with the assistant message on the next loop
//    iteration, so callers must push the whole `choice.message`, not a rebuilt one.
//  - temperature is left unset on purpose: Google recommends the default for Gemini 3+.

export const MODEL_MAIN = 'google/gemini-4-hydrogen';
export const MAIN_REASONING_EFFORT = 'low';
// Big enough for a whole web app inside one create_artefact call (up to the 1 MiB file limit would be more,
// but ~30k tokens covers a full single-file game). Billed only for tokens actually produced.
export const MAIN_MAX_TOKENS = 32000;
export const MAIN_TOOL_CHOICE = 'auto';

export function buildMainChatRequest(messages, tools) {
  return {
    model: MODEL_MAIN,
    messages,
    tools,
    tool_choice: MAIN_TOOL_CHOICE,
    max_tokens: MAIN_MAX_TOKENS,
    reasoning: { effort: MAIN_REASONING_EFFORT },
  };
}
