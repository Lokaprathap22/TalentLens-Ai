import net from 'node:net';
import tls from 'node:tls';
import { randomUUID } from 'node:crypto';

export interface SmtpAuthCredentials {
  user: string;
  pass: string;
}

export interface SmtpClientOptions {
  host: string;
  port: number;
  secure?: boolean | undefined; // true for port 465 SMTPS
  requireTls?: boolean | undefined; // true to enforce STARTTLS upgrade on plaintext ports
  rejectUnauthorized?: boolean | undefined; // default true; strict TLS certificate validation
  nodeEnv?: string | undefined; // optional override for environment TLS policy
  auth?: SmtpAuthCredentials | undefined;
  connectionTimeoutMs?: number | undefined; // default 10000ms
  socketTimeoutMs?: number | undefined; // default 15000ms
  clientHostname?: string | undefined; // default 'talentlens.ai'
  socketFactory?:
    | ((options: {
        host: string;
        port: number;
        secure?: boolean;
      }) => Promise<net.Socket | tls.TLSSocket>)
    | undefined;
  tlsUpgradeFactory?:
    | ((options: {
        socket: net.Socket;
        host: string;
        servername?: string | undefined;
        rejectUnauthorized: boolean;
      }) => Promise<net.Socket | tls.TLSSocket>)
    | undefined;
}

export interface SmtpMessage {
  from: string;
  to: string;
  subject: string;
  html: string;
  text: string;
  idempotencyKey?: string | undefined;
}

export interface SmtpSendResult {
  success: boolean;
  messageId?: string | undefined;
  response?: string | undefined;
  error?: string | undefined;
  isPermanentFailure: boolean;
}

interface SmtpServerReply {
  code: number;
  lines: string[];
  raw: string;
}

const MAX_READ_BUFFER_BYTES = 64 * 1024;

export class SmtpClient {
  private readonly host: string;
  private readonly port: number;
  private readonly secure: boolean;
  private readonly requireTls: boolean;
  private readonly rejectUnauthorized: boolean;
  private readonly auth?: SmtpAuthCredentials | undefined;
  private readonly connectionTimeoutMs: number;
  private readonly socketTimeoutMs: number;
  private readonly clientHostname: string;
  private readonly socketFactory?:
    | ((options: {
        host: string;
        port: number;
        secure?: boolean;
      }) => Promise<net.Socket | tls.TLSSocket>)
    | undefined;
  private readonly tlsUpgradeFactory?:
    | ((options: {
        socket: net.Socket;
        host: string;
        servername?: string | undefined;
        rejectUnauthorized: boolean;
      }) => Promise<net.Socket | tls.TLSSocket>)
    | undefined;

  constructor(options: SmtpClientOptions) {
    if (!options.host || options.host.trim().length === 0) {
      throw new Error('SMTP host must be provided');
    }
    if (!options.port || options.port <= 0 || options.port > 65535) {
      throw new Error(`Invalid SMTP port: ${options.port}`);
    }

    this.host = options.host.trim();
    this.port = options.port;
    this.secure = options.secure ?? this.port === 465;

    const effectiveEnv = (options.nodeEnv ?? process.env['NODE_ENV'] ?? '').trim();
    const isProductionOrStaging = effectiveEnv === 'production' || effectiveEnv === 'staging';
    // In production and staging, require STARTTLS by default on every non-implicit-TLS port
    // so non-587 ports cannot silently downgrade to plaintext.
    this.requireTls =
      options.requireTls ?? (isProductionOrStaging ? !this.secure : this.port === 587);

    this.rejectUnauthorized = options.rejectUnauthorized ?? true;
    this.auth = options.auth;
    this.connectionTimeoutMs = options.connectionTimeoutMs ?? 10000;
    this.socketTimeoutMs = options.socketTimeoutMs ?? 15000;
    this.clientHostname = options.clientHostname ?? 'talentlens.ai';
    this.socketFactory = options.socketFactory;
    this.tlsUpgradeFactory = options.tlsUpgradeFactory;
  }

