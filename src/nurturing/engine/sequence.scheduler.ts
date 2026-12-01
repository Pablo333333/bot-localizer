import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import { EnrollmentStatus, SequenceStep, StepRunStatus } from '@prisma/client';
import { Queue } from 'bullmq';
import { PrismaService } from '../../prisma/prisma.service';
import { SheetsService } from '../../sheets/sheets.service';
import { NURTURING_STEP_JOB, NURTURING_STEPS_QUEUE } from '../../queue/queue.constants';
import {
  NURTURING_PHASE3_DISABLED_LOG,
  isNurturingPhase3Enabled,
} from '../phase3-enabled';
import {
  PHASE3_LEAD_NOT_ALLOWED_LOG,
  PHASE3_TONI_PHONE_E164,
  describePhase3Allowlist,
  isPhase3AllowedPhone,
  isPhase3AllowlistOpen,
  resolvePhase3PhoneAllowlist,
} from '../phase3-allowlist';
import {
  OUTBOUND_SANDBOX_WHITELIST_E164,
  isOutboundSandboxWhitelistEnabled,
} from '../../outbound/outbound-sandbox-whitelist';
import { isPauseAllAutomations } from '../../outbound/pause-automations';
import { lockPhase3Key } from './pg-advisory-lock';
import { NurturingStepJobData, stepRunJobId } from './nurturing-step.job';
import {
  formatMadridDateTime,
  isNurturingFastTest,
  nurturingStepLabel,
  resolveNurturingStepDelayMinutes,
} from '../nurturing-fast-delay';
import {
  TEMPLATE_CALL_FOLLOWUP_D10,
  TEMPLATE_CALL_FOLLOWUP_D7,
} from '../toni-fase3.constants';
import {
  OUTBOUND_HOURS_DESCRIPTION,
  alignToOutboundBusinessHours,
} from '../../outbound/outbound-schedule';
import {
  AWAITING_PROVIDER_BALANCE,
  isAwaitingProviderBalance,
  isProviderBalanceError,
  isProviderBalanceExhausted,
  parseBalanceHoldState,
  shouldExhaustBalanceHold,
  PROVIDER_BALANCE_EXHAUSTED,
  PROVIDER_BALANCE_RETRY_MS,
} from './provider-balance';

const OPEN_STEP_STATUSES: StepRunStatus[] = [
  StepRunStatus.pending,
  StepRunStatus.scheduled,
  StepRunStatus.processing,
  StepRunStatus.sent,
];

export interface ScheduledFollowupResult {
  status:
    | 'scheduled'
    | 'already_scheduled'
    | 'no_enrollment'
    | 'no_step'
    | 'disabled'
    | 'not_allowed';
  scheduledFor?: string;
  scheduledForMadrid?: string;
  delayMinutes?: number;
  jobId?: string | null;
  stepRunId?: string;
}

@Injectable()
export class SequenceScheduler {
  private readonly logger = new Logger(SequenceScheduler.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    @InjectQueue(NURTURING_STEPS_QUEUE) private readonly queue: Queue<NurturingStepJobData>,
    @Optional() private readonly sheets?: SheetsService,
  ) {}

  /**
   * Crea SequenceStepRuns y encola jobs BullMQ con el delay de cada paso.
   */
  async scheduleEnrollmentSteps(
    enrollmentId: string,
    leadId: string,
    steps: SequenceStep[],
    enrolledAt: Date = new Date(),
  ): Promise<number> {
    if (
      !isNurturingPhase3Enabled(this.config.get('NURTURING_PHASE3_ENABLED'))
    ) {
      this.logger.log(NURTURING_PHASE3_DISABLED_LOG);
      return 0;
    }

    const lead = await this.prisma.lead.findUnique({ where: { id: leadId } });
    if (
      !lead ||
      !isPhase3AllowedPhone(
        lead.phone,
        this.config.get('NURTURING_PHASE3_PHONE_ALLOWLIST'),
      )
    ) {
      this.logger.warn(
        `${PHASE3_LEAD_NOT_ALLOWED_LOG} — no se encola BullMQ enrollment=${enrollmentId} lead=${leadId} phone=${lead?.phone ?? '?'}`,
      );
      return 0;
    }

    const fast = isNurturingFastTest(this.config.get('NURTURING_FAST_TEST'));
    const ordered = [...steps].sort((a, b) => a.order - b.order);
    const selected = fast
      ? ordered.filter((step) => step.templateKey === TEMPLATE_CALL_FOLLOWUP_D7)
      : ordered;

    if (fast) {
      const call2Minutes = this.resolveDelayMinutes({
        templateKey: TEMPLATE_CALL_FOLLOWUP_D7,
        delayMinutes: 10_080,
      });
      this.logger.warn(
        `[FASE3][BULLMQ] NURTURING_FAST_TEST activo — llamada 2 en ${call2Minutes} min desde ahora. ` +
          `La llamada 3 no se encola todavía: sale al cerrar la llamada 2.`,
      );
      if (selected.length === 0) {
        this.logger.error(
          `[FASE3][BULLMQ] la secuencia no tiene paso ${TEMPLATE_CALL_FOLLOWUP_D7}; no hay llamada 2 que encolar`,
        );
      }
    }

    let queued = 0;
    for (const step of selected) {
      await this.enqueueStep({
        enrollmentId,
        leadId,
        step,
        baseTime: enrolledAt,
      });
      queued += 1;
    }
    return queued;
  }

