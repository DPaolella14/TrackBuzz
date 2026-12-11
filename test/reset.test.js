import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { readFileSync } from 'node:fs';
import { connect as tlsConnect, TLSSocket } from 'node:tls';
import { test } from 'node:test';
import { openDb } from '../src/db.js';
import { createPasswordReset, consumePasswordReset } from '../src/auth.js';
import { sendResetEmail } from '../src/mailer.js';

function user(db, username = 'listener_one', email = 'listener@example.com') {
  return Number(db.prepare('INSERT INTO users (username, username_key, email, password_hash) VALUES (?, ?, ?, ?)')
    .run(username, username.toLowerCase(), email, 'x').lastInsertRowid);
}

test('createPasswordReset stores only a hash with a one-hour expiry and replaces earlier unused tokens', () => {
  const db = openDb(':memory:');
  const id = user(db);
  const first = createPasswordReset(db, id);
  const second = createPasswordReset(db, id);

  assert.notEqual(first, second);
  const rows = db.prepare('SELECT token_hash, user_id, expires_at, used_at FROM password_resets').all();
  assert.equal(rows.length, 1);
  const [row] = rows;
  assert.equal(row.user_id, id);
  assert.equal(row.used_at, null);
  assert.match(row.token_hash, /^[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(rows).includes(first) && !JSON.stringify(rows).includes(second));
  const delay = Date.parse(row.expires_at) - Date.now();
  assert.ok(delay > 55 * 60 * 1000 && delay <= 60 * 60 * 1000, `expiry should be about one hour, got ${delay}ms`);
});

test('consumePasswordReset accepts an unused unexpired token once, then rejects reuse', () => {
  const db = openDb(':memory:');
  const id = user(db, 'listener_two', 'two@example.com');
  const token = createPasswordReset(db, id);

  const account = consumePasswordReset(db, token);
  assert.equal(account.id, id);
  assert.equal(account.username, 'listener_two');
  const [used] = db.prepare('SELECT used_at FROM password_resets').all();
  assert.ok(used.used_at);

  assert.equal(consumePasswordReset(db, token), null);
  const [still] = db.prepare('SELECT used_at FROM password_resets').all();
  assert.equal(still.used_at, used.used_at);
});

test('consumePasswordReset rejects an expired token without changing anything', () => {
  const db = openDb(':memory:');
  const id = user(db, 'listener_three', 'three@example.com');
  const token = createPasswordReset(db, id);
  db.prepare("UPDATE password_resets SET expires_at = datetime('now', '-1 second')").run();

  assert.equal(consumePasswordReset(db, token), null);
  const [row] = db.prepare('SELECT used_at FROM password_resets').all();
  assert.equal(row.used_at, null);
  assert.equal(consumePasswordReset(db, token), null);
});

test('sendResetEmail logs the message when no relay is configured', async () => {
  const lines = [];
  await sendResetEmail({ mailFrom: 'TrackBuzz <no-reply@trackbuzz.test>', smtpHost: '' }, 'listener@example.com', 'token-123', (line) => lines.push(line));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /no SMTP relay configured/);
  assert.match(lines[0], /listener@example\.com/);
  assert.match(lines[0], /token-123/);
});

// A minimal SMTP relay on 127.0.0.1 that advertises STARTTLS and records the message.
function startFakeRelay() {
  const received = [];
  const server = createServer((client) => {
    client.write('220 relay.test ESMTP\r\n');
    let secured = null;
    const handle = (socket, line) => {
      received.push(line);
      if (line.startsWith('EHLO')) socket.write('250-relay.test\r\n250-STARTTLS\r\n250 8BITMIME\r\n');
      else if (line === 'STARTTLS') {
        socket.write('220 Go ahead\r\n');
        socket.removeAllListeners('data');
        const tlsSocket = new TLSSocket(socket, {
          isServer: true,
          key: readFileSync(new URL('./fixtures/key.pem', import.meta.url)),
          cert: readFileSync(new URL('./fixtures/cert.pem', import.meta.url)),
        });
        tlsSocket.on('secure', () => {
          secured = tlsSocket;
          tlsSocket.on('data', (chunk) => {
            let rest = chunk.toString('utf8');
            let end;
            while ((end = rest.indexOf('\r\n')) !== -1) {
              handle(tlsSocket, rest.slice(0, end));
              rest = rest.slice(end + 2);
            }
          });
          tlsSocket.write('220 relay.test ESMTP\r\n');
        });
      } else if (line.startsWith('MAIL FROM') || line.startsWith('RCPT TO') || line === '.') socket.write('250 OK\r\n');
      else if (line === 'DATA') socket.write('354 Go ahead\r\n');
      else if (line === 'QUIT') { socket.write('221 Bye\r\n'); (secured || socket).end(); }
    };
    client.on('data', (chunk) => {
      let rest = chunk.toString('utf8');
      let end;
      while ((end = rest.indexOf('\r\n')) !== -1) {
        handle(client, rest.slice(0, end));
        rest = rest.slice(end + 2);
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, received }));
  });
}

test('sendResetEmail delivers the message over SMTP with STARTTLS', async () => {
  const { server, port, received } = await startFakeRelay();
  try {
    await sendResetEmail(
      { mailFrom: 'TrackBuzz <no-reply@trackbuzz.test>', smtpHost: '127.0.0.1', smtpPort: port },
      'listener@example.com',
      'token-456',
    );
    const text = received.join('\n');
    assert.match(text, /MAIL FROM:<no-reply@trackbuzz\.test>/);
    assert.match(text, /RCPT TO:<listener@example\.com>/);
    assert.match(text, /token-456/);
  } finally {
    server.close();
    server.unref();
  }
});
