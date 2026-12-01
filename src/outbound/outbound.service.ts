import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import Retell from 'retell-sdk';
import { SheetsService } from '../sheets/sheets.service';
import { resolveRetellFromNumber } from '../nurturing/toni-fase3.constants';
import {
  OUTBOUND_AUTO_DIAL_PAUSED,
  OUTBOUND_AUTO_DIAL_PAUSED_LOG,
  OUTBOUND_CALLS_DISABLED_LOG,
  OUTBOUND_PHASE1_ACTIVE_LOG,
  describeOutboundMode,
  isOutboundCallsEnabled,
} from './outbound-enabled';
import {
  PAUSE_ALL_AUTOMATIONS_LOG,
  isPauseAllAutomations,
} from './pause-automations';
import { describePhase3Allowlist } from '../nurturing/phase3-allowlist';
import {
  findAnuncioRevisadoHeader,
  isAnuncioRevisadoSi,
  readAnuncioRevisadoRaw,
} from '../nurturing/sync/anuncio-revisado';
import { buildRetellDynamicVariables, RETELL_OUTBOUND_VARIABLE_KEYS } from './retell-dynamic-variables';
import {
  OUTBOUND_HOURS_DESCRIPTION,
  OUTBOUND_TIMEZONE,
  isWithinOutboundCallHours,
  pickOutboundInterCallDelayMs,
  resolveMaxDailyCalls,
  resolveOutboundDelayRangeMs,
} from './outbound-schedule';
import {
  matchesOutboundTestPhone,
  resolveOutboundTestPhoneOnly,
} from './outbound-test-phone';
import {
  OUTBOUND_SANDBOX_WHITELIST_E164,
  OUTBOUND_SANDBOX_WHITELIST_LOG,
  SKIPPED_SANDBOX_WHITELIST,
  isAllowedOutboundSandboxPhone,
  isOutboundSandboxWhitelistEnabled,
  safeCreatePhoneCall,
} from './outbound-sandbox-whitelist';
import {
  isWithinCallCooldown,
  latestAttemptTimestamp,
} from './outbound-call-cooldown';
import {
  isProviderTokenFailure,
  OUTBOUND_CYCLE_STALE_MS,
  shouldSkipOutboundCycle,
  withTimeout,
} from './outbound-cycle-guard';
import { PrismaService } from '../prisma/prisma.service';
import {
  FASE1_ENROLLMENT_BLOCK_STATUSES,
  FASE1_MARKED_LLAMADO,
  fase1LeadHardBlockReason,
  fase1SheetHardBlockReason,
  isLlamadoClearedForRetry,
  shouldBlockOnExistingCallId,
} from './outbound-fase1-guard';
import { formatE164Spain } from '../nurturing/utils/phone.util';
import { formatOutboundE164 } from './outbound-phone';

const SHEET_NAME = 'Localizados';
const COL_LLAMADO = 'Llamado';
const COL_CALL_ID = 'Call ID';
const COL_MARCA_TEMPORAL = 'Marca temporal';
const COL_FECHA_ACTUALIZACION = 'Fecha actualizacion';

const MARKED_STATUSES = FASE1_MARKED_LLAMADO;

// Teléfonos y roles exactos de la pestaña Localizados
const COL_C1_ROL = 'Contacto1 por';
const COL_C1_TEL = 'Telefono1';
const COL_C2_ROL = 'Contacto2 por';
const COL_C2_TEL = 'Telefono2';
const COL_C3_ROL = 'Contacto3 por';
const COL_C3_TEL = 'Telefono3';

const TIMEZONE = OUTBOUND_TIMEZONE;

@Injectable()
export class OutboundService {
  private readonly logger = new Logger(OutboundService.name);
  private readonly retell: Retell;
  private readonly agentId: string;
  private readonly fromNumber: string;
  private isRunning = false;
  private runningSince = 0;
  private cycleGeneration = 0;

  /** Fuente de verdad del límite diario: intentos de esta sesión/día Madrid. */
  private readonly attemptedPhonesToday = new Set<string>();
  private readonly lastAttemptByPhone = new Map<string, number>();
  private dailyAttemptCount = 0;
  private dailyAttemptDateKey = '';
  /** Próximo instante permitido para discar (ritmo orgánico 5–10 min). */
  private nextAllowedDialAt = 0;