  public async send(message: SmtpMessage): Promise<SmtpSendResult> {
    if (!message.to || !message.to.includes('@')) {
      return {
        success: false,
        error: 'Invalid recipient email address',
        isPermanentFailure: true,
      };
    }

    let socket: net.Socket | tls.TLSSocket | null = null;
    let timer: NodeJS.Timeout | null = null;

    try {
      socket = await this.connectSocket();

      let readBuffer = '';
      let socketClosed = false;
      let socketFatalError: Error | null = null;
      let pendingResolve: ((reply: SmtpServerReply) => void) | null = null;
      let pendingReject: ((err: Error) => void) | null = null;

      const failPending = (err: Error) => {
        if (!socketFatalError) {
          socketFatalError = err;
        }
        if (pendingReject) {
          const reject = pendingReject;
          pendingResolve = null;
          pendingReject = null;
          reject(err);
        }
      };

      const resetTimeout = () => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          const timeoutErr = new Error(
            `SMTP socket inactivity timeout after ${this.socketTimeoutMs}ms`,
          );
          timeoutErr.name = 'SmtpTimeoutError';
          if (socket && !socket.destroyed) {
            socket.destroy(timeoutErr);
          }
          failPending(timeoutErr);
        }, this.socketTimeoutMs);
      };

      const tryExtractReply = (): SmtpServerReply | null => {
        const lines = readBuffer.split('\r\n');
        if (lines.length <= 1) {
          return null;
        }

        let expectedCode: number | null = null;
        for (let i = 0; i < lines.length - 1; i++) {
          const line = lines[i]!;
          const match = /^(\d{3})([ -])(.*)$/.exec(line);
          if (!match) {
            throw new Error(`Malformed SMTP server response line: ${line.slice(0, 120)}`);
          }
          const code = parseInt(match[1]!, 10);
          if (expectedCode === null) {
            expectedCode = code;
          } else if (code !== expectedCode) {
            throw new Error(`Inconsistent multiline SMTP reply code (${expectedCode} vs ${code})`);
          }
          const isLastLine = match[2] === ' ';
          if (isLastLine) {
            const consumed = lines.slice(0, i + 1).join('\r\n') + '\r\n';
            readBuffer = readBuffer.slice(consumed.length);
            return {
              code,
              lines: lines.slice(0, i + 1),
              raw: line,
            };
          }
        }
        return null;
      };

      const readReply = (): Promise<SmtpServerReply> => {
        resetTimeout();
        return new Promise((resolve, reject) => {
          try {
            const immediate = tryExtractReply();
            if (immediate) {
              return resolve(immediate);
            }
          } catch (parseErr) {
            return reject(parseErr as Error);
          }

          if (socketFatalError) {
            return reject(socketFatalError);
          }
          if (socketClosed) {
            return reject(new Error('SMTP connection closed unexpectedly while awaiting reply'));
          }

          pendingResolve = resolve;
          pendingReject = reject;
        });
      };

      const onData = (chunk: Buffer) => {
        readBuffer += chunk.toString('utf8');
        if (Buffer.byteLength(readBuffer, 'utf8') > MAX_READ_BUFFER_BYTES) {
          const overflowErr = new Error('SMTP server response exceeded maximum buffer size');
          if (socket && !socket.destroyed) {
            socket.destroy(overflowErr);
          }
          failPending(overflowErr);
          return;
        }
        if (pendingResolve) {
          try {
            const reply = tryExtractReply();
            if (reply) {
              const resolve = pendingResolve;
              pendingResolve = null;
              pendingReject = null;
              resolve(reply);
            }
          } catch (parseErr) {
            failPending(parseErr as Error);
          }
        }
      };

      const onError = (err: Error) => {
        failPending(err);
      };

      const onClose = () => {
        socketClosed = true;
        failPending(new Error('SMTP connection closed unexpectedly'));
      };

      const attachListeners = (sock: net.Socket | tls.TLSSocket) => {
        sock.on('data', onData);
        sock.on('error', onError);
        sock.on('end', onClose);
        sock.on('close', onClose);
      };

      const detachListeners = (sock: net.Socket | tls.TLSSocket) => {
        sock.removeListener('data', onData);
        sock.removeListener('error', onError);
        sock.removeListener('end', onClose);
        sock.removeListener('close', onClose);
      };

      attachListeners(socket);

      const greeting = await readReply();
      if (greeting.code !== 220) {
        throw this.createSmtpError(greeting.code, `Server rejected connection: ${greeting.raw}`);
      }

      await this.sendCommand(socket, `EHLO ${this.clientHostname}`);
      let ehloReply = await readReply();
      if (ehloReply.code !== 250) {
        await this.sendCommand(socket, `HELO ${this.clientHostname}`);
        ehloReply = await readReply();
        if (ehloReply.code !== 250) {
          throw this.createSmtpError(ehloReply.code, `EHLO/HELO failed: ${ehloReply.raw}`);
        }
      }

      const serverCapabilities = ehloReply.lines.map((l) => l.toUpperCase());
      const supportsStartTls = serverCapabilities.some((l) => /\bSTARTTLS\b/.test(l));

      if (!this.secure) {
        if (supportsStartTls) {
          await this.sendCommand(socket, 'STARTTLS');
          const startTlsReply = await readReply();
          if (startTlsReply.code !== 220) {
            throw this.createSmtpError(startTlsReply.code, `STARTTLS failed: ${startTlsReply.raw}`);
          }

          // RFC 3207 §4.2 / CVE-2011-0411: Reject any buffered plaintext pipelined after 220 Ready
          if (readBuffer.length > 0) {
            throw new Error(
              'SMTP protocol violation: unexpected plaintext data buffered after STARTTLS 220 response',
            );
          }

          detachListeners(socket);
          resetTimeout();
          socket = await this.upgradeSocketToTls(socket as net.Socket);
          readBuffer = '';
          socketClosed = false;
          socketFatalError = null;
          attachListeners(socket);

          await this.sendCommand(socket, `EHLO ${this.clientHostname}`);
          ehloReply = await readReply();
          if (ehloReply.code !== 250) {
            throw this.createSmtpError(ehloReply.code, `Post-TLS EHLO failed: ${ehloReply.raw}`);
          }
        } else if (this.requireTls) {
          throw new Error(
            'STARTTLS is required by configuration but not supported by remote SMTP server',
          );
        }
      }

      if (this.auth && this.auth.user && this.auth.pass) {
        const upgradedCapabilities = ehloReply.lines.map((l) => l.toUpperCase());
        const hasAuthPlain = upgradedCapabilities.some(
          (l) => l.includes('AUTH') && l.includes('PLAIN'),
        );
        const hasAuthLogin = upgradedCapabilities.some(
          (l) => l.includes('AUTH') && l.includes('LOGIN'),
        );

        if (hasAuthPlain) {
          const authString = `\0${this.auth.user}\0${this.auth.pass}`;
          const encoded = Buffer.from(authString, 'utf8').toString('base64');
          await this.sendCommand(socket, `AUTH PLAIN ${encoded}`);
          const authReply = await readReply();
          if (authReply.code !== 235) {
            throw this.createSmtpError(
              authReply.code,
              `SMTP AUTH PLAIN rejected: ${authReply.raw}`,
            );
          }
        } else if (hasAuthLogin) {
          await this.sendCommand(socket, 'AUTH LOGIN');
          const prompt1 = await readReply();
          if (prompt1.code !== 334) {
            throw this.createSmtpError(
              prompt1.code,
              `SMTP AUTH LOGIN prompt 1 rejected: ${prompt1.raw}`,
            );
          }
          await this.sendCommand(socket, Buffer.from(this.auth.user, 'utf8').toString('base64'));
          const prompt2 = await readReply();
          if (prompt2.code !== 334) {
            throw this.createSmtpError(
              prompt2.code,
              `SMTP AUTH LOGIN prompt 2 rejected: ${prompt2.raw}`,
            );
          }
          await this.sendCommand(socket, Buffer.from(this.auth.pass, 'utf8').toString('base64'));
          const authReply = await readReply();
          if (authReply.code !== 235) {
            throw this.createSmtpError(
              authReply.code,
              `SMTP AUTH LOGIN password rejected: ${authReply.raw}`,
            );
          }
        } else {
          const authString = `\0${this.auth.user}\0${this.auth.pass}`;
          const encoded = Buffer.from(authString, 'utf8').toString('base64');
          await this.sendCommand(socket, `AUTH PLAIN ${encoded}`);
          const authReply = await readReply();
          if (authReply.code !== 235) {
            throw this.createSmtpError(authReply.code, `SMTP AUTH rejected: ${authReply.raw}`);
          }
        }
      }

      const envelopeFrom = this.sanitizeEnvelopeAddress(message.from);
      await this.sendCommand(socket, `MAIL FROM:<${envelopeFrom}>`);
      const mailFromReply = await readReply();
      if (mailFromReply.code !== 250) {
        throw this.createSmtpError(mailFromReply.code, `MAIL FROM rejected: ${mailFromReply.raw}`);
      }

      const envelopeTo = this.sanitizeEnvelopeAddress(message.to);
      await this.sendCommand(socket, `RCPT TO:<${envelopeTo}>`);
      const rcptToReply = await readReply();
      if (rcptToReply.code !== 250 && rcptToReply.code !== 251) {
        throw this.createSmtpError(rcptToReply.code, `RCPT TO rejected: ${rcptToReply.raw}`);
      }

      await this.sendCommand(socket, 'DATA');
      const dataReply = await readReply();
      if (dataReply.code !== 354) {
        throw this.createSmtpError(dataReply.code, `DATA command rejected: ${dataReply.raw}`);
      }

      const mimePayload = this.buildMimeMessage(message);
      await this.sendData(socket, mimePayload);
      const deliveryReply = await readReply();
      if (deliveryReply.code !== 250) {
        throw this.createSmtpError(
          deliveryReply.code,
          `Message delivery rejected: ${deliveryReply.raw}`,
        );
      }

      try {
        await this.sendCommand(socket, 'QUIT');
        await readReply();
      } catch {
        // Ignore quit reply failure
      }

      const extractedId =
        this.extractMessageId(deliveryReply.raw) ?? `<${randomUUID()}@${this.host}>`;

      return {
        success: true,
        messageId: extractedId,
        response: deliveryReply.raw,
        isPermanentFailure: false,
      };
    } catch (err: unknown) {
      const error = err as Error & { code?: number; isPermanentFailure?: boolean };
      const rawMessage = error.message || 'SMTP delivery failure';
      const sanitizedError = this.sanitizeErrorMessage(rawMessage);
      const isPermanent = error.isPermanentFailure ?? this.isPermanentError(error);

      return {
        success: false,
        error: sanitizedError,
        isPermanentFailure: isPermanent,
      };
    } finally {
      if (timer) clearTimeout(timer);
      if (socket && !socket.destroyed) {
        socket.destroy();
      }
    }
  }

  private sanitizeErrorMessage(message: string): string {
    let safe = message;
    if (this.auth?.pass) {
      safe = safe.split(this.auth.pass).join('[redacted]');
      const encodedPass = Buffer.from(this.auth.pass, 'utf8').toString('base64');
      if (encodedPass.length >= 4) {
        safe = safe.split(encodedPass).join('[redacted]');
      }
    }
    if (this.auth?.user && this.auth?.pass) {
      const plainToken = Buffer.from(`\0${this.auth.user}\0${this.auth.pass}`, 'utf8').toString(
        'base64',
      );
      safe = safe.split(plainToken).join('[redacted]');
    }
    return safe;
  }

  private upgradeSocketToTls(plainSocket: net.Socket): Promise<net.Socket | tls.TLSSocket> {
    const servername = net.isIP(this.host) === 0 ? this.host : undefined;
    if (this.tlsUpgradeFactory) {
      return this.tlsUpgradeFactory({
        socket: plainSocket,
        host: this.host,
        servername,
        rejectUnauthorized: this.rejectUnauthorized,
      });
    }

    return new Promise<tls.TLSSocket>((resolve, reject) => {
      let settled = false;
      const tlsSocket = tls.connect({
        socket: plainSocket,
        host: this.host,
        ...(servername ? { servername } : {}),
        rejectUnauthorized: this.rejectUnauthorized,
      });
      const cleanup = () => {
        tlsSocket.off('secureConnect', onSecureConnect);
        tlsSocket.off('error', onError);
        tlsSocket.off('close', onClose);
      };
      const onSecureConnect = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(tlsSocket);
      };
      const onError = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (!tlsSocket.destroyed) {
          tlsSocket.destroy();
        }
        reject(err);
      };
      const onClose = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error('SMTP connection closed during STARTTLS handshake'));
      };
      tlsSocket.once('secureConnect', onSecureConnect);
      tlsSocket.once('error', onError);
      tlsSocket.once('close', onClose);
    });
  }

  private connectSocket(): Promise<net.Socket | tls.TLSSocket> {
    if (this.socketFactory) {
      return this.socketFactory({ host: this.host, port: this.port, secure: this.secure });
    }

    return new Promise((resolve, reject) => {
      let timeoutTimer: NodeJS.Timeout | null = null;

      const onTimeout = () => {
        if (sock && !sock.destroyed) {
          sock.destroy();
        }
        const err = new Error(
          `Connection timeout after ${this.connectionTimeoutMs}ms to ${this.host}:${this.port}`,
        );
        err.name = 'SmtpConnectionTimeoutError';
        reject(err);
      };

      timeoutTimer = setTimeout(onTimeout, this.connectionTimeoutMs);

      let sock: net.Socket | tls.TLSSocket;

      if (this.secure) {
        sock = tls.connect({
          host: this.host,
          port: this.port,
          ...(net.isIP(this.host) === 0 ? { servername: this.host } : {}),
          rejectUnauthorized: this.rejectUnauthorized,
        });
        (sock as tls.TLSSocket).once('secureConnect', () => {
          if (timeoutTimer) clearTimeout(timeoutTimer);
          resolve(sock);
        });
      } else {
        sock = net.createConnection({
          host: this.host,
          port: this.port,
        });
        sock.once('connect', () => {
          if (timeoutTimer) clearTimeout(timeoutTimer);
          resolve(sock);
        });
      }

      sock.once('error', (err) => {
        if (timeoutTimer) clearTimeout(timeoutTimer);
        reject(err);
      });
    });
  }

  private sendCommand(socket: net.Socket | tls.TLSSocket, cmd: string): Promise<void> {
    return new Promise((resolve, reject) => {
      socket.write(`${cmd}\r\n`, 'utf8', (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  public sanitizeHeaderValue(value: string): string {
    return value.replace(/[\r\n]+/g, ' ').trim();
  }

  public sanitizeEnvelopeAddress(address: string): string {
    if (!address || typeof address !== 'string') {
      throw new Error('Invalid envelope email address: address must be a non-empty string');
    }

    for (let i = 0; i < address.length; i++) {
      const code = address.charCodeAt(i);
      if (code <= 31 || code === 127) {
        throw new Error(
          `Invalid envelope email address: illegal characters detected in "${address}"`,
        );
      }
    }

    const angleMatch = /<([^>]+)>/.exec(address);
    const candidate = (angleMatch ? angleMatch[1] : address)!.trim();

    const emailRegex =
      /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+$/;
    if (!emailRegex.test(candidate)) {
      throw new Error(
        `Invalid envelope email address: "${address}" does not match RFC 5321 syntax`,
      );
    }

    return candidate.toLowerCase();
  }

  public encodeHeaderValue(value: string): string {
    const sanitized = this.sanitizeHeaderValue(value);
    if (/^[\x20-\x7E]*$/.test(sanitized)) {
      return sanitized;
    }
    const encoded = Buffer.from(sanitized, 'utf8').toString('base64');
    return `=?utf-8?B?${encoded}?=`;
  }

  public formatHeaderAddress(value: string): string {
    const sanitized = this.sanitizeHeaderValue(value);
    const match = /^(.*)<([^>]+)>$/.exec(sanitized);
    if (match) {
      const displayName = match[1]!.trim();
      const address = match[2]!.replace(/[\r\n\s<>]+/g, '').trim();
      const encodedName = this.encodeHeaderValue(displayName);
      return `${encodedName} <${address}>`;
    }
    return this.sanitizeHeaderValue(value);
  }

  private sendData(socket: net.Socket | tls.TLSSocket, data: string): Promise<void> {
    return new Promise((resolve, reject) => {
      // Normalize bare CR/LF to strict CRLF (RFC 5321 §2.3.8) BEFORE dot-stuffing (RFC 5321 §4.5.2)
      const normalized = data.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\n/g, '\r\n');
      let stuffed = normalized.replace(/\r\n\./g, '\r\n..');
      if (stuffed.startsWith('.')) {
        stuffed = '.' + stuffed;
      }
      const payload = stuffed.endsWith('\r\n') ? `${stuffed}.\r\n` : `${stuffed}\r\n.\r\n`;
      socket.write(payload, 'utf8', (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  private buildMimeMessage(message: SmtpMessage): string {
    const boundary = `----=_Part_${randomUUID()}`;
    const dateHeader = new Date().toUTCString();
    const messageId = `<${Date.now()}.${randomUUID().slice(0, 8)}@${this.host}>`;

    const headers = [
      `From: ${this.formatHeaderAddress(message.from)}`,
      `To: ${this.formatHeaderAddress(message.to)}`,
      `Subject: ${this.encodeHeaderValue(message.subject)}`,
      `Date: ${dateHeader}`,
      `Message-ID: ${messageId}`,
      `MIME-Version: 1.0`,
      `Content-Type: multipart/alternative; boundary="${boundary}"`,
    ];

    if (message.idempotencyKey) {
      headers.push(
        `X-TalentLens-Idempotency: ${this.sanitizeHeaderValue(message.idempotencyKey).slice(0, 96)}`,
      );
    }

    const body = [
      headers.join('\r\n'),
      '',
      `--${boundary}`,
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: 8bit',
      '',
      message.text,
      '',
      `--${boundary}`,
      'Content-Type: text/html; charset=utf-8',
      'Content-Transfer-Encoding: 8bit',
      '',
      message.html,
      '',
      `--${boundary}--`,
    ].join('\r\n');

    return body;
  }

  private extractMessageId(responseLine: string): string | null {
    const match = /(?:queued as|id=|message-id:?)\s*([^\s<]+)/i.exec(responseLine);
    if (match && match[1]) {
      return match[1].replace(/[<>,.]/g, '');
    }
    return null;
  }

  private createSmtpError(
    code: number,
    message: string,
  ): Error & { code: number; isPermanentFailure: boolean } {
    const err = new Error(`SMTP error (${code}): ${message}`) as Error & {
      code: number;
      isPermanentFailure: boolean;
    };
    err.code = code;
    err.isPermanentFailure = code >= 500 && code < 600;
    return err;
  }

  private isPermanentError(error: Error & { code?: number }): boolean {
    if (error.code && error.code >= 500 && error.code < 600) {
      return true;
    }
    const msg = error.message.toLowerCase();
    return (
      msg.includes('user unknown') ||
      msg.includes('invalid recipient') ||
      msg.includes('mailbox unavailable') ||
      msg.includes('relay access denied') ||
      msg.includes('authentication failed') ||
      /\b535\b/.test(msg) ||
      /\b55[0134]\b/.test(msg) ||
      msg.includes('cert_has_expired') ||
      msg.includes('unable_to_verify_leaf_signature')
    );
  }
}