  /**
   * Encola la llamada 3 si la llamada 2 ya cerró y ese paso aún no está en cola.
   * En modo rápido el delay cuenta desde ahora (no desde el enroll de la llamada 1).
   */
  async scheduleFollowupStepIfMissing(
    leadId: string,
    templateKey: string,
  ): Promise<ScheduledFollowupResult> {
    if (!isNurturingPhase3Enabled(this.config.get('NURTURING_PHASE3_ENABLED'))) {
      this.logger.log(NURTURING_PHASE3_DISABLED_LOG);
      return { status: 'disabled' };
    }

    const lead = await this.prisma.lead.findUnique({ where: { id: leadId } });
    if (
      !lead ||
      !isPhase3AllowedPhone(
        lead.phone,
        this.config.get('NURTURING_PHASE3_PHONE_ALLOWLIST'),
      )
    ) {
      this.logger.warn(
        `${PHASE3_LEAD_NOT_ALLOWED_LOG} — no se encola ${templateKey} lead=${leadId}`,
      );
      return { status: 'not_allowed' };
    }

    const enrollment = await this.findEnrollmentForFollowup(leadId, templateKey);
    if (!enrollment) {
      this.logger.warn(
        `[FASE3][BULLMQ] no hay enrollment activo para encolar ${templateKey} lead=${leadId}`,
      );
      return { status: 'no_enrollment' };
    }

    const step = enrollment.sequence.steps.find(
      (item) => item.templateKey === templateKey,
    );
    if (!step) {
      this.logger.error(
        `[FASE3][BULLMQ] la secuencia ${enrollment.sequenceId} no tiene template=${templateKey}`,
      );
      return { status: 'no_step' };
    }

    const existing = enrollment.stepRuns.find(
      (run) => run.stepId === step.id && OPEN_STEP_STATUSES.includes(run.status),
    );
    if (existing) {
      this.logger.log(
        `[FASE3][BULLMQ] ${nurturingStepLabel(templateKey)} ya en cola ` +
          `status=${existing.status} scheduledFor=${existing.scheduledFor.toISOString()} ` +
          `madrid=${formatMadridDateTime(existing.scheduledFor)} jobId=${existing.jobId ?? 'n/a'} ` +
          `stepRun=${existing.id} lead=${leadId}`,
      );
      return {
        status: 'already_scheduled',
        scheduledFor: existing.scheduledFor.toISOString(),
        scheduledForMadrid: formatMadridDateTime(existing.scheduledFor),
        jobId: existing.jobId,
        stepRunId: existing.id,
      };
    }

    const queued = await this.enqueueStep({
      enrollmentId: enrollment.id,
      leadId,
      step,
      baseTime: new Date(),
    });
    return {
      status: 'scheduled',
      scheduledFor: queued.scheduledFor.toISOString(),
      scheduledForMadrid: formatMadridDateTime(queued.scheduledFor),
      delayMinutes: queued.delayMinutes,
      jobId: queued.jobId,
      stepRunId: queued.stepRunId,
    };
  }

  /**
   * Enrollment activo, o el último completado si se cerró antes de encolar este paso
   * (la llamada 2 marca `sent` y la 3 todavía no tiene run).
   */
  private async findEnrollmentForFollowup(leadId: string, templateKey: string) {
    const include = {
      sequence: { include: { steps: true } },
      stepRuns: true,
    } as const;

    const active = await this.prisma.sequenceEnrollment.findFirst({
      where: { leadId, status: EnrollmentStatus.active },
      orderBy: { enrolledAt: 'desc' },
      include,
    });
    if (active) return active;

    const latest = await this.prisma.sequenceEnrollment.findFirst({
      where: { leadId, status: EnrollmentStatus.completed },
      orderBy: { enrolledAt: 'desc' },
      include,
    });
    if (!latest) return null;

    const step = latest.sequence.steps.find(
      (item) => item.templateKey === templateKey,
    );
    const alreadyQueued = latest.stepRuns.some(
      (run) =>
        step &&
        run.stepId === step.id &&
        OPEN_STEP_STATUSES.includes(run.status),
    );
    if (!step || alreadyQueued) return null;

    await this.prisma.sequenceEnrollment.update({
      where: { id: latest.id },
      data: { status: EnrollmentStatus.active, completedAt: null },
    });
    this.logger.warn(
      `[FASE3][BULLMQ] enrollment=${latest.id} reactivado para encolar ${nurturingStepLabel(templateKey)} ` +
        `lead=${leadId} (se había cerrado antes de crear ese paso)`,
    );
    return this.prisma.sequenceEnrollment.findFirst({
      where: { id: latest.id },
      include,
    });
  }