  constructor(
    private readonly sheetsService: SheetsService,
    private readonly configService: ConfigService,
    private readonly prisma: PrismaService,
  ) {
    this.retell = new Retell({
      apiKey: this.configService.getOrThrow<string>('RETELL_API_KEY'),
    });
    this.agentId = this.configService.getOrThrow<string>('RETELL_OUTBOUND_AGENT_ID');
    this.logger.log(
      `[OutboundService] Agente outbound Retell activo: ${this.agentId} (RETELL_OUTBOUND_AGENT_ID)`,
    );
    this.fromNumber = resolveRetellFromNumber(
      this.configService.get<string>('RETELL_FROM_NUMBER'),
    );
    const mode = this.resolveMode();
    const delayRange = resolveOutboundDelayRangeMs({
      minRaw: this.configService.get('OUTBOUND_DELAY_MIN_MS'),
      maxRaw: this.configService.get('OUTBOUND_DELAY_MAX_MS'),
    });
    this.logger.log(
      `[OutboundService] Arranque mode=${JSON.stringify(mode)} horario=${OUTBOUND_HOURS_DESCRIPTION} espaciado=${Math.round(delayRange.minMs / 60_000)}–${Math.round(delayRange.maxMs / 60_000)} min entre llamadas`,
    );
    if (isOutboundSandboxWhitelistEnabled(
      this.configService.get('OUTBOUND_SANDBOX_WHITELIST_ENABLED'),
    )) {
      this.logger.warn(OUTBOUND_SANDBOX_WHITELIST_LOG);
    }
    if (this.areAutomationsPaused()) {
      this.logger.warn(this.pauseAutomationsLog());
    }
    if (mode.testFilterActive) {
      this.logger.warn(
        `[Outbound TEST FILTER] ACTIVO — solo ${this.configService.get('OUTBOUND_TEST_PHONE_ONLY')} (quitar para lote Fase 1 masivo)`,
      );
    }
    if (mode.phase1MassBatch && !mode.phase3NurturingEnabled) {
      this.logger.log(OUTBOUND_PHASE1_ACTIVE_LOG);
    }
  }

  /** Config leída en cada ciclo (permite cambiar env en Railway sin redeploy de código). */
  private resolveMode() {
    return describeOutboundMode({
      outboundCallsEnabled: this.configService.get('OUTBOUND_CALLS_ENABLED'),
      nurturingPhase3Enabled: this.configService.get('NURTURING_PHASE3_ENABLED'),
      testPhoneOnly: resolveOutboundTestPhoneOnly(
        this.configService.get('OUTBOUND_TEST_PHONE_ONLY'),
      ),
      maxDailyCalls: resolveMaxDailyCalls(
        this.configService.get('MAX_DAILY_CALLS'),
      ),
    });
  }

  /**
   * Lote Fase 1 cada 5 min. Solo llama L-V 10:00-14:00 y 17:00-20:30 Madrid,
   * máximo MAX_DAILY_CALLS (35). Máx. 1 llamada por ciclo, espaciadas 5–10 min
   * al azar (anti-ráfaga). Fase 3 no entra aquí.
   */
  @Cron(CronExpression.EVERY_5_MINUTES)
  async checkPendingCalls(): Promise<void> {
    if (this.areAutomationsPaused()) {
      this.logger.warn(this.pauseAutomationsLog());
      return;
    }

    const mode = this.resolveMode();
    if (!mode.outboundEnabled) {
      this.logger.log(OUTBOUND_CALLS_DISABLED_LOG);
      return;
    }

    if (!mode.phase3NurturingEnabled) {
      this.logger.log(
        `[OutboundService] Fase 3 nurturing OFF — lote Solo Fase 1 (sin WA/enroll T+7/T+10). cupo=${mode.maxDailyCalls}`,
      );
    } else {
      const allowlistDesc = describePhase3Allowlist(
        this.configService.get('NURTURING_PHASE3_PHONE_ALLOWLIST'),
      );
      this.logger.log(
        `[OutboundService] Fase 1 lote=${mode.maxDailyCalls}/día; Fase 3 master ON; allowlist=${allowlistDesc}`,
      );
    }

    if (mode.testFilterActive) {
      this.logger.warn(
        `[Outbound TEST FILTER] activo (${this.configService.get('OUTBOUND_TEST_PHONE_ONLY')}) — no es lote masivo`,
      );
    }

    const nowMs = Date.now();
    if (
      shouldSkipOutboundCycle(
        { running: this.isRunning, runningSince: this.runningSince },
        nowMs,
      )
    ) {
      this.logger.log(
        '[OutboundService] Descartado ciclo: ejecución anterior aún en curso.',
      );
      return;
    }
    if (this.isRunning) {
      this.logger.warn(
        `[OutboundService] El ciclo anterior supera ${Math.round(OUTBOUND_CYCLE_STALE_MS / 1000)}s. Se libera el lock para no parar el lote.`,
      );
    }

    const cycleId = ++this.cycleGeneration;
    this.isRunning = true;
    this.runningSince = nowMs;
    try {
      await this.processPendingCalls(mode.maxDailyCalls);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const code = isProviderTokenFailure(message)
        ? 'outbound_token'
        : 'outbound_cycle';
      await this.recordCycleFailure(code, message);
      if (code === 'outbound_token') {
        try {
          await this.sheetsService.reinitialize();
          this.logger.warn(
            '[OutboundService] Credenciales de Sheets renovadas. El siguiente ciclo reintenta el lote.',
          );
        } catch (refreshErr) {
          const refreshMessage =
            refreshErr instanceof Error ? refreshErr.message : String(refreshErr);
          await this.recordCycleFailure(
            'outbound_token',
            `No se pudieron renovar las credenciales de Sheets: ${refreshMessage}`,
          );
        }
      }
    } finally {
      if (this.cycleGeneration === cycleId) {
        this.isRunning = false;
      }
    }
  }

