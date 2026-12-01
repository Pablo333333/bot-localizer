import {
  CanActivate,
  ExecutionContext,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { timingSafeEqual } from 'crypto';
import type { Request } from 'express';
import Retell from 'retell-sdk';

type RawBodyRequest = Request & { rawBody?: Buffer | string };

/**
 * Auth para POST /webhooks/retell* (Sheets + AGENDAR_LLAMADA).
 *
 * Métodos aceptados (basta con que uno sea válido):
 * 1. Firma oficial de Retell en cabecera `x-retell-signature`, verificada con
 *    `Retell.verify(rawBody, key, signature)` usando `rawBody: true`.
 *    Acepta múltiples claves candidatas: `RETELL_WEBHOOK_SIGNING_KEY`,
 *    `RETELL_WEBHOOK_SIGNING_KEYS` (separadas por coma) y `RETELL_API_KEY`.
 * 2. Secreto compartido (`RETELL_WEBHOOK_SECRET` o, compat, `RETELL_TOOL_SECRET`)
 *    en cabecera (`x-localicer-tool-key` | `x-retell-webhook-secret` | `x-api-key`
 *    | `Authorization: Bearer`) o query param (`?secret=` | `?token=`).
 */
@Injectable()
export class RetellWebhookGuard implements CanActivate {
  private readonly logger = new Logger(RetellWebhookGuard.name);

  constructor(private readonly config: ConfigService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const signingKeys = this.resolveRetellSigningKeys();
    const expectedSecrets = this.resolveExpectedSecrets();

    if (signingKeys.length === 0 && expectedSecrets.length === 0) {
      this.logger.error(
        'RETELL_API_KEY, RETELL_WEBHOOK_SIGNING_KEY y RETELL_WEBHOOK_SECRET no configurados — se rechazan webhooks Retell',
      );
      throw new UnauthorizedException(
        'Retell webhook authentication is not configured',
      );
    }

    const request = context.switchToHttp().getRequest<RawBodyRequest>();

    if (expectedSecrets.length > 0) {
      const provided = this.extractProvidedSecret(request);
      if (
        provided &&
        expectedSecrets.some((expected) => this.safeEquals(provided, expected))
      ) {
        return true;
      }
      const querySecret = this.extractQuerySecret(request);
      if (
        querySecret &&
        expectedSecrets.some((expected) => this.safeEquals(querySecret, expected))
      ) {
        return true;
      }
    }

    const signature = this.extractRetellSignature(request);
    if (signature && signingKeys.length > 0) {
      for (const key of signingKeys) {
        if (await this.verifyRetellSignature(request, key, signature)) {
          return true;
        }
      }
    }

    this.logger.warn(
      `Webhook Retell no autorizado path=${request.path || request.url} hasSig=${Boolean(signature)} hasSecret=${Boolean(this.extractProvidedSecret(request))} hasQuerySecret=${Boolean(this.extractQuerySecret(request))} signingKeys=${signingKeys.length}`,
    );
    throw new UnauthorizedException('Invalid Retell webhook signature or secret');
  }

  private resolveRetellSigningKeys(): string[] {
    const keys: string[] = [];
    const pushKey = (raw: unknown) => {
      const s = String(raw ?? '').trim();
      if (s && !keys.includes(s)) keys.push(s);
    };

    pushKey(this.config.get('RETELL_WEBHOOK_SIGNING_KEY'));
    const multi = String(
      this.config.get('RETELL_WEBHOOK_SIGNING_KEYS') ?? '',
    ).trim();
    if (multi) {
      for (const part of multi.split(',')) {
        pushKey(part);
      }
    }
    pushKey(this.config.get('RETELL_API_KEY'));
    return keys;
  }

  private resolveExpectedSecrets(): string[] {
    const secrets: string[] = [];
    for (const raw of [
      this.config.get('RETELL_WEBHOOK_SECRET'),
      this.config.get('RETELL_TOOL_SECRET'),
    ]) {
      const s = String(raw ?? '').trim();
      if (s && !secrets.includes(s)) secrets.push(s);
    }
    return secrets;
  }

  private extractRetellSignature(request: RawBodyRequest): string | undefined {
    const raw = request.headers['x-retell-signature'];
    const value = Array.isArray(raw) ? raw[0] : raw;
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
  }

  private async verifyRetellSignature(
    request: RawBodyRequest,
    apiKey: string,
    signature: string,
  ): Promise<boolean> {
    const rawBody = this.resolveRawBody(request);
    if (rawBody) {
      try {
        if (await Retell.verify(rawBody, apiKey, signature)) {
          return true;
        }
      } catch {
        // try fallback below
      }
    }
    if (request.body !== undefined) {
      const serialized = JSON.stringify(request.body);
      if (serialized && serialized !== rawBody) {
        try {
          if (await Retell.verify(serialized, apiKey, signature)) {
            return true;
          }
        } catch {
          return false;
        }
      }
    }
    return false;
  }

  private resolveRawBody(request: RawBodyRequest): string {
    if (Buffer.isBuffer(request.rawBody)) {
      return request.rawBody.toString('utf8');
    }
    if (typeof request.rawBody === 'string') {
      return request.rawBody;
    }
    if (request.body !== undefined) {
      return JSON.stringify(request.body);
    }
    return '';
  }

  private safeEquals(a: string, b: string): boolean {
    const bufA = Buffer.from(a);
    const bufB = Buffer.from(b);
    if (bufA.length !== bufB.length) return false;
    return timingSafeEqual(bufA, bufB);
  }

  private extractProvidedSecret(request: RawBodyRequest): string | undefined {
    const headers = request.headers || {};
    const candidates = [
      headers['x-localicer-tool-key'],
      headers['x-retell-webhook-secret'],
      headers['x-api-key'],
      this.bearerToken(
        typeof headers.authorization === 'string'
          ? headers.authorization
          : undefined,
      ),
    ];
    for (const raw of candidates) {
      const value = Array.isArray(raw) ? raw[0] : raw;
      if (typeof value === 'string' && value.trim()) {
        return value.trim();
      }
    }
    return undefined;
  }

  private extractQuerySecret(request: RawBodyRequest): string | undefined {
    const query = (request.query || {}) as Record<string, unknown>;
    const candidates = [query.secret, query.token];
    for (const raw of candidates) {
      const value = Array.isArray(raw) ? raw[0] : raw;
      if (typeof value === 'string' && value.trim()) {
        return value.trim();
      }
    }
    return undefined;
  }

  private bearerToken(authorization?: string): string | undefined {
    if (!authorization?.startsWith('Bearer ')) return undefined;
    return authorization.slice(7).trim();
  }
}
