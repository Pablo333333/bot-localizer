import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  Channel as PrismaChannel,
  EnrollmentStatus,
  LeadStatus,
  Prisma,
  StepRunStatus,
} from '@prisma/client';
import { DelayedError, Job } from 'bullmq';
import { PrismaService } from '../../prisma/prisma.service';
import { SheetsService } from '../../sheets/sheets.service';
import { NURTURING_STEPS_QUEUE } from '../../queue/queue.constants';
import { EnrollmentsService } from '../enrollments/enrollments.service';
import { alreadyHandledAdReason } from './already-handled-ad';
import { sheetRowSaysPropertyUnavailable } from '../followup/property-unavailable';
import { ChannelRegistry } from '../channels/channel.registry';
import type { ChannelSendResult } from '../channels/channel.interface';
import { LeadStatus as AppLeadStatus, TERMINAL_LEAD_STATUSES } from '../enums';
import {
  NURTURING_PHASE3_DISABLED_LOG,
  isNurturingPhase3Enabled,
} from '../phase3-enabled';
import {
  PHASE3_LEAD_NOT_ALLOWED_LOG,
  isPhase3AllowedPhone,
} from '../phase3-allowlist';
import { NurturingStepJobData } from './nurturing-step.job';
import { lockPhase3Key } from './pg-advisory-lock';
import {
  isDuplicateCallStep,
  sequenceHasUnfinishedStep,
} from './sequence-step-guard';
import { SequenceScheduler } from './sequence.scheduler';
import {
  OUTBOUND_HOURS_DESCRIPTION,
  alignToOutboundBusinessHours,
  isWithinOutboundCallHours,
  madridOutboundParts,
} from '../../outbound/outbound-schedule';
import { formatMadridDateTime } from '../nurturing-fast-delay';
import {
  AWAITING_PROVIDER_BALANCE,
  PROVIDER_BALANCE_EXHAUSTED,
  formatBalanceHoldState,
  isProviderBalanceError,
  nextBalanceHoldState,
  shouldExhaustBalanceHold,
  PROVIDER_BALANCE_RETRY_MS,
} from './provider-balance';
import { isPermanentMessagingError } from './permanent-messaging-error';
import {
  PAUSE_ALL_AUTOMATIONS_LOG,
  isPauseAllAutomations,
} from '../../outbound/pause-automations';
import {
  isLeadCommercialRejection,
  isLeadDoNotContact,
} from '../../outbound/outbound-fase1-guard';

@Processor(NURTURING_STEPS_QUEUE, {
  concurrency: 1,
  limiter: { max: 1, duration: 15_000 },
})
export class SequenceProcessor extends WorkerHost {
  private readonly logger = new Logger(SequenceProcessor.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly channels: ChannelRegistry,
    private readonly config: ConfigService,
    private readonly sheets: SheetsService,
    private readonly enrollments: EnrollmentsService,
    private readonly scheduler: SequenceScheduler,
  ) {
    super();
  }

