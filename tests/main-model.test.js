import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MODEL_MAIN,
  MAIN_REASONING_EFFORT,
  MAIN_MAX_TOKENS,
  MAIN_TOOL_CHOICE,
  buildMainChatRequest,
} from '../src/main-model.js';

const OPENROUTER_MODELS_URL = 'https://openrouter.ai/api/v1/models';
const REQUIRED_PARAMETERS = ['tools', 'tool_choice', 'reasoning', 'max_tokens'];
const REQUIRED_INPUT_MODALITY = 'image';

test('buildMainChatRequest: wires model, messages, tools and Gemini reasoning budget', () => {
  const messages = [{ role: 'user', content: 'hi' }];
  const tools = [{ type: 'function', function: { name: 'roll_dice' } }];
  const body = buildMainChatRequest(messages, tools);
  console.log('request body:', JSON.stringify(body));

  assert.equal(body.model, MODEL_MAIN);
  assert.equal(body.messages, messages, 'messages must be passed through untouched');
  assert.equal(body.tools, tools, 'tools must be passed through untouched');
  assert.equal(body.tool_choice, MAIN_TOOL_CHOICE);
  assert.equal(body.max_tokens, MAIN_MAX_TOKENS);
  assert.deepEqual(body.reasoning, { effort: MAIN_REASONING_EFFORT });
  assert.equal('temperature' in body, false, 'temperature must stay unset (Gemini default)');
});

test('buildMainChatRequest: token budget leaves room beyond reasoning tokens', () => {
  // Reasoning is mandatory on Gemini 4 Hydrogen and billed against max_tokens;
  // the old Qwen budget (2048) risked empty replies.
  assert.ok(MAIN_MAX_TOKENS >= 4096, `max_tokens=${MAIN_MAX_TOKENS} too small for a mandatory-reasoning model`);
});

test('MODEL_MAIN exists on OpenRouter with tool calling, reasoning and image input', async (t) => {
  let res;
  try {
    res = await fetch(OPENROUTER_MODELS_URL);
  } catch (err) {
    t.skip(`OpenRouter unreachable: ${err.message}`);
    return;
  }
  assert.ok(res.ok, `OpenRouter model list returned HTTP ${res.status}`);
  const { data } = await res.json();
  const model = data.find((m) => m.id === MODEL_MAIN);
  assert.ok(model, `${MODEL_MAIN} not found in OpenRouter model list`);
  console.log(`${model.id}: params=${model.supported_parameters.join(',')} inputs=${model.architecture.input_modalities.join(',')}`);

  for (const param of REQUIRED_PARAMETERS) {
    assert.ok(model.supported_parameters.includes(param), `${MODEL_MAIN} lacks parameter ${param}`);
  }
  assert.ok(model.architecture.input_modalities.includes(REQUIRED_INPUT_MODALITY), `${MODEL_MAIN} lacks image input`);
  assert.ok(
    model.reasoning.supported_efforts.includes(MAIN_REASONING_EFFORT),
    `${MODEL_MAIN} does not support reasoning effort "${MAIN_REASONING_EFFORT}"`
  );
});
