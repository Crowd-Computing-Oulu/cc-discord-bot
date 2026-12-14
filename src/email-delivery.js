// Relays a stored inbound email to Discord. The email is only ever *shown*; it is
// never passed to the model as a prompt, so it cannot trigger tool calls by itself.
import { wrapUntrusted } from './email-parse.js';

export const DISCORD_BODY_MAX_CHARS = 1500;
export const DM_CONTEXT_PREFIX = 'dm_';
export const DELIVERY_TARGET = { CHANNEL: 'channel', DM: 'dm', NOTIFY_CHANNEL: 'notify-channel', NONE: 'none' };

export function senderLabel(email) {
  return email.fromName ? `${email.fromName} <${email.fromAddress}>` : email.fromAddress;
}

// Only text we authored (our original subject, the email id) lives outside the untrusted fence.
function leadLine(email, outbound) {
  const lead = outbound ? `Reply to your email "${outbound.subject}"` : 'New email';
  return `📧 **${lead}** (email id ${email.id}; use reply_to_email to answer)`;
}

// Human-facing text: body is block-quoted and clipped to fit one Discord message.
export function formatForDiscord(email, outbound) {
  const clipped = email.body.length > DISCORD_BODY_MAX_CHARS ? `${email.body.slice(0, DISCORD_BODY_MAX_CHARS)}…` : email.body;
  const quoted = clipped.split('\n').map(line => `> ${line}`).join('\n');
  return `${leadLine(email, outbound)}\nFrom ${senderLabel(email)}, subject: **${email.subject}**\n${quoted}`;
}

// Model-facing text: sender, subject and body are all sender-controlled, so all of
// them go inside the untrusted fence.
export function formatForContext(email, outbound) {
  return `${leadLine(email, outbound)}\n${wrapUntrusted(`From: ${senderLabel(email)}\nSubject: ${email.subject}\n\n${email.body}`)}`;
}

// Where an email goes: the requester's channel, else their DM, else the shared notify channel.
export function chooseTargets(outbound, notifyChannelId) {
  const targets = [];
  if (outbound?.channelId) targets.push({ type: DELIVERY_TARGET.CHANNEL, id: outbound.channelId, userId: outbound.userId });
  if (outbound?.userId) targets.push({ type: DELIVERY_TARGET.DM, id: outbound.userId, userId: outbound.userId });
  if (!outbound && notifyChannelId) targets.push({ type: DELIVERY_TARGET.NOTIFY_CHANNEL, id: notifyChannelId, userId: null });
  return targets;
}

async function sendToTarget(client, target, text) {
  if (target.type === DELIVERY_TARGET.DM) {
    const user = await client.users.fetch(target.id);
    await user.send({ content: text, allowedMentions: { parse: [] } });
    return `${DM_CONTEXT_PREFIX}${target.id}`;
  }
  const channel = await client.channels.fetch(target.id);
  if (!channel?.isTextBased()) throw new Error(`Channel ${target.id} is not text-based`);
  const mention = target.userId ? `<@${target.userId}> ` : '';
  await channel.send({ content: `${mention}${text}`, allowedMentions: { parse: [], users: target.userId ? [target.userId] : [] } });
  return target.id;
}

// Tries each target in order until one works. noteInContext(contextKey, text) lets the
// model know what was posted so a follow-up like "what did they say?" works.
// Returns the target used, or DELIVERY_TARGET.NONE when nobody could be reached.
export async function deliverInboundEmail({ client, email, outbound, notifyChannelId, noteInContext }) {
  const failures = [];
  for (const target of chooseTargets(outbound, notifyChannelId)) {
    let contextKey;
    try {
      contextKey = await sendToTarget(client, target, formatForDiscord(email, outbound));
    } catch (err) {
      failures.push(`${target.type} ${target.id}: ${err.message}`);
      continue;
    }
    await noteInContext(contextKey, formatForContext(email, outbound));
    await email.update({ deliveredAt: new Date() });
    return target.type;
  }
  if (failures.length) console.error(`[email] could not deliver email ${email.id}: ${failures.join('; ')}`);
  return DELIVERY_TARGET.NONE;
}
