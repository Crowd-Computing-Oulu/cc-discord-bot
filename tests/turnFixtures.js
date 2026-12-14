// Shared realistic chat scenarios for the turn-taking tests (signals, rules, verification, live judge).
// Each scenario: recent chat (oldest first, `ago` seconds before the latest message) + the latest message.

export const BOT = { id: 'bot-1', name: 'Sissy' };
export const USERS = {
  alice: { id: 'u-alice', name: 'alice' },
  bob: { id: 'u-bob', name: 'bob' },
  carol: { id: 'u-carol', name: 'carol' },
};

const MS_PER_SECOND = 1000;
const NOW = Date.UTC(2026, 11, 14, 12, 0, 0);

function author(key) {
  return key === 'sissy' ? BOT : USERS[key];
}

function toMessage(entry, index, now) {
  const from = author(entry.from);
  const replyTo = entry.replyTo ? author(entry.replyTo) : null;
  return {
    id: `m-${index}`,
    authorId: from.id,
    authorName: from.name,
    content: entry.text,
    createdAt: now - (entry.ago ?? 0) * MS_PER_SECOND,
    mentionedUserIds: (entry.tags ?? []).map(key => author(key).id),
    hasAttachments: entry.attachment === true,
    replyToAuthorId: replyTo?.id ?? null,
  };
}

export function buildSnapshot({ chat = [], latest, dm = false }) {
  const message = toMessage(latest, 'latest', NOW);
  const replyTo = latest.replyTo ? author(latest.replyTo) : null;
  return {
    isDM: dm,
    bot: BOT,
    message: {
      ...message,
      reference: replyTo ? { authorId: replyTo.id, authorName: replyTo.name, content: latest.replyToText ?? '(earlier message)' } : null,
    },
    recent: chat.map((entry, i) => toMessage(entry, i, NOW)),
  };
}

const SISSY_SAMPLE_SIZE_ANSWER = { from: 'sissy', text: 'Depends on the effect size, but 50-100 per condition is a common starting point.' };
const ASK_SAMPLE_SIZE = { from: 'alice', text: 'sissy what sample size do I need for a Prolific study?' };