  /** Deja el fallo en log y en ExecutionErrorLog. Un fallo de base de datos no tumba el cron. */
  private async recordCycleFailure(code: string, message: string): Promise<void> {
    this.logger.error(`[OutboundService] ${code}: ${message}`);
    try {
      await this.prisma.executionErrorLog.create({
        data: {
          code,
          message: message.slice(0, 2000),
          payload: { job: 'outbound_fase1' },
        },
      });
    } catch (err) {
      const dbMessage = err instanceof Error ? err.message : String(err);
      this.logger.warn(
        `[OutboundService] No se pudo guardar ${code} en la base de datos: ${dbMessage}`,
      );
    }
  }

  private areAutomationsPaused(): boolean {
    return (
      OUTBOUND_AUTO_DIAL_PAUSED ||
      isPauseAllAutomations(this.configService.get('PAUSE_ALL_AUTOMATIONS'))
    );
  }

  private pauseAutomationsLog(): string {
    return OUTBOUND_AUTO_DIAL_PAUSED
      ? OUTBOUND_AUTO_DIAL_PAUSED_LOG
      : PAUSE_ALL_AUTOMATIONS_LOG;
  }

  private async processPendingCalls(maxDailyCalls: number): Promise<void> {
    if (this.areAutomationsPaused()) {
      this.logger.warn(this.pauseAutomationsLog());
      return;
    }

    const madridNow = this.getMadridParts(new Date());
    this.logger.log(
      `[OutboundService] Inicio ciclo Fase 1. Hora Madrid: ${madridNow.day}/${madridNow.month}/${madridNow.year} ${String(madridNow.hour).padStart(2, '0')}:${String(madridNow.minute).padStart(2, '0')} (weekday=${madridNow.weekday}) cupo=${maxDailyCalls}`,
    );

    if (!this.isWithinBusinessHours()) {
      this.logger.log(
        `[OutboundService] Descartado ciclo: Fuera de horario laboral (${OUTBOUND_HOURS_DESCRIPTION}). Lunes primera hora = desde 10:00 Madrid.`,
      );
      return;
    }

    this.rotateDailyCountersIfNeeded();

    const testPhoneOnly = resolveOutboundTestPhoneOnly(
      this.configService.get('OUTBOUND_TEST_PHONE_ONLY'),
    );

    if (
      isOutboundSandboxWhitelistEnabled(
        this.configService.get('OUTBOUND_SANDBOX_WHITELIST_ENABLED'),
      )
    ) {
      this.logger.warn(
        `[OutboundService] SANDBOX activo — solo ${OUTBOUND_SANDBOX_WHITELIST_E164}. Desactiva OUTBOUND_SANDBOX_WHITELIST_ENABLED para lote Fase 1.`,
      );
    }

    const { sheet, rows } = await this.readSheetWithRetry();

    if (!sheet) {
      this.logger.error(
        `[OutboundService] Descartado ciclo: no existe la pestaña "${SHEET_NAME}".`,
      );
      return;
    }

    this.hydrateDailyCountFromSheet(rows, maxDailyCalls);

    const headers = sheet.headerValues || [];
    const reviewHeader = findAnuncioRevisadoHeader(headers);
    this.logger.log(
      `[OutboundService] Cabeceras clave → Anuncio Revisado?: ${reviewHeader ? `OK ("${reviewHeader}" idx=${headers.indexOf(reviewHeader)})` : 'FALTA'} | Llamado: ${headers.includes(COL_LLAMADO) ? 'OK' : 'FALTA'} | Telefono1: ${headers.includes(COL_C1_TEL) ? 'OK' : 'FALTA'} | Contacto1 por: ${headers.includes(COL_C1_ROL) ? 'OK' : 'FALTA'} | Call ID: ${headers.includes(COL_CALL_ID) ? 'OK' : 'FALTA'} | Marca temporal: ${headers.includes(COL_MARCA_TEMPORAL) ? 'OK' : 'FALTA'}`,
    );

    this.logger.log(
      `[OutboundService] Filas leídas en "${SHEET_NAME}": ${rows.length} (grid rowCount=${sheet.rowCount})`,
    );

    // Límite diario: SOLO memoria (no bloquear por formatos raros de Fecha actualización)
    const attemptsToday = this.dailyAttemptCount;
    this.logger.log(
      `[OutboundService] Cupo diario (memoria): ${attemptsToday}/${maxDailyCalls}. Set teléfonos hoy: ${this.attemptedPhonesToday.size}`,
    );

    if (attemptsToday >= maxDailyCalls) {
      this.logger.log(
        `[OutboundService] Descartado ciclo: Límite alcanzado (${attemptsToday}/${maxDailyCalls}).`,
      );
      return;
    }

    const now = Date.now();
    if (this.nextAllowedDialAt > now) {
      const waitSec = Math.ceil((this.nextAllowedDialAt - now) / 1000);
      this.logger.log(
        `[OutboundService] Descartado ciclo: ritmo orgánico — próxima llamada en ~${waitSec}s (anti-ráfaga operadoras).`,
      );
      return;
    }

    let remainingToday = maxDailyCalls - attemptsToday;

    // Clasificar filas con motivo explícito de descarte
    type Candidate = {
      row: any;
      rowNumber: number;
      phone: string;
      phoneKey: string;
      contactIndex?: 1 | 2 | 3;
      marcaTs: number;
    };
    const candidates: Candidate[] = [];
    let discardedCount = 0;

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const rowNumber = row.rowNumber; // 1-based real del Sheet (headers = 1)
      const reason = await this.getDiscardReason(row, rowNumber, headers);

      if (reason) {
        discardedCount++;
        this.logger.log(
          `[OutboundService] Fila ${rowNumber} descartada: ${reason}`,
        );
        continue;
      }

      const rawPhone = this.getBestPhone(row)!;
      const parsedPhone = formatOutboundE164(rawPhone);
      if (!parsedPhone.valid) {
        discardedCount++;
        this.logger.warn(
          `[OutboundService] Fila ${rowNumber} descartada: ${parsedPhone.reason}`,
        );
        continue;
      }
      const phone = parsedPhone.e164;

      if (!isAllowedOutboundSandboxPhone(phone)) {
        discardedCount++;
        this.logger.log(
          `[OutboundService] Fila ${rowNumber} ${SKIPPED_SANDBOX_WHITELIST} (${phone}) — sandbox solo ${OUTBOUND_SANDBOX_WHITELIST_E164}`,
        );
        continue;
      }

      if (
        testPhoneOnly &&
        !matchesOutboundTestPhone(phone, testPhoneOnly)
      ) {
        discardedCount++;
        this.logger.log(
          `[Outbound TEST FILTER] Saltando lead fila ${rowNumber} (${phone}) por no coincidir con ${testPhoneOnly}`,
        );
        continue;
      }

      const phonePick = this.getBestPhoneWithReason(row);
      candidates.push({
        row,
        rowNumber,
        phone,
        phoneKey: this.normalizePhoneKey(phone),
        contactIndex: phonePick.contactIndex,
        marcaTs: this.parseMarcaTemporal(row.get(COL_MARCA_TEMPORAL)?.toString()),
      });
    }