  async process(job: Job<NurturingStepJobData>): Promise<{ status: string }> {
    if (
      !isNurturingPhase3Enabled(this.config.get('NURTURING_PHASE3_ENABLED'))
    ) {
      this.logger.log(NURTURING_PHASE3_DISABLED_LOG);
      return { status: 'disabled' };
    }

    const { stepRunId, enrollmentId, leadId } = job.data;

    if (isPauseAllAutomations(this.config.get('PAUSE_ALL_AUTOMATIONS'))) {
      await this.deferWhileAutomationsPaused(job, stepRunId);
      return { status: 'paused' };
    }
    this.logger.log(
      `[FASE3][COLA] ejecutando job=${job.id} stepRun=${stepRunId} attempt=${job.attemptsMade + 1} lead=${leadId} enrollment=${enrollmentId}`,
    );

    const stepRun = await this.prisma.sequenceStepRun.findUnique({
      where: { id: stepRunId },
      include: {
        step: true,
        enrollment: {
          include: { lead: true },
        },
      },
    });

    if (!stepRun) {
      this.logger.warn(`StepRun ${stepRunId} not found — skipping`);
      return { status: 'missing' };
    }

    if (
      stepRun.status === StepRunStatus.cancelled ||
      stepRun.status === StepRunStatus.sent ||
      stepRun.status === StepRunStatus.skipped ||
      stepRun.status === StepRunStatus.failed
    ) {
      this.logger.log(
        `[FASE3][COLA] stepRun=${stepRunId} ya cerrado status=${stepRun.status} — no se relanza`,
      );
      return { status: stepRun.status };
    }

    // Antes del claim: no quemar intentos si caemos fuera de horario Madrid.
    if (
      this.channelRequiresBusinessHours(stepRun.step.channel) &&
      !isWithinOutboundCallHours(madridOutboundParts(new Date()))
    ) {
      await this.deferOutsideBusinessHours(job, stepRunId);
      return { status: 'deferred_outside_hours' };
    }

    const claim = await this.claimStepRun(stepRun, job.attemptsMade);
    if (claim !== 'claimed') {
      if (claim === 'duplicate' || claim === 'skipped') {
        await this.maybeCompleteEnrollment(enrollmentId);
      }
      return { status: claim };
    }

    const { enrollment } = stepRun;
    const lead = enrollment.lead;

    if (
      !isPhase3AllowedPhone(
        lead.phone,
        this.config.get('NURTURING_PHASE3_PHONE_ALLOWLIST'),
      )
    ) {
      this.logger.warn(
        `${PHASE3_LEAD_NOT_ALLOWED_LOG} — skip stepRun=${stepRunId} phone=${lead.phone}`,
      );
      await this.markSkipped(stepRunId, 'phase3_allowlist');
      await this.maybeCompleteEnrollment(enrollmentId);
      return { status: 'skipped' };
    }

    if (enrollment.status !== EnrollmentStatus.active) {
      await this.markSkipped(stepRunId, `enrollment_${enrollment.status}`);
      return { status: 'skipped' };
    }

    if (this.isTerminal(lead.status)) {
      await this.markSkipped(stepRunId, `lead_status:${lead.status}`);
      return { status: 'skipped' };
    }

    const leadMeta = (lead.metadata as Record<string, unknown> | null) || {};
    if (
      isLeadDoNotContact(leadMeta) ||
      isLeadCommercialRejection({ status: lead.status, metadata: leadMeta }) ||
      String(leadMeta.disponibilidad ?? '').trim().toUpperCase() === 'NO' ||
      String(leadMeta.disponibilidad ?? '').trim().toUpperCase() === 'SI'
    ) {
      const stopReason = isLeadDoNotContact(leadMeta)
        ? 'do_not_contact'
        : isLeadCommercialRejection({ status: lead.status, metadata: leadMeta })
          ? 'commercial_rejection'
          : `disponibilidad_${String(leadMeta.disponibilidad).toUpperCase()}`;
      await this.enrollments.stopActiveForLead(lead.id, stopReason);
      await this.markSkipped(stepRunId, stopReason);
      this.logger.log(
        `[FASE3][COLA] stepRun=${stepRunId} cancelado por estado del lead (${stopReason}) lead=${lead.id}`,
      );
      return { status: 'skipped' };
    }

    let handled: string | null = null;
    try {
      handled = await this.stopIfAdAlreadyHandled(lead);
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      await this.prisma.sequenceStepRun.update({
        where: { id: stepRunId },
        data: {
          status: StepRunStatus.scheduled,
          lastError: `sheets_check_retry:${errorMessage.slice(0, 200)}`,
        },
      });
      throw err;
    }
    if (handled) {
      return { status: 'skipped' };
    }

    if (lead.id !== leadId && leadId) {
      this.logger.warn(
        `Job leadId mismatch (job=${leadId}, db=${lead.id}) — using DB lead`,
      );
    }

    const adapter = this.channels.get(stepRun.step.channel);
    const templatePayload = (stepRun.step.templatePayload ?? {}) as Record<
      string,
      unknown
    >;

    this.logger.log(
      `[FASE3][COLA] disparando channel=${stepRun.step.channel} template=${stepRun.step.templateKey} lead=${lead.id} phone=${lead.phone} stepRun=${stepRunId}`,
    );

    let result: ChannelSendResult;
    try {
      result = await adapter.send({
        leadId: lead.id,
        phone: lead.phone,
        email: lead.email,
        name: lead.name,
        sheetsRowNumber: lead.sheetsRowNumber,
        templateKey: stepRun.step.templateKey,
        templatePayload,
        stepRunId,
      });
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      this.logger.error(
        `[FASE3][COLA] channel.send excepción stepRun=${stepRunId} channel=${stepRun.step.channel} lead=${lead.id}: ${errorMessage}`,
      );
      result = { success: false as const, error: errorMessage };
    }

    if (!result.success && result.skipped) {
      await this.markSkipped(stepRunId, result.skipped);
      await this.maybeCompleteEnrollment(enrollmentId);
      this.logger.log(
        `[FASE3][COLA] stepRun=${stepRunId} channel=${stepRun.step.channel} omitido (${result.skipped}) lead=${lead.id}`,
      );
      return { status: 'skipped' };
    }

    if (!result.success) {
      const errorMessage = result.error || 'Channel send failed';
      if (
        errorMessage.startsWith('paused_') ||
        isPauseAllAutomations(this.config.get('PAUSE_ALL_AUTOMATIONS'))
      ) {
        await this.deferWhileAutomationsPaused(job, stepRunId);
        return { status: 'paused' };
      }
      if (
        result.hold === 'provider_balance' ||
        isProviderBalanceError(errorMessage)
      ) {
        await this.parkUntilProviderBalance(stepRunId, job, errorMessage);
        return { status: 'awaiting_balance' };
      }

      const permanent =
        result.permanent === true ||
        isPermanentMessagingError(errorMessage);

      const errorCode =
        permanent && stepRun.step.channel === PrismaChannel.whatsapp
          ? 'FAILED_WHATSAPP'
          : permanent
            ? 'channel_send_permanent'
            : 'channel_send_failed';

      await this.prisma.executionErrorLog.create({
        data: {
          stepRunId,
          code: errorCode,
          message: errorMessage,
          payload: {
            channel: stepRun.step.channel,
            attempt: job.attemptsMade + 1,
            enrollmentId,
            permanent,
          } as Prisma.InputJsonValue,
        },
      });

      await this.prisma.sequenceStepRun.update({
        where: { id: stepRunId },
        data: { lastError: errorMessage },
      });

      const maxAttempts = job.opts.attempts ?? stepRun.step.maxRetries;
      // Fallos terminales (63007, canal/cuenta inactiva): no reintentar ni duplicar jobs.
      if (permanent || job.attemptsMade + 1 >= maxAttempts) {
        await this.prisma.sequenceStepRun.update({
          where: { id: stepRunId },
          data: {
            status: StepRunStatus.failed,
            finishedAt: new Date(),
          },
        });
        await this.maybeCompleteEnrollment(enrollmentId);
        this.logger.warn(
          `[FASE3][COLA] stepRun=${stepRunId} FAILED` +
            (permanent ? ' (permanente, sin reintento)' : '') +
            `: ${errorMessage}`,
        );
        return { status: 'failed' };
      }

      throw new Error(errorMessage);
    }

    await this.prisma.$transaction([
      this.prisma.sequenceStepRun.update({
        where: { id: stepRunId },
        data: {
          status: StepRunStatus.sent,
          finishedAt: new Date(),
          providerRef: result.providerRef,
          lastError: null,
        },
      }),
      this.prisma.communicationLog.create({
        data: {
          leadId: lead.id,
          channel: stepRun.step.channel,
          direction: 'outbound',
          summary: `${stepRun.step.channel}:${stepRun.step.templateKey}`,
          providerRef: result.providerRef,
          stepRunId,
        },
      }),
      this.prisma.sequenceEnrollment.update({
        where: { id: enrollmentId },
        data: { currentStepOrder: stepRun.step.order },
      }),
    ]);

    await this.maybeCompleteEnrollment(enrollmentId);
    try {
      await this.scheduler.reactivateAfterProviderBalance();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn(
        `[FASE3][COLA] no se pudieron reactivar secuencias en espera de saldo: ${message}`,
      );
    }
    this.logger.log(
      `[FASE3][COLA] paso enviado stepRun=${stepRunId} channel=${stepRun.step.channel} template=${stepRun.step.templateKey} lead=${lead.id} providerRef=${result.providerRef || '?'}`,
    );
    return { status: 'sent' };
  }