// decidedBy: 'rule' = deterministic, no LLM; 'judge' = needs the LLM (live test checks its verdict)
export const SCENARIOS = [
  {
    name: 'reply to Sissy without tagging her, minutes later',
    expectTalk: true, decidedBy: 'rule',
    chat: [{ ...ASK_SAMPLE_SIZE, ago: 300 }, { ...SISSY_SAMPLE_SIZE_ANSWER, ago: 290 }],
    latest: { from: 'alice', text: 'ok but what if the effect is small?', replyTo: 'sissy', replyToText: SISSY_SAMPLE_SIZE_ANSWER.text },
  },
  {
    name: 'follow-up 30s after her message from the same person, no reply reference',
    expectTalk: true, decidedBy: 'rule',
    chat: [{ ...ASK_SAMPLE_SIZE, ago: 60 }, { ...SISSY_SAMPLE_SIZE_ANSWER, ago: 30 }],
    latest: { from: 'alice', text: 'and for a within-subject design?' },
  },
  {
    name: 'direct message',
    expectTalk: true, decidedBy: 'rule', dm: true,
    latest: { from: 'alice', text: 'got a minute to look at my abstract?' },
  },
  {
    name: 'explicit Discord tag',
    expectTalk: true, decidedBy: 'rule',
    chat: [{ from: 'bob', text: 'the annotation pipeline keeps timing out', ago: 20 }],
    latest: { from: 'alice', text: '@Sissy any idea why?', tags: ['sissy'] },
  },
  {
    name: 'bare ping with no text',
    expectTalk: true, decidedBy: 'rule',
    latest: { from: 'carol', text: '@Sissy', tags: ['sissy'] },
  },
  {
    name: 'image-only reply to Sissy',
    expectTalk: true, decidedBy: 'rule',
    chat: [{ from: 'alice', text: 'sissy can you read this plot?', ago: 40 }, { from: 'sissy', text: 'Send it over and I will look.', ago: 35 }],
    latest: { from: 'alice', text: '', attachment: true, replyTo: 'sissy' },
  },
  {
    name: 'thanks after her answer',
    expectTalk: false, decidedBy: 'rule',
    chat: [{ ...ASK_SAMPLE_SIZE, ago: 60 }, { ...SISSY_SAMPLE_SIZE_ANSWER, ago: 30 }],
    latest: { from: 'alice', text: 'thanks!' },
  },
  {
    name: 'thanks as a reply to Sissy',
    expectTalk: false, decidedBy: 'rule',
    chat: [{ ...ASK_SAMPLE_SIZE, ago: 60 }, { ...SISSY_SAMPLE_SIZE_ANSWER, ago: 30 }],
    latest: { from: 'alice', text: 'perfect, thank you so much', replyTo: 'sissy' },
  },
  {
    name: 'tagged thanks',
    expectTalk: false, decidedBy: 'rule',
    chat: [{ ...SISSY_SAMPLE_SIZE_ANSWER, ago: 30 }],
    latest: { from: 'alice', text: '@Sissy thanks!', tags: ['sissy'] },
  },
  {
    name: 'emoji-only reaction message after her answer',
    expectTalk: false, decidedBy: 'rule',
    chat: [{ ...ASK_SAMPLE_SIZE, ago: 60 }, { ...SISSY_SAMPLE_SIZE_ANSWER, ago: 30 }],
    latest: { from: 'alice', text: '👍' },
  },
  {
    name: 'reply to someone else',
    expectTalk: false, decidedBy: 'rule',
    chat: [{ from: 'bob', text: "I'm free at 3 tomorrow", ago: 40 }],
    latest: { from: 'alice', text: 'great, see you then?', replyTo: 'bob', replyToText: "I'm free at 3 tomorrow" },
  },
  {
    name: 'tags another person with a request',
    expectTalk: false, decidedBy: 'rule',
    chat: [{ from: 'carol', text: 'draft is ready', ago: 90 }],
    latest: { from: 'alice', text: '@bob can you review the draft?', tags: ['bob'] },
  },
  {
    name: 'opens with another participant name',
    expectTalk: false, decidedBy: 'rule',
    chat: [{ from: 'bob', text: 'I tried the new annotation tool', ago: 90 }],
    latest: { from: 'alice', text: 'bob what did you think of it?' },
  },
  {
    name: 'two humans chatting',
    expectTalk: false, decidedBy: 'rule',
    chat: [
      { from: 'alice', text: 'did you submit the camera-ready?', ago: 80 },
      { from: 'bob', text: 'yes yesterday evening', ago: 50 },
    ],
    latest: { from: 'alice', text: 'nice, was it painful?' },
  },
  {
    name: 'plain statement, nobody asked anything',
    expectTalk: false, decidedBy: 'rule',
    chat: [{ from: 'bob', text: 'morning', ago: 600 }],
    latest: { from: 'carol', text: 'the weather is awful today' },
  },
  {
    name: 'group question while she already spoke a minute ago to someone else',
    expectTalk: false, decidedBy: 'rule',
    chat: [{ ...ASK_SAMPLE_SIZE, ago: 120 }, { ...SISSY_SAMPLE_SIZE_ANSWER, ago: 60 }],
    latest: { from: 'carol', text: 'what is the best way to cite arxiv preprints?' },
  },
  {
    name: 'channel already dominated by her',
    expectTalk: false, decidedBy: 'rule',
    chat: [
      { from: 'alice', text: 'q1', ago: 900 }, { from: 'sissy', text: 'a1', ago: 890 },
      { from: 'alice', text: 'q2', ago: 800 }, { from: 'sissy', text: 'a2', ago: 790 },
      { from: 'bob', text: 'q3', ago: 700 }, { from: 'sissy', text: 'a3', ago: 690 },
      { from: 'bob', text: 'q4', ago: 600 }, { from: 'sissy', text: 'a4', ago: 590 },
    ],
    latest: { from: 'carol', text: 'does anyone know a good place for lunch near campus?' },
  },
  {
    name: 'third-person joke about her',
    expectTalk: false, decidedBy: 'judge',
    chat: [{ from: 'bob', text: 'the build is red again', ago: 200 }],
    latest: { from: 'carol', text: 'lol sissy moment' },
  },
  {
    name: 'question about her to the group',
    expectTalk: false, decidedBy: 'judge',
    chat: [{ from: 'bob', text: 'we should automate the reminders', ago: 200 }],
    latest: { from: 'carol', text: 'anyone know if sissy can send emails?' },
  },
  {
    name: 'name used as address at the end',
    expectTalk: true, decidedBy: 'judge',
    chat: [{ from: 'bob', text: 'we are comparing majority vote and Dawid-Skene', ago: 120 }],
    latest: { from: 'alice', text: 'which one holds up better with 3 annotators sissy?' },
  },
  {
    name: 'open expertise question nobody answered',
    expectTalk: true, decidedBy: 'judge',
    chat: [{ from: 'bob', text: 'morning all', ago: 900 }],
    latest: { from: 'carol', text: "does anyone know how to compute Krippendorff's alpha for 3 annotators?" },
  },
  {
    name: 'follow-up from the person she talked to, 6 minutes later',
    expectTalk: true, decidedBy: 'judge',
    chat: [{ ...ASK_SAMPLE_SIZE, ago: 400 }, { ...SISSY_SAMPLE_SIZE_ANSWER, ago: 360 }],
    latest: { from: 'alice', text: 'hm, what changes if the outcome is ordinal rather than continuous?' },
  },
  {
    name: 'greeting plus her name and a request',
    expectTalk: true, decidedBy: 'judge',
    chat: [{ from: 'bob', text: 'pilot results are in', ago: 400 }],
    latest: { from: 'alice', text: 'hey sissy do you remember what we decided about the pilot?' },
  },
  {
    name: 'weak follow-up 5 minutes later asking about her earlier answer',
    expectTalk: true, decidedBy: 'judge',
    chat: [
      { from: 'alice', text: 'sissy which paper introduced Dawid-Skene?', ago: 320 },
      { from: 'sissy', text: 'Dawid and Skene, 1979, on observer error rates.', ago: 300 },
    ],
    latest: { from: 'alice', text: 'wait, which journal was that again?' },
  },
  {
    name: 'open question in her expertise, quiet channel',
    expectTalk: true, decidedBy: 'judge',
    chat: [{ from: 'bob', text: 'coffee is empty again', ago: 1200 }],
    latest: { from: 'carol', text: 'has anyone tried using LLMs as annotators for toxicity labels?' },
  },
  {
    name: 'social question to the group that is not hers to answer',
    expectTalk: false, decidedBy: 'judge',
    chat: [{ from: 'bob', text: 'long morning', ago: 1200 }],
    latest: { from: 'carol', text: 'anyone want to grab lunch?' },
  },
  {
    name: 'third-person remark about her weather opinions',
    expectTalk: false, decidedBy: 'judge',
    chat: [{ from: 'bob', text: 'minus twelve again', ago: 300 }],
    latest: { from: 'carol', text: 'sissy would hate this weather' },
  },
  {
    name: 'third-person question about whether she saw something',
    expectTalk: false, decidedBy: 'judge',
    chat: [{ from: 'bob', text: 'new preprint on crowd annotation bias dropped', ago: 300 }],
    latest: { from: 'carol', text: 'did sissy see this one?' },
  },
  {
    name: 'same person weak follow-up that is just a remark to the room',
    expectTalk: false, decidedBy: 'judge',
    chat: [{ ...ASK_SAMPLE_SIZE, ago: 420 }, { ...SISSY_SAMPLE_SIZE_ANSWER, ago: 380 }, { from: 'bob', text: 'lunch anyone?', ago: 200 }],
    latest: { from: 'alice', text: 'yes give me ten minutes, finishing this section' },
  },
];