    candidates.sort((a, b) => a.marcaTs - b.marcaTs);

    this.logger.log(
      `[OutboundService] Resumen selección: ${candidates.length} candidatas | ${discardedCount} descartadas | cupo restante ${remainingToday}`,
    );

    if (candidates.length === 0) {
      this.logger.log(
        '[OutboundService] Descartado ciclo: ninguna fila candidata tras filtros (ver logs de descarte por fila).',
      );
      return;
    }

    let callsLaunchedThisRun = 0;

    for (const candidate of candidates) {
      if (remainingToday <= 0) {
        this.logger.log(
          `[OutboundService] Fila ${candidate.rowNumber} descartada: Límite alcanzado (${this.dailyAttemptCount}/${maxDailyCalls}).`,
        );
        break;
      }

      const { row, rowNumber, phone, phoneKey, contactIndex } = candidate;

      // Re-check memoria (por si otra fila del mismo lote ya usó el número)
      if (this.attemptedPhonesToday.has(phoneKey)) {
        this.logger.log(
          `[OutboundService] Fila ${rowNumber} descartada: Teléfono repetido hoy (memoria) → ${phone}`,
        );
        continue;
      }

      const lastTs = this.lastAttemptByPhone.get(phoneKey);
      if (lastTs && isWithinCallCooldown(lastTs)) {
        this.logger.log(
          `[OutboundService] Fila ${rowNumber} descartada: Teléfono en cooldown 48h → ${phone}`,
        );
        continue;
      }

      const { variables: baseDynamicVars, missing: missingDynamicVars } =
        buildRetellDynamicVariables(row, { phoneE164: phone, contactIndex });
      const dynamicVars: Record<string, string> = {
        ...baseDynamicVars,
        sheet_row_number: String(rowNumber),
      };
      for (const varName of missingDynamicVars) {
        this.logger.warn(
          `[WARN] Variable Retell "${varName}" vacía o ausente — fila ${rowNumber}, teléfono ${phone}`,
        );
      }
      const nowLabel = this.formatMadridDateTime(new Date());

      try {
        // Ritmo orgánico: como máximo 1 disparo Retell por ciclo de cron.
        // El espaciado 5–10 min se aplica vía nextAllowedDialAt (no ráfaga 90s).
        if (callsLaunchedThisRun > 0) {
          this.logger.log(
            `[OutboundService] Ya se lanzó 1 llamada en este ciclo — resto queda para el siguiente hueco orgánico.`,
          );
          break;
        }

        this.logger.log(
          `[OutboundService] Fila ${rowNumber} ACEPTADA → disparando Retell (${phone}) | municipio="${dynamicVars.municipio || '(vacío)'}"`,
        );

        const guarded = await withTimeout(
          safeCreatePhoneCall(
            this.retell,
            {
              from_number: this.fromNumber,
              to_number: phone,
              override_agent_id: this.agentId,
              retell_llm_dynamic_variables: dynamicVars,
            },
            (msg) => this.logger.warn(msg),
          ),
          30_000,
          'Retell createPhoneCall',
        );

        if (guarded.skipped) {
          this.logger.warn(
            `[OutboundService] Fila ${rowNumber} ${guarded.skipCode} — no se marca Llamado ni se llama a Retell (${phone})`,
          );
          continue;
        }

        const call = guarded.call;
        this.rememberAttempt(phoneKey);
        this.dailyAttemptCount++;
        remainingToday--;
        callsLaunchedThisRun++;
        this.scheduleNextOrganicDialSlot();

        try {
          await withTimeout(
            this.sheetsService.updateTrackingCells(sheet, row.rowNumber, {
              [COL_LLAMADO]: 'SI',
              [COL_FECHA_ACTUALIZACION]: nowLabel,
              [COL_CALL_ID]: call.call_id,
            }, row),
            20_000,
            'Sheet updateTrackingCells',
          );
        } catch (sheetErr) {
          const sheetMessage =
            sheetErr instanceof Error ? sheetErr.message : String(sheetErr);
          this.logger.error(
            `[OutboundService] Fila ${rowNumber} llamada ya lanzada call_id=${call.call_id} pero el Sheet no se actualizó: ${sheetMessage}`,
          );
          if (isProviderTokenFailure(sheetMessage)) throw sheetErr;
        }

        this.logger.log(
          `[OutboundService] createPhoneCall agent=${this.agentId} fila=${rowNumber} tel=${phone} retell_llm_dynamic_variables (${Object.keys(dynamicVars).length}/${RETELL_OUTBOUND_VARIABLE_KEYS.length}): ${JSON.stringify(dynamicVars)}`,
        );
        this.logger.log(
          `[OutboundService] Fila ${rowNumber} OK — call_id=${call.call_id} | intentos hoy=${this.dailyAttemptCount}/${maxDailyCalls}`,
        );
        break;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.logger.error(
          `[OutboundService] Fila ${rowNumber} error Retell: ${message}`,
        );
        if (/not a valid number|invalid.*number|e\.164/i.test(message)) {
          this.rememberAttempt(phoneKey);
          try {
            await this.sheetsService.updateTrackingCells(
              sheet,
              row.rowNumber,
              {
                [COL_LLAMADO]: 'ERROR',
                [COL_FECHA_ACTUALIZACION]: nowLabel,
                'Estado lead': 'Teléfono inválido',
                'Notas de Error': message.slice(0, 200),
              },
              row,
            );
          } catch {
            // best effort
          }
        }
        if (
          isProviderTokenFailure(message) ||
          /superó \d+ ms/.test(message)
        ) {
          throw err;
        }
      }
    }