  /**
   * Sin saldo: aplaza el paso con tope de parks/edad.
   * Al agotar el tope → failed (sin más requeues ni repair).
   */
  private async parkUntilProviderBalance(
    stepRunId: string,
    job: Job<NurturingStepJobData>,
    errorMessage: string,
  ): Promise<void> {
    const current = await this.prisma.sequenceStepRun.findUnique({
      where: { id: stepRunId },
      select: { lastError: true },
    });
    const next = nextBalanceHoldState(current?.lastError);
    if (shouldExhaustBalanceHold(next)) {
      await this.prisma.sequenceStepRun.update({
        where: { id: stepRunId },
        data: {
          status: StepRunStatus.failed,
          finishedAt: new Date(),
          lastError: `${PROVIDER_BALANCE_EXHAUSTED}|parks=${next.parks}|since=${next.sinceMs}`,
        },
      });
      await this.prisma.executionErrorLog.create({
        data: {
          stepRunId,
          code: 'provider_balance_exhausted',
          message: errorMessage,
          payload: {
            parks: next.parks,
            sinceMs: next.sinceMs,
          } as Prisma.InputJsonValue,
        },
      });
      this.logger.error(
        `[FASE3][COLA] tope de holds de saldo agotado stepRun=${stepRunId} parks=${next.parks} — marcado failed`,
      );
      await this.maybeCompleteEnrollment(job.data.enrollmentId);
      return;
    }

    const holdError = formatBalanceHoldState(next);
    await this.prisma.sequenceStepRun.update({
      where: { id: stepRunId },
      data: {
        status: StepRunStatus.scheduled,
        finishedAt: null,
        lastError: holdError,
      },
    });
    await this.prisma.executionErrorLog.create({
      data: {
        stepRunId,
        code: 'provider_balance',
        message: errorMessage,
        payload: {
          hold: AWAITING_PROVIDER_BALANCE,
          parks: next.parks,
          sinceMs: next.sinceMs,
        } as Prisma.InputJsonValue,
      },
    });
    this.logger.warn(
      `[FASE3][COLA] sin saldo del proveedor stepRun=${stepRunId} park=${next.parks} — ` +
        `aplazado. ${errorMessage}`,
    );

    const token = job.token;
    if (token) {
      try {
        await job.moveToDelayed(Date.now() + PROVIDER_BALANCE_RETRY_MS, token);
        throw new DelayedError(AWAITING_PROVIDER_BALANCE);
      } catch (err) {
        if (err instanceof DelayedError) throw err;
        const message = err instanceof Error ? err.message : String(err);
        this.logger.warn(
          `[FASE3][COLA] moveToDelayed falló stepRun=${stepRunId} (token/lock): ${message}`,
        );
      }
    }
    try {
      await this.scheduler.requeueStepRun(stepRunId, PROVIDER_BALANCE_RETRY_MS);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(
        `[FASE3][COLA] requeue falló stepRun=${stepRunId}: ${message}. El cron de reparación volverá a encolarlo.`,
      );
    }
  }

