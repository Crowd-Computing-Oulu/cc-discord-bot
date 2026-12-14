import { Client, GatewayIntentBits, Events } from 'discord.js';
import db from './database.js';
import { triggerWake } from './autonomy.js';

// Manual trigger for Sissy's autonomous wake, so it can be tested without
// waiting hours:  npm run autonomy -- [--live] [--at <ISO time>]
// Dry run by default: posts are captured and printed, never sent to Discord
// (journal and interests are still written to whatever DB_PATH points at).
// --at pretends it is that moment, e.g. to test outside quiet hours.

const ARG_LIVE = '--live';
const ARG_AT = '--at';
const MAX_PRINTED_TOOL_RESULT_CHARS = 600;

function parseArgs(argv) {
  const atIndex = argv.indexOf(ARG_AT);
  return {
    dryRun: !argv.includes(ARG_LIVE),
    now: atIndex === -1 ? new Date() : new Date(argv[atIndex + 1]),
  };
}

function printTranscript(messages) {
  console.log('\n===== TRANSCRIPT =====');
  for (const m of messages.slice(1)) {
    if (m.role === 'tool') console.log(`[tool result] ${String(m.content).slice(0, MAX_PRINTED_TOOL_RESULT_CHARS)}`);
    else if (m.tool_calls) {
      for (const tc of m.tool_calls) console.log(`[${m.role} -> ${tc.function.name}] ${tc.function.arguments}`);
    } else console.log(`[${m.role}] ${m.content}`);
  }
}

const { dryRun, now } = parseArgs(process.argv.slice(2));
if (Number.isNaN(now.getTime())) throw new Error(`${ARG_AT} needs a valid ISO date-time`);

await db.initialize();
const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent] });
await client.login(process.env.DISCORD_APIKEY);
await new Promise(resolve => client.once(Events.ClientReady, resolve));

try {
  const { session, state, loop } = await triggerWake(client, { dryRun, now });
  if (loop) printTranscript(loop.messages);
  console.log('\n===== RESULT =====');
  console.log(`decision=${session.decision} tools=${session.toolsUsed} loops=${session.loops} tokens=${session.tokensUsed} note=${session.note}`);
  console.log('posts:', JSON.stringify(state.posts, null, 2));
  console.log('journal/interest write:', JSON.stringify(state.finish, null, 2));
} finally {
  await client.destroy();
}
