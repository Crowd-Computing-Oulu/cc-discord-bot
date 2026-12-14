// Minimal IMAP4rev1 server (plaintext, loopback only) for exercising the real `imap`
// client end to end: LOGIN, EXAMINE/SELECT, UID SEARCH (SINCE / UID n:*), UID FETCH, LOGOUT.
// It records every command so tests can assert that nothing mutating was ever sent.
import net from 'net';

export const FAKE_IMAP_USER = 'sissy@cc.szab.eu';
export const FAKE_IMAP_PASSWORD = 'correct-horse';
const CRLF = '\r\n';

export async function startFakeImapServer({ messages, uidValidity = 777 }) {
  const commands = [];
  const sockets = new Set();
  const server = net.createServer(socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.write(`* OK fake imap ready${CRLF}`);
    let buffer = '';
    socket.on('data', chunk => {
      buffer += chunk.toString('latin1');
      let end;
      while ((end = buffer.indexOf(CRLF)) !== -1) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + CRLF.length);
        commands.push(line);
        handle(socket, line);
      }
    });
    socket.on('error', () => {});
  });

  const uidNext = () => Math.max(0, ...messages.map(m => m.uid)) + 1;

  function handle(socket, line) {
    const [tag, ...rest] = line.split(' ');
    const command = rest.join(' ');
    const upper = command.toUpperCase();
    const reply = text => socket.write(text + CRLF);
    if (line === 'NOOP') return; // untagged keepalive from the client, no answer expected
    if (upper.startsWith('CAPABILITY')) {
      reply('* CAPABILITY IMAP4rev1');
      reply(`${tag} OK done`);
    } else if (upper.startsWith('LOGIN')) {
      const ok = command.includes(`"${FAKE_IMAP_USER}"`) && command.includes(`"${FAKE_IMAP_PASSWORD}"`);
      reply(ok ? `${tag} OK logged in` : `${tag} NO [AUTHENTICATIONFAILED] bad credentials`);
    } else if (upper.startsWith('SELECT') || upper.startsWith('EXAMINE')) {
      reply(`* ${messages.length} EXISTS`);
      reply('* 0 RECENT');
      reply(`* OK [UIDVALIDITY ${uidValidity}] ok`);
      reply(`* OK [UIDNEXT ${uidNext()}] ok`);
      reply('* FLAGS (\\Seen \\Answered)');
      reply(`${tag} OK [${upper.startsWith('EXAMINE') ? 'READ-ONLY' : 'READ-WRITE'}] done`);
    } else if (upper.startsWith('UID SEARCH')) {
      const range = /UID (\d+):\*/i.exec(command);
      const from = range ? Number(range[1]) : 0;
      // Like a real server, "N:*" always includes the newest message even if its UID < N.
      const newest = Math.max(0, ...messages.map(m => m.uid));
      const hits = messages.filter(m => !range || m.uid >= from || m.uid === newest).map(m => m.uid);
      reply(`* SEARCH ${hits.join(' ')}`.trimEnd());
      reply(`${tag} OK done`);
    } else if (upper.startsWith('UID FETCH')) {
      const wanted = new Set(command.split(' ')[2].split(',').map(Number));
      for (const m of messages.filter(msg => wanted.has(msg.uid))) {
        const seq = messages.indexOf(m) + 1;
        reply(`* ${seq} FETCH (UID ${m.uid} FLAGS () INTERNALDATE "14-Dec-2026 12:00:00 +0200" BODY[] {${Buffer.byteLength(m.raw)}}`);
        socket.write(m.raw);
        reply(')');
      }
      reply(`${tag} OK done`);
    } else if (upper.startsWith('LOGOUT')) {
      reply('* BYE bye');
      reply(`${tag} OK logout`);
      socket.end();
    } else {
      reply(`${tag} OK ${command.split(' ')[0]} ignored`);
    }
  }

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    port: server.address().port,
    commands,
    messages,
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise(resolve => server.close(resolve));
    },
  };
}
