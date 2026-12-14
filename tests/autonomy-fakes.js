import { Collection } from 'discord.js';

// Shared test doubles for the autonomy tests: a fake Discord client whose
// channels hold scripted messages and record everything sent to them.

export const BOT_USER_ID = 'bot-1';
export const HUMAN_ALICE = { id: 'u-alice', username: 'alice', bot: false };
export const HUMAN_BOB = { id: 'u-bob', username: 'bob', bot: false };
export const SISSY = { id: BOT_USER_ID, username: 'Sissy', bot: true };
export const OTHER_BOT = { id: 'bot-2', username: 'mailrelay', bot: true };

export const MINUTE_MS = 60 * 1000;
export const HOUR_MS = 60 * MINUTE_MS;

// 2026-12-14 12:00 in Helsinki (EET, UTC+2), a Monday daytime.
export const NOON_HELSINKI = new Date('2026-12-14T10:00:00Z');

export function fakeMessage({ author, content, at, id }) {
  return { id: id ?? `m-${Math.random()}`, author, content, createdTimestamp: at.getTime() };
}

// `channels` maps channel name -> array of messages (any order).
export function fakeClient(channels) {
  const sent = [];
  const channelCache = new Collection();
  Object.entries(channels).forEach(([name, messages]) => {
    const channel = {
      id: `c-${name}`,
      name,
      isTextBased: () => true,
      messages: {
        fetch: async ({ limit }) => new Collection(
          [...messages].sort((a, b) => b.createdTimestamp - a.createdTimestamp).slice(0, limit).map(m => [m.id, m])
        ),
      },
      send: async payload => { sent.push({ channel: name, ...payload }); },
    };
    channelCache.set(channel.id, channel);
  });
  const guilds = new Collection([['g-1', { channels: { cache: channelCache } }]]);
  return { client: { user: { id: BOT_USER_ID }, guilds: { cache: guilds }, isReady: () => true }, sent };
}