  /**
   * Un solo worker puede tomar el paso. Si otro job del mismo lead y plantilla
   * ya está llamando o acaba de llamar, este se omite y no cierra el enrollment ganador.
   */
  private async claimStepRun(
    stepRun: {
      id: string;
      status: StepRunStatus;
      enrollmentId: string;
      startedAt: Date | null;
      step: { templateKey: string };
      enrollment: { leadId: string };
    },
    attemptsMade: number,
  ): Promise<'claimed' | 'duplicate' | 'processing' | 'missing' | 'skipped' | StepRunStatus> {
    const leadId = stepRun.enrollment.leadId;
    const templateKey = stepRun.step.templateKey;
    const retry = attemptsMade > 0 && stepRun.status === StepRunStatus.processing;

    return this.prisma.$transaction(async (tx) => {
      await lockPhase3Key(tx, `fase3-dial:${leadId}:${templateKey}`);

      const current = await tx.sequenceStepRun.findUnique({
        where: { id: stepRun.id },
      });
      if (!current) return 'missing';

      if (
        current.status === StepRunStatus.cancelled ||
        current.status === StepRunStatus.sent ||
        current.status === StepRunStatus.skipped ||
        current.status === StepRunStatus.failed
      ) {
        return current.status;
      }

      if (current.status === StepRunStatus.processing && !retry) {
        this.logger.warn(
          `[FASE3][COLA] stepRun=${stepRun.id} ya está processing — no se dispara otra vez`,
        );
        return 'processing';
      }

      const enrollment = await tx.sequenceEnrollment.findUnique({
        where: { id: stepRun.enrollmentId },
      });
      if (!enrollment || enrollment.status !== EnrollmentStatus.active) {
        await tx.sequenceStepRun.update({
          where: { id: stepRun.id },
          data: {
            status: StepRunStatus.skipped,
            finishedAt: new Date(),
            lastError: `enrollment_${enrollment?.status ?? 'missing'}`,
          },
        });
        return 'skipped';
      }

      const siblings = await tx.sequenceStepRun.findMany({
        where: {
          id: { not: stepRun.id },
          step: { templateKey },
          enrollment: { leadId },
          status: { in: [StepRunStatus.processing, StepRunStatus.sent] },
        },
        select: {
          id: true,
          status: true,
          startedAt: true,
          enrollmentId: true,
        },
      });
      const duplicate = siblings.find((other) =>
        isDuplicateCallStep({
          otherStatus: other.status,
          otherStartedAt: other.startedAt,
        }),
      );
      if (duplicate) {
        await tx.sequenceStepRun.update({
          where: { id: stepRun.id },
          data: {
            status: StepRunStatus.skipped,
            finishedAt: new Date(),
            lastError: `duplicate_call_step:${duplicate.id}`,
          },
        });
        if (duplicate.enrollmentId !== stepRun.enrollmentId) {
          await tx.sequenceEnrollment.updateMany({
            where: {
              id: stepRun.enrollmentId,
              status: EnrollmentStatus.active,
            },
            data: {
              status: EnrollmentStatus.cancelled,
              cancelledAt: new Date(),
              cancelReason: 'duplicate_call_step',
            },
          });
        }
        this.logger.warn(
          `[FASE3][COLA] llamada duplicada omitida stepRun=${stepRun.id} ` +
            `template=${templateKey} lead=${leadId} ya cubierto por stepRun=${duplicate.id} ` +
            `status=${duplicate.status}`,
        );
        return 'duplicate';
      }

      await tx.sequenceStepRun.update({
        where: { id: stepRun.id },
        data: {
          status: StepRunStatus.processing,
          startedAt: current.startedAt ?? new Date(),
          attempts: { increment: 1 },
        },
      });
      return 'claimed';
    });
  }

