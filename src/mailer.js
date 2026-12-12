import net from 'node:net';
import tls from 'node:tls';

// Sends one message over SMTP, upgrading with STARTTLS when the relay offers it.
// With no smtpHost configured the message is logged instead of sent.
export async function sendResetEmail(config, to, token, log = console.log) {
  const from = config.mailFrom;
  const body = [
    'Someone asked to reset your TrackBuzz password.',
    `Use this token within one hour: ${token}`,
    '',
    'If this was not you, you can ignore this message.',
  ].join('\r\n');
  const message = [
    `From: ${from}`,
    `To: ${to}`,
    'Subject: Reset your TrackBuzz password',
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    '',
    body,
  ].join('\r\n');

  if (!config.smtpHost) {
    log(`[mailer] no SMTP relay configured; reset message for ${to}:\r\n${message}`);
    return;
  }

  const address = (value) => value.match(/<(.+)>/)?.[1] || value;
  const commands = [
    ['EHLO trackbuzz.test', 250],
    ...(config.smtpUser ? [[`AUTH PLAIN ${Buffer.from(`\0${config.smtpUser}\0${config.smtpPass}`).toString('base64')}`, 235]] : []),
    [`MAIL FROM:<${address(from)}>`, 250],
    [`RCPT TO:<${to}>`, 250],
    ['DATA', 354],
    [`${message}\r\n.`, 250],
    ['QUIT', 221],
  ];

  await new Promise((resolve, reject) => {
    let socket = net.connect({ host: config.smtpHost, port: config.smtpPort });
    let index = -1; // -1 = waiting for the server greeting
    let secured = false;
    let tlsPending = false;
    let hasStartTls = false;
    let done = false;
    let buffer = '';

    const fail = (error) => {
      if (done) return;
      done = true;
      socket.destroy();
      reject(error);
    };

    const finish = () => {
      done = true;
      socket.end();
      resolve();
    };

    const onData = (chunk) => {
      buffer += chunk.toString('utf8');
      let end;
      while ((end = buffer.indexOf('\r\n')) !== -1) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (line[3] === '-') { // multi-line reply continues
          if (line.slice(4).toUpperCase().startsWith('STARTTLS')) hasStartTls = true;
          continue;
        }
        const code = Number(line.slice(0, 3));
        if (code >= 400) return fail(new Error(`SMTP ${code}: ${line}`));
        if (tlsPending) {
          // 220 reply to STARTTLS: upgrade the socket, then greet again.
          tlsPending = false;
          socket.removeAllListeners('data');
          socket = tls.connect({ socket, servername: config.smtpHost, rejectUnauthorized: false }, () => {
            buffer = '';
            index = -1;
            hasStartTls = false;
            // The relay sends a fresh 220 greeting over TLS; onData sends EHLO when it arrives.
          });
          socket.on('data', onData);
          socket.on('error', fail);
          return;
        }
        if (index === -1) {
          index = 0;
          socket.write(`${commands[0][0]}\r\n`);
          continue;
        }
        const [cmd, expect] = commands[index];
        if (expect && code !== expect) return fail(new Error(`SMTP expected ${expect}, got ${code}: ${line}`));
        index += 1;
        if (index >= commands.length) return finish();
        // After the first EHLO, offer STARTTLS when the relay advertised it.
        if (cmd.startsWith('EHLO') && !secured && hasStartTls) {
          secured = true;
          tlsPending = true;
          socket.write('STARTTLS\r\n');
          return;
        }
        socket.write(`${commands[index][0]}\r\n`);
      }
    };

    socket.on('data', onData);
    socket.on('error', fail);
    socket.on('close', () => { if (!done) fail(new Error('SMTP connection closed early')); });
  });
}