  private async syncScheduledStepToSheets(
    leadId: string,
    templateKey: string,
    scheduledFor: Date,
  ): Promise<void> {
    if (!this.sheets) return;
    try {
      const lead = await this.prisma.lead.findUnique({
        where: { id: leadId },
        select: { phone: true, sheetsRowNumber: true },
      });
      if (!lead?.phone) return;
      const tag =
        templateKey === TEMPLATE_CALL_FOLLOWUP_D10
          ? 'T+10'
          : templateKey === TEMPLATE_CALL_FOLLOWUP_D7
            ? 'T+7'
            : templateKey;
      await this.sheets.updateTraceabilityByPhone(
        lead.phone,
        {
          estadoLead: `En seguimiento ${tag}`,
          proximoSeguimiento: `${tag} · ${formatMadridDateTime(scheduledFor)}`,
        },
        lead.sheetsRowNumber,
      );
    } catch (err) {
      this.logger.warn(
        `[FASE3][SHEETS] no se pudo actualizar trazabilidad de paso encolado lead=${leadId}: ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  private computeCallStaggerMinutes(
    leadId: string,
    templateKey: string,
  ): number {
    // No añadir stagger en modo fast-test (minutos)
    const fast = String(this.config.get('NURTURING_FAST_TEST') ?? '').trim().toLowerCase();
    if (fast === '1' || fast === 'true' || fast === 'si' || fast === 'yes') {
      return 0;
    }
    const seed = `${leadId}:${templateKey}`;
    let hash = 0;
    for (let i = 0; i < seed.length; i++) {
      hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
    }
    // 30 franjas de 3 minutos → reparte 30-60 llamadas a lo largo de 90 minutos
    return (hash % 30) * 3;
  }

  private resolveDelayMinutes(step: {
    templateKey: string;
    delayMinutes: number;
  }): number {
    return resolveNurturingStepDelayMinutes({
      templateKey: step.templateKey,
      storedDelayMinutes: step.delayMinutes,
      fastTestRaw: this.config.get('NURTURING_FAST_TEST'),
      fastT7MinutesRaw: this.config.get('NURTURING_FAST_T7_MINUTES'),
      fastT10MinutesRaw: this.config.get('NURTURING_FAST_T10_MINUTES'),
    });
  }

  private async enqueueStep(params: {
    enrollmentId: string;
    leadId: string;
    step: SequenceStep;
    baseTime: Date;
  }): Promise<{
    stepRunId: string;
    jobId: string;
    scheduledFor: Date;
    delayMinutes: number;
  }> {
    const delayMinutes = this.resolveDelayMinutes(params.step);
    const rawScheduledFor = new Date(
      params.baseTime.getTime() + delayMinutes * 60_000,
    );
    // T+7 / T+10 (y cualquier paso) solo caen en L-V 10:00-14:00 / 17:00-20:30 Madrid.
    // Además aplicamos un escalonado determinista por lead (0-90 min en tramos de 3 min)
    // para evitar ráfagas simultáneas a las 10:00 / 10:05 que saturen Sheets (429).
    const alignedBase = alignToOutboundBusinessHours(rawScheduledFor);
    const staggerMinutes =
      params.step.channel === 'llamada'
        ? this.computeCallStaggerMinutes(params.leadId, params.step.templateKey)
        : 0;
    const scheduledFor =
      staggerMinutes > 0
        ? alignToOutboundBusinessHours(
            new Date(alignedBase.getTime() + staggerMinutes * 60_000),
          )
        : alignedBase;
    if (scheduledFor.getTime() !== rawScheduledFor.getTime()) {
      this.logger.log(
        `[FASE3][BULLMQ] horario alineado ${nurturingStepLabel(params.step.templateKey)} ` +
          `raw=${formatMadridDateTime(rawScheduledFor)} → ${formatMadridDateTime(scheduledFor)} ` +
          `(+${staggerMinutes}m stagger, ${OUTBOUND_HOURS_DESCRIPTION}) lead=${params.leadId}`,
      );
    }

    const reserved = await this.prisma.$transaction(async (tx) => {
      await lockPhase3Key(
        tx,
        `fase3-enqueue:${params.leadId}:${params.step.templateKey}`,
      );
      const existing = await tx.sequenceStepRun.findFirst({
        where: {
          enrollmentId: params.enrollmentId,
          stepId: params.step.id,
          status: { in: OPEN_STEP_STATUSES },
        },
        orderBy: { scheduledFor: 'desc' },
      });
      if (existing) return { existing };
      const stepRun = await tx.sequenceStepRun.create({
        data: {
          enrollmentId: params.enrollmentId,
          stepId: params.step.id,
          status: StepRunStatus.scheduled,
          scheduledFor,
          attempts: 0,
        },
      });
      return { stepRun };
    });

    if (reserved.existing) {
      this.logger.warn(
        `[FASE3][BULLMQ] ${nurturingStepLabel(params.step.templateKey)} ya existe ` +
          `status=${reserved.existing.status} stepRun=${reserved.existing.id} jobId=${reserved.existing.jobId ?? 'n/a'} ` +
          `lead=${params.leadId} enrollment=${params.enrollmentId} — no se encola otro job`,
      );
      return {
        stepRunId: reserved.existing.id,
        jobId: reserved.existing.jobId ?? '',
        scheduledFor: reserved.existing.scheduledFor,
        delayMinutes,
      };
    }

    const delayMs = Math.max(0, scheduledFor.getTime() - Date.now());
    const stepRun = reserved.stepRun;

    const jobId = stepRunJobId(stepRun.id);
    const job = await this.queue.add(
      NURTURING_STEP_JOB,
      {
        stepRunId: stepRun.id,
        enrollmentId: params.enrollmentId,
        leadId: params.leadId,
      },
      {
        jobId,
        delay: delayMs,
        attempts: Math.max(1, params.step.maxRetries),
        backoff: { type: 'exponential', delay: 60_000 },
        removeOnComplete: 100,
        removeOnFail: 200,
      },
    );

    await this.prisma.sequenceStepRun.update({
      where: { id: stepRun.id },
      data: { jobId: job.id ?? jobId },
    });

    if (this.sheets && params.step.channel === 'llamada') {
      void this.syncScheduledStepToSheets(
        params.leadId,
        params.step.templateKey,
        scheduledFor,
      );
    }

    this.logger.log(
      `[FASE3][BULLMQ] encolado ${nurturingStepLabel(params.step.templateKey)} ` +
        `template=${params.step.templateKey} channel=${params.step.channel} ` +
        `delay=${delayMinutes} min (${delayMs} ms) ` +
        `scheduledFor=${scheduledFor.toISOString()} madrid=${formatMadridDateTime(scheduledFor)} ` +
        `jobId=${job.id ?? jobId} stepRun=${stepRun.id} lead=${params.leadId} enrollment=${params.enrollmentId}`,
    );

    return {
      stepRunId: stepRun.id,
      jobId: String(job.id ?? jobId),
      scheduledFor,
      delayMinutes,
    };
  }

  async cancelJobs(jobIds: Array<string | null | undefined>): Promise<number> {
    let cancelled = 0;
    for (const jobId of jobIds) {
      if (!jobId) continue;
      try {
        const job = await this.queue.getJob(jobId);
        if (job) {
          await job.remove();
          cancelled += 1;
        }
      } catch (error) {
        this.logger.warn(
          `Could not remove job ${jobId}: ${error instanceof Error ? error.message : error}`,
        );
      }
    }
    return cancelled;
  }

  /**
   * Cuando un envío vuelve a salir, las secuencias que estaban paradas
   * por falta de saldo se promueven y las que se marcaron failed se reabren.
   */
  async reactivateAfterProviderBalance(): Promise<{
    promoted: number;
    requeued: number;
    missing: number;
  }> {
    const promoted = await this.promoteBalanceHolds();
    const requeued = await this.requeueFailedBalanceRuns();
    const missing = await this.enqueueMissingFollowupSteps();
    if (promoted || requeued || missing) {
      this.logger.log(
        `[FASE3][BULLMQ] saldo recuperado — promovidas=${promoted} reencoladas=${requeued} pasosPerdidos=${missing}`,
      );
    }
    return { promoted, requeued, missing };
  }

  /**
   * Cada 10 minutos repone pasos que se perdieron (failed por saldo, o
   * enroll sin job). No adelanta los que ya están aplazados a propósito.
   */
  @Cron(CronExpression.EVERY_10_MINUTES)
  async repairHeldNurturingSequences(): Promise<void> {
    if (
      isPauseAllAutomations(
        this.config.get('PAUSE_ALL_AUTOMATIONS'),
      )
    ) {
      return;
    }
    if (!isNurturingPhase3Enabled(this.config.get('NURTURING_PHASE3_ENABLED'))) {
      return;
    }
    try {
      const requeued = await this.requeueFailedBalanceRuns();
      const orphans = await this.requeueOrphanBalanceHolds();
      const timedOutRecovered = await this.requeueTransientTimeoutRuns();
      const missing = await this.enqueueMissingFollowupSteps();
      if (requeued || orphans || timedOutRecovered || missing) {
        this.logger.log(
          `[FASE3][BULLMQ] reparación de secuencias reencoladas=${requeued} huerfanas=${orphans} timeoutsRecuperados=${timedOutRecovered} pasosPerdidos=${missing}`,
        );
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn(
        `[FASE3][BULLMQ] reparación de secuencias falló: ${message}`,
      );
    }
  }

  async requeueStepRun(
    stepRunId: string,
    delayMs: number,
    lastError: string = AWAITING_PROVIDER_BALANCE,
  ): Promise<void> {
    const run = await this.prisma.sequenceStepRun.findUnique({
      where: { id: stepRunId },
      include: { enrollment: true, step: true },
    });
    if (!run) return;

    if (
      run.enrollment.status === EnrollmentStatus.completed ||
      run.enrollment.status === EnrollmentStatus.paused
    ) {
      await this.prisma.sequenceEnrollment.update({
        where: { id: run.enrollmentId },
        data: {
          status: EnrollmentStatus.active,
          completedAt: null,
        },
      });
    } else if (run.enrollment.status === EnrollmentStatus.cancelled) {
      return;
    }

    const scheduledFor = new Date(Date.now() + Math.max(0, delayMs));
    await this.prisma.sequenceStepRun.update({
      where: { id: stepRunId },
      data: {
        status: StepRunStatus.scheduled,
        finishedAt: null,
        startedAt: null,
        lastError,
        scheduledFor,
      },
    });

    const jobId = stepRunJobId(stepRunId);
    const existing = run.jobId ? await this.queue.getJob(run.jobId) : null;
    if (existing) {
      const state = await existing.getState();
      if (state === 'delayed' && delayMs === 0) {
        await existing.promote();
        return;
      }
      if (state === 'waiting' || state === 'delayed' || state === 'active') {
        return;
      }
      if (state === 'failed' || state === 'completed') {
        await existing.remove();
      }
    }

    const job = await this.queue.add(
      NURTURING_STEP_JOB,
      {
        stepRunId,
        enrollmentId: run.enrollmentId,
        leadId: run.enrollment.leadId,
      },
      {
        jobId,
        delay: Math.max(0, delayMs),
        attempts: Math.max(1, run.step.maxRetries),
        backoff: { type: 'exponential', delay: 60_000 },
        removeOnComplete: 100,
        removeOnFail: 200,
      },
    );
    await this.prisma.sequenceStepRun.update({
      where: { id: stepRunId },
      data: { jobId: job.id ?? jobId },
    });
    this.logger.log(
      `[FASE3][BULLMQ] reencolado ${nurturingStepLabel(run.step.templateKey)} ` +
        `stepRun=${stepRunId} delayMs=${delayMs} lead=${run.enrollment.leadId}`,
    );
  }

  private async promoteBalanceHolds(): Promise<number> {
    const held = await this.prisma.sequenceStepRun.findMany({
      where: {
        status: StepRunStatus.scheduled,
        OR: [
          { lastError: AWAITING_PROVIDER_BALANCE },
          { lastError: { startsWith: `${AWAITING_PROVIDER_BALANCE}|` } },
        ],
      },
      take: 100,
    });
    let promoted = 0;
    for (const run of held) {
      if (await this.exhaustBalanceHoldIfNeeded(run.id, run.lastError)) {
        continue;
      }
      if (!run.jobId) {
        await this.requeueStepRun(run.id, 0);
        promoted += 1;
        continue;
      }
      const job = await this.queue.getJob(run.jobId);
      if (!job) {
        await this.requeueStepRun(run.id, 0);
        promoted += 1;
        continue;
      }
      const state = await job.getState();
      if (state === 'delayed') {
        await job.promote();
        promoted += 1;
      } else if (state === 'completed' || state === 'failed') {
        await this.requeueStepRun(run.id, 0);
        promoted += 1;
      }
    }
    return promoted;
  }

  /** Holds cuyo job de BullMQ ya no está delayed (se perdió al cerrar el worker). */
  private async requeueOrphanBalanceHolds(): Promise<number> {
    const held = await this.prisma.sequenceStepRun.findMany({
      where: {
        status: StepRunStatus.scheduled,
        OR: [
          { lastError: AWAITING_PROVIDER_BALANCE },
          { lastError: { startsWith: `${AWAITING_PROVIDER_BALANCE}|` } },
        ],
      },
      take: 100,
    });
    let requeued = 0;
    for (const run of held) {
      if (await this.exhaustBalanceHoldIfNeeded(run.id, run.lastError)) {
        continue;
      }
      const job = run.jobId ? await this.queue.getJob(run.jobId) : null;
      if (!job) {
        await this.requeueStepRun(run.id, PROVIDER_BALANCE_RETRY_MS);
        requeued += 1;
        continue;
      }
      const state = await job.getState();
      if (state === 'completed' || state === 'failed') {
        await this.requeueStepRun(run.id, PROVIDER_BALANCE_RETRY_MS);
        requeued += 1;
      }
    }
    return requeued;
  }

  private async requeueFailedBalanceRuns(): Promise<number> {
    const failed = await this.prisma.sequenceStepRun.findMany({
      where: { status: StepRunStatus.failed },
      include: { enrollment: true },
      orderBy: { finishedAt: 'desc' },
      take: 100,
    });
    let requeued = 0;
    for (const run of failed) {
      if (isProviderBalanceExhausted(run.lastError)) continue;
      const balance =
        isAwaitingProviderBalance(run.lastError) ||
        isProviderBalanceError(run.lastError);
      if (!balance) continue;
      if (run.enrollment.status === EnrollmentStatus.cancelled) continue;
      if (await this.exhaustBalanceHoldIfNeeded(run.id, run.lastError)) {
        continue;
      }
      await this.requeueStepRun(run.id, 0);
      requeued += 1;
    }
    return requeued;
  }

  /**
   * Recupera SequenceStepRun vencidos/failed por timeout transitorio de Google Sheets
   * cuando el enrollment sigue activo y el lead no es terminal.
   */
  private async requeueTransientTimeoutRuns(): Promise<number> {
    const candidates = await this.prisma.sequenceStepRun.findMany({
      where: {
        OR: [
          {
            status: StepRunStatus.failed,
            lastError: { contains: 'timed out', mode: 'insensitive' },
          },
          {
            status: StepRunStatus.scheduled,
            lastError: { startsWith: 'sheets_check_retry:' },
          },
        ],
      },
      include: {
        enrollment: { include: { lead: true } },
        step: true,
      },
      take: 30,
    });
    let recovered = 0;
    for (const run of candidates) {
      if (run.enrollment.status !== EnrollmentStatus.active) continue;
      const leadStatus = run.enrollment.lead.status;
      if (
        leadStatus === 'cerrado' ||
        leadStatus === 'ilocalizable' ||
        leadStatus === 'cita_programada' ||
        leadStatus === 'interesado'
      ) {
        continue;
      }
      const nextSlot = alignToOutboundBusinessHours(new Date());
      const delayMs =
        Math.max(30_000, nextSlot.getTime() - Date.now()) +
        recovered * 180_000;
      const existing = run.jobId ? await this.queue.getJob(run.jobId) : null;
      if (existing) {
        const state = await existing.getState();
        if (state === 'waiting' || state === 'delayed' || state === 'active') {
          continue;
        }
      }
      await this.requeueStepRun(run.id, delayMs, 'recovered_sheets_timeout');
      recovered += 1;
    }
    return recovered;
  }

  /** Si el hold supera parks/edad → failed definitivo. */
  private async exhaustBalanceHoldIfNeeded(
    stepRunId: string,
    lastError: string | null,
  ): Promise<boolean> {
    const hold = parseBalanceHoldState(lastError);
    if (!hold || !shouldExhaustBalanceHold(hold)) return false;
    await this.prisma.sequenceStepRun.update({
      where: { id: stepRunId },
      data: {
        status: StepRunStatus.failed,
        finishedAt: new Date(),
        lastError: `${PROVIDER_BALANCE_EXHAUSTED}|parks=${hold.parks}|since=${hold.sinceMs}`,
      },
    });
    this.logger.warn(
      `[FASE3][BULLMQ] hold de saldo agotado stepRun=${stepRunId} parks=${hold.parks} — no se reencola`,
    );
    return true;
  }

  /** Pasos de una secuencia activa que nunca llegaron a tener job. */
  private async enqueueMissingFollowupSteps(): Promise<number> {
    const fast = isNurturingFastTest(this.config.get('NURTURING_FAST_TEST'));
    const enrollments = await this.prisma.sequenceEnrollment.findMany({
      where: { status: EnrollmentStatus.active },
      include: {
        sequence: { include: { steps: { orderBy: { order: 'asc' } } } },
        stepRuns: { include: { step: true } },
      },
      take: 100,
    });
    let queued = 0;
    for (const enrollment of enrollments) {
      const t7Sent = enrollment.stepRuns.some(
        (run) =>
          run.step.templateKey === TEMPLATE_CALL_FOLLOWUP_D7 &&
          run.status === StepRunStatus.sent,
      );
      for (const step of enrollment.sequence.steps) {
        const runs = enrollment.stepRuns.filter((run) => run.stepId === step.id);
        if (runs.length > 0) continue;
        if (
          fast &&
          step.templateKey === TEMPLATE_CALL_FOLLOWUP_D10 &&
          !t7Sent
        ) {
          continue;
        }
        await this.enqueueStep({
          enrollmentId: enrollment.id,
          leadId: enrollment.leadId,
          step,
          baseTime: enrollment.enrolledAt,
        });
        queued += 1;
      }
    }
    return queued;
  }

  /**
   * Inspección rápida post-llamada: delayed jobs en BullMQ + stepRuns en Prisma.
   * Opcional: filtrar por teléfono del lead.
   *
   * No depende de NURTURING_PHASE3_ENABLED ni de Google Sheets.
   * Errores de Redis/Prisma se capturan y se devuelven en `errors` (HTTP 200)
   * para no ocultar la causa detrás de un 500 genérico.
   */
  async inspectScheduledJobs(phone?: string): Promise<{
    queue: string;
    phoneFilter: string | null;
    digits: string | null;
    phase3Enabled: boolean;
    runtime?: {
      phase3Enabled: boolean;
      phase3Raw: string | null;
      phase3PhoneAllowlist: string[];
      phase3AllowlistOpen: boolean;
      phase3AllowlistDescription: string;
      phase3ToniOnlyDefault: string;
      sandboxWhitelistEnabled: boolean;
      sandboxWhitelistE164: string;
    };
    /** Conteos BullMQ (waiting = backlog listo al arrancar worker) */
    jobCounts: Record<string, number> | null;
    lead: {
      id: string;
      phone: string;
      status: string;
      metadata: unknown;
    } | null;
    delayedCount: number;
    delayedJobs: Array<{
      jobId: string | undefined;
      name: string | undefined;
      delayMs: number | undefined;
      delayDays: number | null;
      processAt: string | null;
      data: NurturingStepJobData;
      state: string;
    }>;
    /** waiting / active / failed (además de delayed) — útil tras downtime */
    readyOrFailedJobs: Array<{
      jobId: string | undefined;
      state: string;
      data: NurturingStepJobData;
      failedReason?: string;
    }>;
    stepRuns: Array<{
      id: string;
      status: string;
      scheduledFor: Date;
      scheduledForIso: string;
      delayMinutes: number;
      delayDays: number;
      jobId: string | null;
      templateKey: string;
      label: string;
      leadId: string;
      leadPhone: string;
      overdue: boolean;
    }>;
    errors: {
      redis?: string;
      prismaLead?: string;
      prismaStepRuns?: string;
    };
  }> {
    const digits = phone?.replace(/\D/g, '').slice(-9) || null;
    const errors: {
      redis?: string;
      prismaLead?: string;
      prismaStepRuns?: string;
    } = {};
    let jobCounts: Record<string, number> | null = null;
    let delayedJobs: Array<{
      jobId: string | undefined;
      name: string | undefined;
      delayMs: number | undefined;
      delayDays: number | null;
      processAt: string | null;
      data: NurturingStepJobData;
      state: string;
    }> = [];
    let readyOrFailedJobs: Array<{
      jobId: string | undefined;
      state: string;
      data: NurturingStepJobData;
      failedReason?: string;
    }> = [];
    let lead: {
      id: string;
      phone: string;
      status: string;
      metadata: unknown;
    } | null = null;
    let stepRunsMapped: Array<{
      id: string;
      status: string;
      scheduledFor: Date;
      scheduledForIso: string;
      delayMinutes: number;
      delayDays: number;
      jobId: string | null;
      templateKey: string;
      label: string;
      leadId: string;
      leadPhone: string;
      overdue: boolean;
    }> = [];

    // 1) BullMQ / Redis — causa más frecuente de 500 si REDIS_URL falla en runtime
    try {
      jobCounts = await this.queue.getJobCounts(
        'waiting',
        'delayed',
        'active',
        'failed',
        'completed',
        'paused',
        'prioritized',
      );
      const delayed = await this.queue.getJobs(['delayed'], 0, 49);
      delayedJobs = await Promise.all(
        delayed.map(async (job) => {
          const state = await job.getState();
          const delayMs = job.opts.delay;
          const processAt =
            delayMs != null
              ? new Date((job.timestamp || Date.now()) + delayMs).toISOString()
              : null;
          return {
            jobId: job.id,
            name: job.name,
            delayMs,
            delayDays:
              delayMs != null
                ? Math.round(delayMs / (24 * 60 * 60_000) * 10) / 10
                : null,
            processAt,
            data: job.data,
            state,
          };
        }),
      );
      const ready = await this.queue.getJobs(
        ['waiting', 'active', 'failed', 'prioritized'],
        0,
        49,
      );
      readyOrFailedJobs = await Promise.all(
        ready.map(async (job) => {
          const state = await job.getState();
          return {
            jobId: job.id,
            state,
            data: job.data,
            failedReason:
              state === 'failed'
                ? String(job.failedReason || '').slice(0, 200)
                : undefined,
          };
        }),
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errors.redis = msg;
      this.logger.error(
        `inspectScheduledJobs Redis/BullMQ failed: ${msg}`,
        err instanceof Error ? err.stack : undefined,
      );
    }

    // 2) Lead en Postgres (no Sheets)
    if (digits) {
      try {
        const row = await this.prisma.lead.findFirst({
          where: { phone: { contains: digits } },
          orderBy: { updatedAt: 'desc' },
        });
        if (row) {
          lead = {
            id: row.id,
            phone: row.phone,
            status: row.status,
            metadata: row.metadata,
          };
          delayedJobs = delayedJobs.filter((j) => j.data?.leadId === row.id);
          readyOrFailedJobs = readyOrFailedJobs.filter(
            (j) => j.data?.leadId === row.id,
          );
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        errors.prismaLead = msg;
        this.logger.error(
          `inspectScheduledJobs prisma.lead failed: ${msg}`,
          err instanceof Error ? err.stack : undefined,
        );
      }
    }

    // 3) StepRuns programados
    try {
      const stepRuns = await this.prisma.sequenceStepRun.findMany({
        where: {
          status: { in: [StepRunStatus.scheduled, StepRunStatus.pending] },
          ...(digits
            ? {
                enrollment: {
                  lead: { phone: { contains: digits } },
                },
              }
            : {}),
        },
        include: {
          step: true,
          enrollment: { include: { lead: true } },
        },
        orderBy: { scheduledFor: 'asc' },
        take: 50,
      });

      const now = Date.now();
      stepRunsMapped = stepRuns.map((r) => {
        const days = Math.round((r.step.delayMinutes / (24 * 60)) * 10) / 10;
        const label =
          r.step.templateKey.includes('d7') || r.step.delayMinutes === 10_080
            ? 'T+7'
            : r.step.templateKey.includes('d10') ||
                r.step.delayMinutes === 14_400
              ? 'T+10'
              : `T+${days}d`;
        return {
          id: r.id,
          status: r.status,
          scheduledFor: r.scheduledFor,
          scheduledForIso: r.scheduledFor.toISOString(),
          delayMinutes: r.step.delayMinutes,
          delayDays: days,
          jobId: r.jobId,
          templateKey: r.step.templateKey,
          label,
          leadId: r.enrollment.leadId,
          leadPhone: r.enrollment.lead.phone,
          overdue: r.scheduledFor.getTime() <= now,
        };
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errors.prismaStepRuns = msg;
      this.logger.error(
        `inspectScheduledJobs prisma.sequenceStepRun failed: ${msg}`,
        err instanceof Error ? err.stack : undefined,
      );
    }

    return {
      queue: NURTURING_STEPS_QUEUE,
      phoneFilter: phone?.trim() || null,
      digits,
      phase3Enabled: isNurturingPhase3Enabled(
        this.config.get('NURTURING_PHASE3_ENABLED'),
      ),
      jobCounts,
      /** Eco de runtime: confirma si el proceso cargó NURTURING_PHASE3_ENABLED */
      runtime: {
        phase3Enabled: isNurturingPhase3Enabled(
          this.config.get('NURTURING_PHASE3_ENABLED'),
        ),
        phase3Raw:
          this.config.get('NURTURING_PHASE3_ENABLED') == null
            ? null
            : String(this.config.get('NURTURING_PHASE3_ENABLED')),
        phase3PhoneAllowlist: resolvePhase3PhoneAllowlist(
          this.config.get('NURTURING_PHASE3_PHONE_ALLOWLIST'),
        ),
        phase3AllowlistOpen: isPhase3AllowlistOpen(
          this.config.get('NURTURING_PHASE3_PHONE_ALLOWLIST'),
        ),
        phase3AllowlistDescription: describePhase3Allowlist(
          this.config.get('NURTURING_PHASE3_PHONE_ALLOWLIST'),
        ),
        phase3ToniOnlyDefault: PHASE3_TONI_PHONE_E164,
        sandboxWhitelistEnabled: isOutboundSandboxWhitelistEnabled(
          this.config.get('OUTBOUND_SANDBOX_WHITELIST_ENABLED'),
        ),
        sandboxWhitelistE164: OUTBOUND_SANDBOX_WHITELIST_E164,
      },
      lead,
      delayedCount: delayedJobs.length,
      delayedJobs,
      readyOrFailedJobs,
      stepRuns: stepRunsMapped,
      errors,
    };
  }
}