  /**
   * Si Toni ya habló y dejó el anuncio creado (SI o WP Post ID),
   * cancela la secuencia antes de disparar el paso. No sale otra llamada.
   */
  private async stopIfAdAlreadyHandled(lead: {
    id: string;
    phone: string;
    sheetsRowNumber?: number | null;
  }): Promise<string | null> {
    try {
      const located = await this.sheets.findLocalizadosRowByPhone(
        lead.phone,
        lead.sheetsRowNumber,
      );
      if (!located) return null;
      if (lead.sheetsRowNumber == null) {
        await this.prisma.lead
          .update({
            where: { id: lead.id },
            data: { sheetsRowNumber: located.row.rowNumber },
          })
          .catch(() => undefined);
      }
      if (
        sheetRowSaysPropertyUnavailable(
          located.row,
          located.sheet.headerValues,
        )
      ) {
        const stopped = await this.enrollments.stopActiveForLead(
          lead.id,
          'inmueble_no_disponible',
        );
        this.logger.log(
          `[FASE3][COLA] columna H=NO lead=${lead.id} phone=${lead.phone} secuencias_paradas=${stopped} — sin llamada, WhatsApp ni SMS`,
        );
        return 'inmueble_no_disponible';
      }
      const reason = alreadyHandledAdReason(
        located.row,
        located.sheet.headerValues,
      );
      if (!reason) return null;
      const stopped = await this.enrollments.stopActiveForLead(
        lead.id,
        `anuncio_ya_gestionado:${reason}`,
      );
      this.logger.log(
        `[FASE3][COLA] anuncio ya gestionado (${reason}) lead=${lead.id} phone=${lead.phone} secuencias_paradas=${stopped} — no se llama`,
      );
      return reason;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn(
        `[FASE3][COLA] no se pudo comprobar si el anuncio ya está gestionado lead=${lead.id} (se reintenta con backoff): ${message}`,
      );
      throw err;
    }
  }

  private isTerminal(status: LeadStatus): boolean {
    return TERMINAL_LEAD_STATUSES.has(status as AppLeadStatus);
  }

  private channelRequiresBusinessHours(channel: string): boolean {
    return (
      channel === PrismaChannel.llamada ||
      channel === PrismaChannel.whatsapp ||
      channel === 'llamada' ||
      channel === 'whatsapp'
    );
  }

