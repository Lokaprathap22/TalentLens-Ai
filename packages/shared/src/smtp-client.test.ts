import { EventEmitter } from 'node:events';
import type net from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { SmtpClient, type SmtpMessage } from './smtp-client.js';

class MockSocket extends EventEmitter {
  public destroyed = false;
  public written: string[] = [];
  private readonly responder: (cmd: string, sock: MockSocket) => void;

  constructor(responder: (cmd: string, sock: MockSocket) => void) {
    super();
    this.responder = responder;
  }

  public write(chunk: string, _enc?: unknown, cb?: (err?: Error | null) => void): boolean {
    this.written.push(chunk);
    if (typeof cb === 'function') cb(null);
    setImmediate(() => this.responder(chunk, this));
    return true;
  }

  public emitChunk(text: string): void {
    this.emit('data', Buffer.from(text, 'utf8'));
  }

  public destroy(): this {
    this.destroyed = true;
    return this;
  }
}

const sampleMessage: SmtpMessage = {
  from: 'no-reply@talentlens.ai',
  to: 'candidate@example.com',
  subject: 'Consent Request',
  html: '<p>Hello</p>',
  text: 'Hello',
  idempotencyKey: 'consent_invite:0123456789abcdef0123456789abcdef',
};

describe('@talentlens/shared/smtp-client', () => {
  it('completes STARTTLS upgrade, re-issues EHLO, authenticates, and delivers message', async () => {
    const tlsSock = new MockSocket((cmd, s) => {
      if (cmd.startsWith('EHLO')) {
        s.emitChunk('250-smtp.example.com\r\n250-AUTH PLAIN LOGIN\r\n250 OK\r\n');
      } else if (cmd.startsWith('AUTH PLAIN')) {
        s.emitChunk('235 Authentication successful\r\n');
      } else if (cmd.startsWith('MAIL FROM')) {
        s.emitChunk('250 OK\r\n');
      } else if (cmd.startsWith('RCPT TO')) {
        s.emitChunk('250 OK\r\n');
      } else if (cmd.trim() === 'DATA') {
        s.emitChunk('354 Start mail input\r\n');
      } else if (cmd.includes('\r\n.\r\n')) {
        s.emitChunk('250 2.0.0 Ok: queued as MSG-TLS-99\r\n');
      } else if (cmd.startsWith('QUIT')) {
        s.emitChunk('221 Bye\r\n');
      }
    });

    const plainSock = new MockSocket((cmd, s) => {
      if (cmd.startsWith('EHLO')) {
        s.emitChunk('250-smtp.example.com\r\n250 STARTTLS\r\n');
      } else if (cmd.startsWith('STARTTLS')) {
        s.emitChunk('220 Ready to start TLS\r\n');
      }
    });

    const tlsUpgradeFactory = vi.fn(async () => tlsSock as unknown as net.Socket);

    const client = new SmtpClient({
      host: 'smtp.example.com',
      port: 2525, // Non-587 port
      nodeEnv: 'production', // Must default requireTls=true
      auth: { user: 'mailer', pass: 'super-secret-smtp-pass' },
      socketFactory: async () => {
        setImmediate(() => plainSock.emitChunk('220 smtp.example.com ESMTP\r\n'));
        return plainSock as unknown as net.Socket;
      },
      tlsUpgradeFactory,
    });

    const result = await client.send(sampleMessage);
    expect(result.success).toBe(true);
    expect(result.messageId).toBe('MSG-TLS-99');
    expect(tlsUpgradeFactory).toHaveBeenCalledTimes(1);
    expect(
      tlsSock.written.some((w) =>
        w.includes('X-TalentLens-Idempotency: consent_invite:0123456789abcdef0123456789abcdef'),
      ),
    ).toBe(true);
  });

  it('fails closed in production/staging on non-587 port when STARTTLS is unavailable (no silent plaintext downgrade)', async () => {
    for (const env of ['production', 'staging']) {
      const plainSock = new MockSocket((cmd, s) => {
        if (cmd.startsWith('EHLO')) {
          s.emitChunk('250-smtp.example.com\r\n250 SIZE 10240000\r\n');
        }
      });

      const client = new SmtpClient({
        host: 'smtp.example.com',
        port: 2525,
        nodeEnv: env,
        socketFactory: async () => {
          setImmediate(() => plainSock.emitChunk('220 smtp.example.com ESMTP\r\n'));
          return plainSock as unknown as net.Socket;
        },
      });

      const result = await client.send(sampleMessage);
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/STARTTLS is required/i);
    }
  });

  it('rejects pipelined plaintext data buffered across STARTTLS 220 response (RFC 3207 §4.2 / CVE-2011-0411)', async () => {
    const plainSock = new MockSocket((cmd, s) => {
      if (cmd.startsWith('EHLO')) {
        s.emitChunk('250-smtp.example.com\r\n250 STARTTLS\r\n');
      } else if (cmd.startsWith('STARTTLS')) {
        // MITM injects extra plaintext reply immediately after 220 Ready
        s.emitChunk('220 Ready to start TLS\r\n250 Injected pre-TLS EHLO\r\n');
      }
    });

    const tlsUpgradeFactory = vi.fn();

    const client = new SmtpClient({
      host: 'smtp.example.com',
      port: 587,
      requireTls: true,
      socketFactory: async () => {
        setImmediate(() => plainSock.emitChunk('220 smtp.example.com ESMTP\r\n'));
        return plainSock as unknown as net.Socket;
      },
      tlsUpgradeFactory,
    });

    const result = await client.send(sampleMessage);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/unexpected plaintext data buffered after STARTTLS/i);
    expect(tlsUpgradeFactory).not.toHaveBeenCalled();
  });

  it('handles TLS handshake failure cleanly without leaking credentials', async () => {
    const plainSock = new MockSocket((cmd, s) => {
      if (cmd.startsWith('EHLO')) {
        s.emitChunk('250-smtp.example.com\r\n250 STARTTLS\r\n');
      } else if (cmd.startsWith('STARTTLS')) {
        s.emitChunk('220 Ready\r\n');
      }
    });

    const client = new SmtpClient({
      host: 'smtp.example.com',
      port: 587,
      requireTls: true,
      auth: { user: 'mailer', pass: 'top-secret-password-999' },
      socketFactory: async () => {
        setImmediate(() => plainSock.emitChunk('220 smtp.example.com ESMTP\r\n'));
        return plainSock as unknown as net.Socket;
      },
      tlsUpgradeFactory: async () => {
        throw new Error('CERT_HAS_EXPIRED during TLS handshake');
      },
    });

    const result = await client.send(sampleMessage);
    expect(result.success).toBe(false);
    expect(result.isPermanentFailure).toBe(true);
    expect(result.error).toContain('CERT_HAS_EXPIRED');
    expect(result.error).not.toContain('top-secret-password-999');
  });

  it('handles fragmented responses and multiple responses coalesced in one TCP buffer', async () => {
    const sock = new MockSocket((cmd, s) => {
      if (cmd.startsWith('EHLO')) {
        // Fragmented across 3 chunks
        s.emitChunk('250-smtp.');
        queueMicrotask(() => {
          s.emitChunk('example.com\r\n250 ');
          queueMicrotask(() => s.emitChunk('SIZE 10000\r\n'));
        });
      } else if (cmd.startsWith('MAIL FROM')) {
        // Two pipelined replies coalesced in one chunk (MAIL FROM + RCPT TO)
        s.emitChunk('250 2.1.0 Originator ok\r\n250 2.1.5 Recipient ok\r\n');
      } else if (cmd.startsWith('RCPT TO')) {
        // Already coalesced above
      } else if (cmd.trim() === 'DATA') {
        s.emitChunk('354 Go ahead\r\n');
      } else if (cmd.includes('\r\n.\r\n')) {
        s.emitChunk('250 Ok queued as MSG-FRAG-1\r\n');
      } else if (cmd.startsWith('QUIT')) {
        s.emitChunk('221 Bye\r\n');
      }
    });

    const client = new SmtpClient({
      host: '127.0.0.1',
      port: 1025,
      nodeEnv: 'test',
      requireTls: false,
      socketFactory: async () => {
        setImmediate(() => sock.emitChunk('220 local ESMTP\r\n'));
        return sock as unknown as net.Socket;
      },
    });

    const result = await client.send(sampleMessage);
    expect(result.success).toBe(true);
    expect(result.messageId).toBe('MSG-FRAG-1');
  });

  it('rejects immediately on premature socket closure and handles auth/transient/permanent delivery failures', async () => {
    // 1. Premature close
    const closingSock = new MockSocket((cmd, s) => {
      if (cmd.startsWith('EHLO')) {
        s.emit('close');
      }
    });
    const closeClient = new SmtpClient({
      host: '127.0.0.1',
      port: 1025,
      nodeEnv: 'test',
      requireTls: false,
      socketTimeoutMs: 5000,
      socketFactory: async () => {
        setImmediate(() => closingSock.emitChunk('220 local ESMTP\r\n'));
        return closingSock as unknown as net.Socket;
      },
    });
    const closeRes = await closeClient.send(sampleMessage);
    expect(closeRes.success).toBe(false);
    expect(closeRes.isPermanentFailure).toBe(false);
    expect(closeRes.error).toMatch(/closed unexpectedly/i);

    // 2. Auth failure (535) redacts password
    const authFailSock = new MockSocket((cmd, s) => {
      if (cmd.startsWith('EHLO')) {
        s.emitChunk('250-smtp.example.com\r\n250 AUTH PLAIN\r\n');
      } else if (cmd.startsWith('AUTH PLAIN')) {
        s.emitChunk('535 5.7.8 Authentication failed for superSecretPass123\r\n');
      }
    });
    const authClient = new SmtpClient({
      host: '127.0.0.1',
      port: 1025,
      nodeEnv: 'test',
      requireTls: false,
      auth: { user: 'u', pass: 'superSecretPass123' },
      socketFactory: async () => {
        setImmediate(() => authFailSock.emitChunk('220 local ESMTP\r\n'));
        return authFailSock as unknown as net.Socket;
      },
    });
    const authRes = await authClient.send(sampleMessage);
    expect(authRes.success).toBe(false);
    expect(authRes.isPermanentFailure).toBe(true);
    expect(authRes.error).not.toContain('superSecretPass123');

    // 3. Transient 451 delivery failure is retryable (isPermanentFailure: false)
    const transientSock = new MockSocket((cmd, s) => {
      if (cmd.startsWith('EHLO')) s.emitChunk('250 OK\r\n');
      else if (cmd.startsWith('MAIL FROM')) s.emitChunk('250 OK\r\n');
      else if (cmd.startsWith('RCPT TO')) s.emitChunk('451 4.7.1 Greylisted, try again later\r\n');
    });
    const retryClient = new SmtpClient({
      host: '127.0.0.1',
      port: 1025,
      nodeEnv: 'test',
      requireTls: false,
      socketFactory: async () => {
        setImmediate(() => transientSock.emitChunk('220 local ESMTP\r\n'));
        return transientSock as unknown as net.Socket;
      },
    });
    const retryRes = await retryClient.send(sampleMessage);
    expect(retryRes.success).toBe(false);
    expect(retryRes.isPermanentFailure).toBe(false);
  });

  it('rejects unexpected malformed SMTP response lines', async () => {
    const badSock = new MockSocket((cmd, s) => {
      if (cmd.startsWith('EHLO')) {
        s.emitChunk('GARBAGE NOT AN SMTP REPLY\r\n');
      }
    });

    const client = new SmtpClient({
      host: '127.0.0.1',
      port: 1025,
      nodeEnv: 'test',
      requireTls: false,
      socketFactory: async () => {
        setImmediate(() => badSock.emitChunk('220 local ESMTP\r\n'));
        return badSock as unknown as net.Socket;
      },
    });

    const res = await client.send(sampleMessage);
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/Malformed SMTP server response/i);
  });
});