    this.logger.log(
      `[OutboundService] Ciclo terminado. Intentos en este run: ${callsLaunchedThisRun}. Total día (memoria): ${this.dailyAttemptCount}/${maxDailyCalls}`,
    );
  }

  /**
   * La lectura del Sheet es lo que puede dejar el cron colgado.
   * Si el token caduca, se renueva una vez y se reintenta en el mismo ciclo.
   */
  private async readSheetWithRetry(): Promise<{
    sheet: Awaited<ReturnType<SheetsService['getAllRows']>>['sheet'];
    rows: Awaited<ReturnType<SheetsService['getAllRows']>>['rows'];
  }> {
    try {
      return await withTimeout(
        this.sheetsService.getAllRows(SHEET_NAME),
        45_000,
        'Lectura del Sheet',
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!isProviderTokenFailure(message)) throw err;
      this.logger.warn(
        `[OutboundService] Token de Sheets rechazado (${message}). Renovando credenciales y reintentando la lectura.`,
      );
      await this.sheetsService.reinitialize();
      return withTimeout(
        this.sheetsService.getAllRows(SHEET_NAME),
        45_000,
        'Lectura del Sheet',
      );
    }
  }

  /**
   * Devuelve el motivo de descarte, o null si la fila es candidata.
   * Orden: conversión / disponibilidad / BD → Llamado → Call ID condicional → cooldown → teléfono.
   */
  private async getDiscardReason(
    row: any,
    rowNumber: number,
    headerValues?: string[],
  ): Promise<string | null> {
    if (!isAnuncioRevisadoSi(row, headerValues)) {
      const raw = readAnuncioRevisadoRaw(row, headerValues);
      return `Anuncio Revisado? no es SI ("${String(raw).trim() || 'vacío'}") — no se llama ni se procesa`;
    }

    const sheetHard = fase1SheetHardBlockReason(row, headerValues);
    if (sheetHard) return sheetHard;

    const llamadoRaw = row.get(COL_LLAMADO)?.toString().trim() || '';
    const llamado = llamadoRaw.toUpperCase();
    if (MARKED_STATUSES.has(llamado)) {
      return `Llamado ya marcado ("${llamadoRaw}")`;
    }

    const callId = row.get(COL_CALL_ID)?.toString().trim() || '';
    // Recuperación Toni: Llamado vacío + Call ID antiguo → no bloquear solo por Call ID.
    if (shouldBlockOnExistingCallId({ llamadoRaw, callId })) {
      return `Call ID ya presente ("${callId}")`;
    }

    const attemptTs = this.latestRowAttemptTimestamp(row);
    if (attemptTs !== null && isWithinCallCooldown(attemptTs)) {
      // Recuperación Toni: Llamado vacío + Call ID histórico → no bloquear por fecha Sheet
      // (la conversión / BD ya filtraron éxitos). Cooldown en memoria del día se mantiene.
      const recoveryRetry =
        isLlamadoClearedForRetry(llamadoRaw) && Boolean(callId);
      if (!recoveryRetry) {
        return `Cooldown 48h desde el último intento o llamada (fila ${rowNumber}, ${new Date(attemptTs).toISOString()})`;
      }
      this.logger.log(
        `[OutboundService] Fila ${rowNumber}: Llamado vacío + Call ID histórico — se omite cooldown Sheet (recuperación controlada)`,
      );
    }

    const phoneResult = this.getBestPhoneWithReason(row);
    if (!phoneResult.phone) {
      return phoneResult.reason || 'Sin teléfono válido';
    }

    let phone: string;
    const formatted = formatOutboundE164(phoneResult.phone);
    if (formatted.valid) {
      phone = formatted.e164;
    } else {
      try {
        phone = formatE164Spain(phoneResult.phone);
      } catch {
        phone = this.formatE164Spain(phoneResult.phone);
      }
    }
    const phoneKey = this.normalizePhoneKey(phone);

    const leadBlock = await this.getLeadHardBlockForPhone(phone);
    if (leadBlock) return leadBlock;

    if (this.attemptedPhonesToday.has(phoneKey)) {
      return `Teléfono repetido hoy (memoria) → ${phone}`;
    }

    const lastTs = this.lastAttemptByPhone.get(phoneKey);
    if (lastTs && isWithinCallCooldown(lastTs)) {
      return `Teléfono en cooldown 48h → ${phone}`;
    }

    return null;
  }

  private async getLeadHardBlockForPhone(phone: string): Promise<string | null> {
    const digits = phone.replace(/\D/g, '').slice(-9);
    const lead =
      (await this.prisma.lead.findUnique({ where: { phone } })) ||
      (digits
        ? await this.prisma.lead.findFirst({
            where: { phone: { contains: digits } },
            orderBy: { updatedAt: 'desc' },
          })
        : null);
    if (!lead) return null;

    const enrollment = await this.prisma.sequenceEnrollment.findFirst({
      where: {
        leadId: lead.id,
        status: { in: FASE1_ENROLLMENT_BLOCK_STATUSES },
      },
      select: { id: true, status: true },
    });

    return fase1LeadHardBlockReason({
      status: lead.status,
      metadata: (lead.metadata as Record<string, unknown> | null) || {},
      hasActiveOrCompletedEnrollment: !!enrollment,
    });
  }

  private getBestPhoneWithReason(row: any): {
    phone: string | null;
    contactIndex?: 1 | 2 | 3;
    reason?: string;
  } {
    const contacts: Array<{
      index: 1 | 2 | 3;
      label: string;
      role: string | undefined;
      phone: string | undefined;
    }> = [
      {
        index: 1,
        label: 'Telefono1/Contacto1 por',
        role: row.get(COL_C1_ROL)?.toString().trim(),
        phone: row.get(COL_C1_TEL)?.toString().trim(),
      },
      {
        index: 2,
        label: 'Telefono2/Contacto2 por',
        role: row.get(COL_C2_ROL)?.toString().trim(),
        phone: row.get(COL_C2_TEL)?.toString().trim(),
      },
      {
        index: 3,
        label: 'Telefono3/Contacto3 por',
        role: row.get(COL_C3_ROL)?.toString().trim(),
        phone: row.get(COL_C3_TEL)?.toString().trim(),
      },
    ];

    const validContacts = contacts.filter((c) => c.phone);
    if (validContacts.length === 0) {
      return { phone: null, reason: 'Sin teléfono en Telefono1/Telefono2/Telefono3' };
    }

    // Prioridad: Particular → Indeterminado/vacío → omitir si todos Profesional
    const particular = validContacts.find(
      (c) => (c.role || '').toLowerCase() === 'particular',
    );
    if (particular) {
      return { phone: particular.phone!, contactIndex: particular.index };
    }

    const indeterminado = validContacts.find((c) => {
      const role = (c.role || '').trim().toLowerCase();
      return !role || role === 'indeterminado';
    });
    if (indeterminado) {
      return { phone: indeterminado.phone!, contactIndex: indeterminado.index };
    }

    if (
      validContacts.every(
        (c) => (c.role || '').trim().toLowerCase() === 'profesional',
      )
    ) {
      return {
        phone: null,
        reason: `Solo contactos Profesional (${validContacts
          .map((c) => `${c.label}="${c.role}"`)
          .join(', ')})`,
      };
    }

    return {
      phone: validContacts[0].phone!,
      contactIndex: validContacts[0].index,
    };
  }

  private rememberAttempt(phoneKey: string): void {
    this.rotateDailyCountersIfNeeded();
    this.attemptedPhonesToday.add(phoneKey);
    this.lastAttemptByPhone.set(phoneKey, Date.now());
  }

  private rotateDailyCountersIfNeeded(): void {
    const todayKey = this.getMadridDateKey(new Date());
    if (this.dailyAttemptDateKey !== todayKey) {
      this.logger.log(
        `[OutboundService] Nuevo día Madrid (${todayKey}). Reset contador/Set en memoria.`,
      );
      this.dailyAttemptDateKey = todayKey;
      this.dailyAttemptCount = 0;
      this.attemptedPhonesToday.clear();
    }
  }

  /**
   * Fecha más reciente de intento o llamada completada en la fila.
   * Mira Fecha actualización y Fecha Llamada.
   */
  private latestRowAttemptTimestamp(row: {
    get: (key: string) => unknown;
  }): number | null {
    const raws = [
      row.get(COL_FECHA_ACTUALIZACION),
      row.get('Fecha Llamada'),
      row.get('Fecha llamada'),
    ];
    return latestAttemptTimestamp(
      raws.map((raw) => {
        const text = String(raw ?? '').trim();
        if (!text) return null;
        return this.parseFlexibleDateTime(text);
      }),
    );
  }

  /** Registra todos los teléfonos de la fila dentro del cooldown de 48h. */
  private rememberRowPhones(
    row: { get: (key: string) => unknown },
    ts: number,
  ): void {
    for (const col of [COL_C1_TEL, COL_C2_TEL, COL_C3_TEL]) {
      const raw = String(row.get(col) ?? '').trim();
      if (!raw) continue;
      const phoneKey = this.normalizePhoneKey(this.formatE164Spain(raw));
      if (!phoneKey) continue;
      const prev = this.lastAttemptByPhone.get(phoneKey) || 0;
      if (ts > prev) this.lastAttemptByPhone.set(phoneKey, ts);
    }
  }

  /**
   * Rehidrata el cupo de hoy y el cooldown de 48h desde el Sheet.
   * Tras un restart, un teléfono llamado ayer o anteayer sigue bloqueado.
   */
  private hydrateDailyCountFromSheet(
    rows: Array<{ get: (key: string) => unknown }>,
    maxDailyCalls: number,
  ): void {
    this.rotateDailyCountersIfNeeded();
    const todayKey = this.dailyAttemptDateKey;
    let sheetToday = 0;

    for (const row of rows) {
      const attemptTs = this.latestRowAttemptTimestamp(row);
      if (attemptTs !== null && isWithinCallCooldown(attemptTs)) {
        this.rememberRowPhones(row, attemptTs);
      }

      const llamadoRaw = String(row.get(COL_LLAMADO) ?? '')
        .trim()
        .toUpperCase();
      if (!MARKED_STATUSES.has(llamadoRaw)) continue;

      const fechaRaw =
        String(row.get(COL_FECHA_ACTUALIZACION) ?? '').trim() ||
        String(row.get('Fecha Llamada') ?? '').trim() ||
        String(row.get('Fecha llamada') ?? '').trim();
      if (!fechaRaw) continue;

      const ts = this.parseFlexibleDateTime(fechaRaw);
      if (ts == null) continue;
      if (this.getMadridDateKey(new Date(ts)) !== todayKey) continue;

      sheetToday += 1;
      const phoneRaw = this.getBestPhone(row);
      if (phoneRaw) {
        const phoneKey = this.normalizePhoneKey(this.formatE164Spain(phoneRaw));
        this.attemptedPhonesToday.add(phoneKey);
        const prev = this.lastAttemptByPhone.get(phoneKey) || 0;
        if (ts > prev) this.lastAttemptByPhone.set(phoneKey, ts);
      }
    }

    if (sheetToday > this.dailyAttemptCount) {
      this.logger.log(
        `[OutboundService] Cupo rehidratado desde Sheet: memoria=${this.dailyAttemptCount} → sheetHoy=${sheetToday}/${maxDailyCalls}`,
      );
      this.dailyAttemptCount = sheetToday;
    }
  }

  private getMadridDateKey(date: Date): string {
    const p = this.getMadridParts(date);
    const pad = (n: number) => n.toString().padStart(2, '0');
    return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
  }

  private normalizePhoneKey(phone: string): string {
    return phone.replace(/\D/g, '');
  }

  /**
   * Parsea fechas flexibles: DD/MM/YYYY, YYYY/MM/DD, YYYY-MM-DD, con o sin hora.
   * Devuelve timestamp o null si no se puede interpretar (NO bloquea el ciclo).
   */
  private parseFlexibleDateTime(raw: string): number | null {
    const cleaned = raw.trim().replace(',', ' ').replace(/\s+/g, ' ');

    // YYYY-MM-DD[ HH:mm[:ss]] o YYYY/MM/DD[...]
    let match = cleaned.match(
      /^(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/,
    );
    if (match) {
      const [, y, m, d, hh = '0', mm = '0', ss = '0'] = match;
      return this.toLocalTs(+y, +m, +d, +hh, +mm, +ss);
    }

    // DD/MM/YYYY[ HH:mm[:ss]] o DD-MM-YYYY
    match = cleaned.match(
      /^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/,
    );
    if (match) {
      const [, d, m, y, hh = '0', mm = '0', ss = '0'] = match;
      return this.toLocalTs(+y, +m, +d, +hh, +mm, +ss);
    }

    // Serial Excel / número (días desde 1899-12-30)
    if (/^\d+(\.\d+)?$/.test(cleaned)) {
      const serial = Number(cleaned);
      if (serial > 20000 && serial < 100000) {
        const excelEpoch = Date.UTC(1899, 11, 30);
        return excelEpoch + serial * 86400000;
      }
    }

    const fallback = Date.parse(cleaned);
    return Number.isNaN(fallback) ? null : fallback;
  }

  private toLocalTs(
    y: number,
    m: number,
    d: number,
    hh: number,
    mm: number,
    ss: number,
  ): number | null {
    const ts = new Date(y, m - 1, d, hh, mm, ss).getTime();
    return Number.isNaN(ts) ? null : ts;
  }

  private isWithinBusinessHours(now: Date = new Date()): boolean {
    return isWithinOutboundCallHours(this.getMadridParts(now));
  }

  private getMadridParts(date: Date): {
    weekday: number;
    hour: number;
    minute: number;
    day: number;
    month: number;
    year: number;
  } {
    const formatter = new Intl.DateTimeFormat('en-GB', {
      timeZone: TIMEZONE,
      weekday: 'short',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
    const parts = Object.fromEntries(
      formatter.formatToParts(date).map((p) => [p.type, p.value]),
    );

    const weekdayMap: Record<string, number> = {
      Sun: 0,
      Mon: 1,
      Tue: 2,
      Wed: 3,
      Thu: 4,
      Fri: 5,
      Sat: 6,
    };

    return {
      weekday: weekdayMap[parts.weekday] ?? 0,
      hour: Number(parts.hour),
      minute: Number(parts.minute),
      day: Number(parts.day),
      month: Number(parts.month),
      year: Number(parts.year),
    };
  }

  private parseMarcaTemporal(raw: string | undefined | null): number {
    if (!raw) return Number.POSITIVE_INFINITY;
    const ts = this.parseFlexibleDateTime(raw);
    return ts ?? Number.POSITIVE_INFINITY;
  }

  private formatMadridDateTime(date: Date): string {
    const p = this.getMadridParts(date);
    const pad = (n: number) => n.toString().padStart(2, '0');
    const seconds = Number(
      new Intl.DateTimeFormat('en-GB', {
        timeZone: TIMEZONE,
        second: '2-digit',
        hour12: false,
      }).format(date),
    );
    return `${p.day}/${pad(p.month)}/${p.year} ${pad(p.hour)}:${pad(p.minute)}:${pad(seconds)}`;
  }

  private formatE164Spain(rawPhone: string): string {
    return formatOutboundE164(rawPhone).e164;
  }

  /**
   * Programa el próximo hueco de discado con delay aleatorio 5–10 min
   * (configurable vía OUTBOUND_DELAY_MIN_MS / OUTBOUND_DELAY_MAX_MS).
   */
  private scheduleNextOrganicDialSlot(): void {
    const { minMs, maxMs } = resolveOutboundDelayRangeMs({
      minRaw: this.configService.get('OUTBOUND_DELAY_MIN_MS'),
      maxRaw: this.configService.get('OUTBOUND_DELAY_MAX_MS'),
    });
    const delayMs = pickOutboundInterCallDelayMs(minMs, maxMs);
    this.nextAllowedDialAt = Date.now() + delayMs;
    const mins = (delayMs / 60_000).toFixed(1);
    this.logger.log(
      `[OutboundService] Ritmo orgánico: próxima llamada no antes de ${mins} min (rango ${Math.round(minMs / 60_000)}–${Math.round(maxMs / 60_000)} min).`,
    );
  }

  private getBestPhone(row: any): string | null {
    return this.getBestPhoneWithReason(row).phone;
  }
}