  /**
   * Con PAUSE_ALL_AUTOMATIONS: aplaza el job (no lo completa) para
   * reanudarlo al quitar la flag, sin saturar failed/retries.
   */
  private async deferWhileAutomationsPaused(
    job: Job<NurturingStepJobData>,
    stepRunId: string,
  ): Promise<void> {
    const delayMs = 10 * 60 * 1000;
    await this.prisma.sequenceStepRun.update({
      where: { id: stepRunId },
      data: {
        status: StepRunStatus.scheduled,
        finishedAt: null,
        lastError: 'paused_all_automations',
      },
    });
    this.logger.warn(
      `${PAUSE_ALL_AUTOMATIONS_LOG} job=${job.id} stepRun=${stepRunId} — aplazado ${delayMs / 60_000} min`,
    );

    const token = job.token;
    if (token) {
      try {
        await job.moveToDelayed(Date.now() + delayMs, token);
        throw new DelayedError('paused_all_automations');
      } catch (err) {
        if (err instanceof DelayedError) throw err;
        const message = err instanceof Error ? err.message : String(err);
        this.logger.warn(
          `[FASE3][COLA] moveToDelayed (pause) falló stepRun=${stepRunId}: ${message}`,
        );
      }
    }
    try {
      await this.scheduler.requeueStepRun(stepRunId, delayMs);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(
        `[FASE3][COLA] requeue por pause falló stepRun=${stepRunId}: ${message}`,
      );
    }
  }

  /**
   * Si el job salta fuera de L-V 10–14 / 17–20:30 Madrid, lo aplaza
   * sin fallar el paso (el lote / otras secuencias siguen).
   */
  private async deferOutsideBusinessHours(
    job: Job<NurturingStepJobData>,
    stepRunId: string,
  ): Promise<void> {
    const next = alignToOutboundBusinessHours(new Date());
    const delayMs = Math.max(60_000, next.getTime() - Date.now());
    await this.prisma.sequenceStepRun.update({
      where: { id: stepRunId },
      data: {
        status: StepRunStatus.scheduled,
        finishedAt: null,
        scheduledFor: next,
        lastError: `deferred_outside_hours:${OUTBOUND_HOURS_DESCRIPTION}`,
      },
    });
    this.logger.warn(
      `[FASE3][COLA] fuera de horario stepRun=${stepRunId} — aplazado a ${formatMadridDateTime(next)} (${OUTBOUND_HOURS_DESCRIPTION})`,
    );

    const token = job.token;
    if (token) {
      try {
        await job.moveToDelayed(Date.now() + delayMs, token);
        throw new DelayedError('deferred_outside_hours');
      } catch (err) {
        if (err instanceof DelayedError) throw err;
        const message = err instanceof Error ? err.message : String(err);
        this.logger.warn(
          `[FASE3][COLA] moveToDelayed (horario) falló stepRun=${stepRunId}: ${message}`,
        );
      }
    }
    try {
      await this.scheduler.requeueStepRun(stepRunId, delayMs);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(
        `[FASE3][COLA] requeue por horario falló stepRun=${stepRunId}: ${message}`,
      );
    }
  }

  private async markSkipped(stepRunId: string, reason: string): Promise<void> {
    await this.prisma.sequenceStepRun.update({
      where: { id: stepRunId },
      data: {
        status: StepRunStatus.skipped,
        finishedAt: new Date(),
        lastError: reason,
      },
    });
  }

  private async maybeCompleteEnrollment(enrollmentId: string): Promise<void> {
    const enrollment = await this.prisma.sequenceEnrollment.findUnique({
      where: { id: enrollmentId },
      include: {
        sequence: { include: { steps: true } },
        stepRuns: true,
      },
    });
    if (!enrollment || enrollment.status !== EnrollmentStatus.active) return;

    if (
      sequenceHasUnfinishedStep({
        steps: enrollment.sequence.steps,
        runs: enrollment.stepRuns,
      })
    ) {
      this.logger.log(
        `[FASE3][BULLMQ] enrollment=${enrollmentId} sigue activo: queda un paso sin cerrar (la llamada 3 se encola al terminar la llamada 2)`,
      );
      return;
    }

    await this.prisma.sequenceEnrollment.update({
      where: { id: enrollmentId },
      data: {
        status: EnrollmentStatus.completed,
        completedAt: new Date(),
      },
    });
    this.logger.log(`Enrollment ${enrollmentId} completed`);
  }
}
