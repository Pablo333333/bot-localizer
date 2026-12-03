import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { Channel as PrismaChannel } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { SheetsService } from '../../sheets/sheets.service';
import { SmsChannel } from '../channels/sms.channel';
import { WhatsappChannel } from '../channels/whatsapp.channel';
import { EnrollmentsService } from '../enrollments/enrollments.service';
import { LeadStatus } from '../enums';
import { CallOutcome } from '../enums/lead-status.enum';
import { LeadsService } from '../leads/leads.service';
import {
  TEMPLATE_CALL_FOLLOWUP_D10,
  TEMPLATE_SMS_T0,
  TEMPLATE_SMS_T7,
  TEMPLATE_WA_T0,
  resolveToniBookingLink,
  TWILIO_CONTENT_SID_SEGUIMIENTO_FASE3,
  resolveWhatsappSeguimientoContentSid,
  renderToniNoAnswerFallback,
  resolveCallPhase,
  resolveRetellFollowupAgentId,
  type NurturingCallPhase,
} from '../toni-fase3.constants';
import {
  NURTURING_PHASE3_DISABLED_LOG,
  isNurturingPhase3Enabled,
} from '../phase3-enabled';
import { SMS_AUTOMATION_DISABLED_LOG } from '../sms-automation';
import {
  PAUSE_ALL_AUTOMATIONS_LOG,
  isPauseAllAutomations,
} from '../../outbound/pause-automations';
import { isNurturingFastTest } from '../nurturing-fast-delay';
import {
  PHASE3_LEAD_NOT_ALLOWED_LOG,
  PHASE3_TONI_PHONE_E164,
  isPhase3AllowedPhone,
} from '../phase3-allowlist';
import { normalizePhone, formatE164Spain } from '../utils/phone.util';
import {
  OUTBOUND_SANDBOX_WHITELIST_E164,
  isAllowedOutboundSandboxPhone,
  isOutboundSandboxWhitelistEnabled,
} from '../../outbound/outbound-sandbox-whitelist';
import { CallOutcomeClassifier } from './call-outcome.classifier';
import {
  callSaysPropertyUnavailable,
  shouldSendFase3FollowupMessage,
} from './property-unavailable';
import {
  planToniSequence,
} from './no-answer-followup.policy';
import {
  buildSeguimientoSmsContentVariables,
  resolveLeadContactName,
  resolveLeadPropertyLabel,
} from './lead-sms-content-vars';
import { resolveRetellLeadPhone } from './retell-call-phone';
import { lockPhase3Key } from '../engine/pg-advisory-lock';
import {
  classifyRetellCall,
  extractSheetRowHintFromCall,
} from './call-owner-classification';
import { formatMadridDateTime } from '../nurturing-fast-delay';

/**
 * Retell outbound / follow-up (Fase 3):
 * - Llamada 1, no contesta o cuelga: WhatsApp con enlace (SMS si WA está off) y encola llamada 2.
 * - Llamada 2, no contesta o contesta y cuelga: SMS de respaldo y encola llamada 3.
 * - Llamada 3, no contesta: ILOCALIZABLE y fin de secuencia.
 * - Contesta con éxito o rechazo explícito: se detiene, sin siguiente reintento.
 */
@Injectable()
export class NoAnswerFollowupService {
  private readonly logger = new Logger(NoAnswerFollowupService.name);

  constructor(
    private readonly classifier: CallOutcomeClassifier,
    private readonly whatsapp: WhatsappChannel,
    private readonly sms: SmsChannel,
    private readonly prisma: PrismaService,
    private readonly enrollments: EnrollmentsService,
    private readonly leads: LeadsService,
    private readonly config: ConfigService,
    @Optional() private readonly sheets?: SheetsService,
  ) {}

  async handleOutboundCallAnalyzed(
    callData: Record<string, any>,
    options?: { eventType?: string; isInboundCall?: boolean },
  ): Promise<{
    outcome: CallOutcome;
    phase: NurturingCallPhase;
    whatsappSent: boolean;
    smsSent: boolean;
    enrolled: boolean;
    markedIlocalizable: boolean;
    leadId?: string;
  }> {
    if (
      !isNurturingPhase3Enabled(this.config.get('NURTURING_PHASE3_ENABLED'))
    ) {
      this.logger.log(NURTURING_PHASE3_DISABLED_LOG);
      return {
        outcome: CallOutcome.UNKNOWN,
        phase: 'unknown',
        whatsappSent: false,
        smsSent: false,
        enrolled: false,
        markedIlocalizable: false,
      };
    }

    if (isPauseAllAutomations(this.config.get('PAUSE_ALL_AUTOMATIONS'))) {
      this.logger.warn(
        `${PAUSE_ALL_AUTOMATIONS_LOG} follow-up omitido call=${callData.call_id || '?'}`,
      );
      return {
        outcome: CallOutcome.UNKNOWN,
        phase: 'unknown',
        whatsappSent: false,
        smsSent: false,
        enrolled: false,
        markedIlocalizable: false,
      };
    }

    // call_ended prematuro: nurturing si no-conexión clara O user_hangup
    if (
      options?.eventType === 'call_ended' &&
      !this.classifier.isClearNoContactBeforeAnalysis(callData)
    ) {
      this.logger.log(
        `call_ended sin no-contacto/hangup claro (reason=${callData.disconnection_reason || callData.call_status || '?'}) — se espera call_analyzed`,
      );
      return {
        outcome: CallOutcome.UNKNOWN,
        phase: 'unknown',
        whatsappSent: false,
        smsSent: false,
        enrolled: false,
        markedIlocalizable: false,
      };
    }

    const outcome = this.classifier.classify(callData);
    const enrollRetry = this.classifier.shouldEnrollRetrySequence(outcome);
    const markPendiente = this.classifier.shouldMarkPendiente(outcome);
    this.logger.log(
      `[FASE3][RESULTADO] call=${callData.call_id || '?'} outcome=${outcome} enrollRetry=${enrollRetry} pendiente=${markPendiente} reason=${callData.disconnection_reason || callData.call_status || '?'}`,
    );
    const phoneRaw =
      resolveRetellLeadPhone(callData) || callData.to_number || '';
    if (!phoneRaw) {
      this.logger.warn(
        '[Followup] No teléfono lead (to_number/from_number) — skip follow-up',
      );
      return {
        outcome,
        phase: 'unknown',
        whatsappSent: false,
        smsSent: false,
        enrolled: false,
        markedIlocalizable: false,
      };
    }

    // Fase 3 solo Toni (allowlist). Resto → solo Fase 1, sin SMS/enroll/cola.
    if (
      !isPhase3AllowedPhone(
        phoneRaw,
        this.config.get('NURTURING_PHASE3_PHONE_ALLOWLIST'),
      )
    ) {
      this.logger.log(
        `${PHASE3_LEAD_NOT_ALLOWED_LOG} to=${phoneRaw} call=${callData.call_id} (allow=${PHASE3_TONI_PHONE_E164})`,
      );
      return {
        outcome,
        phase: 'unknown',
        whatsappSent: false,
        smsSent: false,
        enrolled: false,
        markedIlocalizable: false,
      };
    }

    // Sandbox Retell (si activo): refuerzo adicional
    if (
      isOutboundSandboxWhitelistEnabled(
        this.config.get('OUTBOUND_SANDBOX_WHITELIST_ENABLED'),
      ) &&
      !isAllowedOutboundSandboxPhone(phoneRaw)
    ) {
      this.logger.warn(
        `[Followup] SKIP sandbox — to=${phoneRaw} (solo ${OUTBOUND_SANDBOX_WHITELIST_E164}) call=${callData.call_id}`,
      );
      return {
        outcome,
        phase: 'unknown',
        whatsappSent: false,
        smsSent: false,
        enrolled: false,
        markedIlocalizable: false,
      };
    }

    const lead = await this.findOrCreateLeadFromCall(phoneRaw, callData, outcome);
    const extractedRowHint = extractSheetRowHintFromCall(callData);
    const hintRowNumber = extractedRowHint ?? lead.sheetsRowNumber;
    if (
      extractedRowHint != null &&
      lead.sheetsRowNumber !== extractedRowHint
    ) {
      await this.prisma.lead
        .update({
          where: { id: lead.id },
          data: { sheetsRowNumber: extractedRowHint },
        })
        .catch(() => undefined);
    }

    const isAnalyzedEvent = options?.eventType === 'call_analyzed';
    const ownerCallClass = isAnalyzedEvent
      ? classifyRetellCall(callData)
      : null;

    if (
      ownerCallClass?.classification === 'NO_CONTACTAR'
    ) {
      const stopped = await this.enrollments.stopActiveForLead(
        lead.id,
        'call_no_contactar',
      );
      await this.leads.updateStatus(lead.id, {
        status: LeadStatus.CERRADO,
        reason: 'call_no_contactar',
      });
      if (callData.call_id) {
        await this.claimCallHandling(lead.id, String(callData.call_id));
      }
      await this.prisma.lead.update({
        where: { id: lead.id },
        data: {
          metadata: {
            ...((lead.metadata as object) || {}),
            doNotContact: true,
            opt_out_at: new Date().toISOString(),
            owner_classification: 'NO_CONTACTAR',
            owner_classification_motive: ownerCallClass.motive,
            last_call_id: callData.call_id,
            last_outcome: 'no_contactar',
            nurturing_suppressed: 'no_contactar',
            ...(callData.call_id
              ? { nurturing_handled_call_id: String(callData.call_id) }
              : {}),
          },
        },
      });
      this.logger.log(
        `[FASE3][NO CONTACTAR] lead=${lead.id} opt-out en llamada — secuencias paradas=${stopped}. call=${callData.call_id || '?'}`,
      );
      if (this.sheets && lead.phone) {
        try {
          await this.sheets.updateTraceabilityByPhone(
            lead.phone,
            {
              estadoLead: 'No contactar',
              proximoSeguimiento: 'Cancelado (no contactar)',
              motivoDisponibilidad: ownerCallClass.motive,
            },
            hintRowNumber,
          );
        } catch (err) {
          this.logger.warn(
            `[Followup] No se pudo escribir trazabilidad NO_CONTACTAR lead=${lead.id}: ${err instanceof Error ? err.message : err}`,
          );
        }
      }
      return {
        outcome: CallOutcome.EXPLICIT_REJECTION,
        phase: 'unknown',
        whatsappSent: false,
        smsSent: false,
        enrolled: false,
        markedIlocalizable: false,
        leadId: lead.id,
      };
    }

    if (
      ownerCallClass?.classification === 'NO_DISPONIBLE' ||
      callSaysPropertyUnavailable(callData)
    ) {
      const motive =
        ownerCallClass?.motive || 'Confirmado no disponible en llamada';
      const stopped = await this.enrollments.stopActiveForLead(
        lead.id,
        'inmueble_no_disponible',
      );
      await this.leads.updateStatus(lead.id, {
        status: LeadStatus.CERRADO,
        reason: 'inmueble_no_disponible',
      });
      if (callData.call_id) {
        await this.claimCallHandling(lead.id, String(callData.call_id));
      }
      await this.prisma.lead.update({
        where: { id: lead.id },
        data: {
          metadata: {
            ...((lead.metadata as object) || {}),
            disponibilidad: 'NO',
            owner_classification: 'NO_DISPONIBLE',
            owner_classification_motive: motive,
            last_call_id: callData.call_id,
            last_outcome: 'inmueble_no_disponible',
            last_phase: 'unavailable',
            nurturing_suppressed: 'inmueble_no_disponible',
            ...(callData.call_id
              ? { nurturing_handled_call_id: String(callData.call_id) }
              : {}),
          },
        },
      });
      this.logger.log(
        `[FASE3][NO DISPONIBLE] lead=${lead.id} columna H=NO motivo="${motive}" — secuencias paradas=${stopped}. Sin WhatsApp, sin SMS y sin T+7/T+10. call=${callData.call_id || '?'}`,
      );
      if (this.sheets && lead.phone) {
        try {
          await this.sheets.updateTraceabilityByPhone(
            lead.phone,
            {
              estadoLead: 'No disponible',
              proximoSeguimiento: 'Cancelado (no disponible)',
              motivoDisponibilidad: motive,
              disponibilidad: 'NO',
            },
            hintRowNumber,
          );
        } catch (err) {
          this.logger.warn(
            `[Followup] No se pudo escribir trazabilidad NO_DISPONIBLE lead=${lead.id}: ${err instanceof Error ? err.message : err}`,
          );
        }
      }
      return {
        outcome,
        phase: 'unknown',
        whatsappSent: false,
        smsSent: false,
        enrolled: false,
        markedIlocalizable: false,
        leadId: lead.id,
      };
    }

    if (ownerCallClass?.classification === 'NO_INTERESADO') {
      const stopped = await this.enrollments.stopActiveForLead(
        lead.id,
        'call_no_interesado',
      );
      await this.leads.updateStatus(lead.id, {
        status: LeadStatus.CERRADO,
        reason: 'call_no_interesado',
      });
      if (callData.call_id) {
        await this.claimCallHandling(lead.id, String(callData.call_id));
      }
      await this.prisma.lead.update({
        where: { id: lead.id },
        data: {
          metadata: {
            ...((lead.metadata as object) || {}),
            commercial_rejection: true,
            no_interesado: true,
            commercial_rejection_reason: ownerCallClass.motive,
            owner_classification: 'NO_INTERESADO',
            owner_classification_motive: ownerCallClass.motive,
            last_call_id: callData.call_id,
            last_outcome: 'no_interesado',
            nurturing_suppressed: 'no_interesado',
            ...(callData.call_id
              ? { nurturing_handled_call_id: String(callData.call_id) }
              : {}),
          },
        },
      });
      this.logger.log(
        `[FASE3][NO INTERESADO] lead=${lead.id} rechazo comercial sin marcar no disponible — secuencias paradas=${stopped}. call=${callData.call_id || '?'}`,
      );
      if (this.sheets && lead.phone) {
        try {
          await this.sheets.updateTraceabilityByPhone(
            lead.phone,
            {
              estadoLead: 'No interesado',
              proximoSeguimiento: 'Cancelado (no interesado)',
              motivoDisponibilidad: ownerCallClass.motive,
            },
            hintRowNumber,
          );
        } catch (err) {
          this.logger.warn(
            `[Followup] No se pudo escribir trazabilidad NO_INTERESADO lead=${lead.id}: ${err instanceof Error ? err.message : err}`,
          );
        }
      }
      return {
        outcome: CallOutcome.EXPLICIT_REJECTION,
        phase: 'unknown',
        whatsappSent: false,
        smsSent: false,
        enrolled: false,
        markedIlocalizable: false,
        leadId: lead.id,
      };
    }

    if (ownerCallClass?.classification === 'DISPONIBLE') {
      const stopped = await this.enrollments.stopActiveForLead(
        lead.id,
        'call_disponible',
      );
      if (
        lead.status !== LeadStatus.CITA_PROGRAMADA &&
        lead.status !== LeadStatus.CERRADO
      ) {
        await this.leads.updateStatus(lead.id, {
          status: LeadStatus.INTERESADO,
          reason: 'call_disponible',
        });
      }
      if (callData.call_id) {
        await this.claimCallHandling(lead.id, String(callData.call_id));
      }
      await this.prisma.lead.update({
        where: { id: lead.id },
        data: {
          metadata: {
            ...((lead.metadata as object) || {}),
            disponibilidad: 'SI',
            owner_classification: 'DISPONIBLE',
            owner_classification_motive: ownerCallClass.motive,
            last_call_id: callData.call_id,
            last_outcome: 'disponible',
            ...(callData.call_id
              ? { nurturing_handled_call_id: String(callData.call_id) }
              : {}),
          },
        },
      });
      this.logger.log(
        `[FASE3][DISPONIBLE] lead=${lead.id} confirmado disponible — seguimientos de localización detenidos=${stopped}. call=${callData.call_id || '?'}`,
      );
      if (this.sheets && lead.phone) {
        try {
          await this.sheets.updateTraceabilityByPhone(
            lead.phone,
            {
              estadoLead: 'Disponible',
              proximoSeguimiento: 'Cancelado (disponible)',
              motivoDisponibilidad: ownerCallClass.motive,
              disponibilidad: 'SI',
            },
            hintRowNumber,
          );
        } catch (err) {
          this.logger.warn(
            `[Followup] No se pudo escribir trazabilidad DISPONIBLE lead=${lead.id}: ${err instanceof Error ? err.message : err}`,
          );
        }
      }
      return {
        outcome: CallOutcome.ANSWERED_SUCCESS,
        phase: 'unknown',
        whatsappSent: false,
        smsSent: false,
        enrolled: false,
        markedIlocalizable: false,
        leadId: lead.id,
      };
    }

    if (ownerCallClass?.classification === 'AMBIGUO') {
      if (callData.call_id) {
        await this.claimCallHandling(lead.id, String(callData.call_id));
      }
      await this.prisma.lead.update({
        where: { id: lead.id },
        data: {
          metadata: {
            ...((lead.metadata as object) || {}),
            needs_manual_review: true,
            owner_classification: 'AMBIGUO',
            owner_classification_motive: ownerCallClass.motive,
            last_ambiguous_at: new Date().toISOString(),
            last_call_id: callData.call_id,
            last_outcome: 'ambiguo',
            ...(callData.call_id
              ? { nurturing_handled_call_id: String(callData.call_id) }
              : {}),
          },
        },
      });
      this.logger.log(
        `[FASE3][AMBIGUO] lead=${lead.id} respuesta ambigua en llamada — sin cambios críticos, marcado para revisión. call=${callData.call_id || '?'}`,
      );
      if (this.sheets && lead.phone) {
        try {
          await this.sheets.updateTraceabilityByPhone(
            lead.phone,
            {
              estadoLead: 'Pendiente revisión',
              proximoSeguimiento: 'Pendiente revisión manual',
              motivoDisponibilidad: ownerCallClass.motive,
            },
            hintRowNumber,
          );
        } catch (err) {
          this.logger.warn(
            `[Followup] No se pudo escribir trazabilidad AMBIGUO lead=${lead.id}: ${err instanceof Error ? err.message : err}`,
          );
        }
      }
      return {
        outcome,
        phase: 'unknown',
        whatsappSent: false,
        smsSent: false,
        enrolled: false,
        markedIlocalizable: false,
        leadId: lead.id,
      };
    }

    // En llamadas inbound solo aplicamos las 5 clasificaciones de propietario arriba;
    // nunca se enrolla una llamada entrante en reintentos outbound T+7/T+10.
    if (options?.isInboundCall) {
      this.logger.log(
        `[FASE3][INBOUND] lead=${lead.id} sin clasificación explícita (${ownerCallClass?.classification ?? options?.eventType}) — no se enrolla seguimiento outbound.`,
      );
      return {
        outcome,
        phase: 'unknown',
        whatsappSent: false,
        smsSent: false,
        enrolled: false,
        markedIlocalizable: false,
        leadId: lead.id,
      };
    }

    // Idempotencia: call_ended + call_analyzed del mismo call_id no deben
    // reenviar WhatsApp ni re-enrollar. El lock evita que los dos entren a la vez.
    const meta = (lead.metadata as Record<string, unknown>) || {};
    if (callData.call_id) {
      const alreadyHandled = await this.claimCallHandling(
        lead.id,
        String(callData.call_id),
      );
      if (alreadyHandled) {
        this.logger.log(
          `Follow-up ya aplicado para call_id=${callData.call_id} lead=${lead.id} — skip`,
        );
        return {
          outcome,
          phase: resolveCallPhase({
            agentId: callData.agent_id,
            templateKey: await this.resolveTemplateKey(callData),
            nurturingPhase: meta.last_phase ? String(meta.last_phase) : null,
            outboundAgentId: this.config.get<string>('RETELL_OUTBOUND_AGENT_ID'),
            followupAgentId: resolveRetellFollowupAgentId(
              this.config.get<string>('RETELL_AGENT_ID_FOLLOWUP'),
            ),
          }),
          whatsappSent: false,
          smsSent: false,
          enrolled: false,
          markedIlocalizable: false,
          leadId: lead.id,
        };
      }
    }

    const templateKey = await this.resolveTemplateKey(callData);
    const nurturingPhase =
      callData.retell_llm_dynamic_variables?.nurturing_phase ||
      callData.collected_dynamic_variables?.nurturing_phase ||
      callData.call_analysis?.custom_analysis_data?.nurturing_phase;
    const followupAgentId = resolveRetellFollowupAgentId(
      this.config.get<string>('RETELL_AGENT_ID_FOLLOWUP'),
    );
    let phase = resolveCallPhase({
      agentId: callData.agent_id,
      templateKey,
      nurturingPhase: nurturingPhase ? String(nurturingPhase) : null,
      outboundAgentId: this.config.get<string>('RETELL_OUTBOUND_AGENT_ID'),
      followupAgentId,
    });

    // Follow-up agent sin template en webhook: inferir T+7/T+10 desde historial.
    if (phase === 'unknown' && callData.agent_id === followupAgentId) {
      phase = this.inferFollowupPhaseFromLead(meta);
      this.logger.log(
        `[Followup] phase inferida desde lead metadata → ${phase} (followup agent sin template)`,
      );
    }

    /**
     * Enroll T+7/T+10 solo en T+0. Si Retell manda un agent_id que no matchea
     * RETELL_OUTBOUND_AGENT_ID (prueba manual / typo), phase queda `unknown` y
     * antes se perdía el enroll pese a no_answer. Con outcome enrollable y sin
     * template T+7/T+10, tratamos unknown como t0 — NUNCA si ya es follow-up.
     */
    const continuesSequence =
      enrollRetry || outcome === CallOutcome.HANGUP;
    const effectivePhase: NurturingCallPhase =
      phase === 'unknown' &&
      continuesSequence &&
      callData.agent_id !== followupAgentId
        ? 't0'
        : phase;
    if (phase !== effectivePhase) {
      this.logger.warn(
        `[Followup] phase=${phase}→${effectivePhase} (enrollRetry + agent/template no resuelto). ` +
          `agent=${callData.agent_id} outboundEnv=${this.config.get('RETELL_OUTBOUND_AGENT_ID')}`,
      );
    }

    if (this.classifier.shouldMarkClosed(outcome)) {
      await this.leads.updateStatus(lead.id, {
        status: LeadStatus.CERRADO,
        reason: 'explicit_rejection',
      });
      if (callData.call_id) {
        await this.prisma.lead.update({
          where: { id: lead.id },
          data: {
            metadata: {
              ...((lead.metadata as object) || {}),
              last_call_id: callData.call_id,
              last_outcome: outcome,
              last_phase: effectivePhase,
              nurturing_handled_call_id: String(callData.call_id),
            },
          },
        });
      }
      this.logger.log(
        `Lead ${lead.id} cerrado por rechazo explícito (outcome=${outcome} phase=${effectivePhase})`,
      );
      return {
        outcome,
        phase: effectivePhase,
        whatsappSent: false,
        smsSent: false,
        enrolled: false,
        markedIlocalizable: false,
        leadId: lead.id,
      };
    }

    if (outcome === CallOutcome.ANSWERED_SUCCESS) {
      this.logger.log(
        `[FASE3][RESULTADO] call=${callData.call_id || '?'} phase=${effectivePhase} outcome=answered_success — secuencia detenida, sin SMS ni siguiente reintento`,
      );
      await this.enrollments.stopActiveForLead(lead.id, 'answered_success');
      if (this.sheets && lead.phone) {
        try {
          await this.sheets.updateTraceabilityByPhone(
            lead.phone,
            {
              estadoLead: 'Contactado',
              proximoSeguimiento: 'Finalizado (contactado)',
            },
            hintRowNumber,
          );
        } catch (err) {
          this.logger.warn(
            `[Followup] No se pudo escribir trazabilidad ANSWERED_SUCCESS lead=${lead.id}: ${err instanceof Error ? err.message : err}`,
          );
        }
      }
      await this.prisma.lead.update({
        where: { id: lead.id },
        data: {
          metadata: {
            ...((lead.metadata as object) || {}),
            last_call_id: callData.call_id,
            last_outcome: outcome,
            last_phase: effectivePhase,
            ...(callData.call_id
              ? { nurturing_handled_call_id: String(callData.call_id) }
              : {}),
          },
        },
      });
      return {
        outcome,
        phase: effectivePhase,
        whatsappSent: false,
        smsSent: false,
        enrolled: false,
        markedIlocalizable: false,
        leadId: lead.id,
      };
    }

    let whatsappSent = false;
    let smsSent = false;
    let enrolled = false;
    let markedIlocalizable = false;
    const plan = planToniSequence(effectivePhase, outcome);

    this.logger.log(
      `[FASE3][PLAN] phase=${effectivePhase} outcome=${outcome} ` +
        `wa=${plan.sendWhatsApp} sms=${plan.sendSms} enroll=${plan.enroll} ` +
        `scheduleNext=${plan.scheduleNextCall} ilocalizable=${plan.markIlocalizable} ` +
        `endSequence=${plan.endSequence}`,
    );

    if (plan.sendWhatsApp || plan.sendSms) {
      const callVars = {
        ...(callData.retell_llm_dynamic_variables || {}),
        ...(callData.collected_dynamic_variables || {}),
        ...(callData.call_analysis?.custom_analysis_data || {}),
      } as Record<string, unknown>;
      const sent = await this.sendToniBookingMessages(lead, callData.call_id, {
        whatsapp: plan.sendWhatsApp,
        sms: plan.sendSms,
        rejected: this.classifier.shouldMarkClosed(outcome),
        waKey: TEMPLATE_WA_T0,
        smsKey:
          plan.sendSms && effectivePhase === 't0'
            ? TEMPLATE_SMS_T0
            : TEMPLATE_SMS_T7,
        summaryPrefix: `${effectivePhase}_${outcome}`,
        callVars,
      });
      whatsappSent = sent.whatsappSent;
      smsSent = sent.smsSent;
    }

    if (markPendiente && !plan.markIlocalizable) {
      await this.leads.updateStatus(lead.id, {
        status: LeadStatus.PENDIENTE,
        reason: `${outcome}:${effectivePhase}`,
      });
      this.logger.log(
        `[FASE3][ESTADO] lead=${lead.id} → PENDIENTE (outcome=${outcome} phase=${effectivePhase} enroll=${plan.enroll})`,
      );
    }

    if (plan.enroll) {
      try {
        const enrolledResult = await this.enrollments.enrollLead(lead.id, undefined, {
          replaceActive: isNurturingFastTest(this.config.get('NURTURING_FAST_TEST')),
        });
        enrolled = true;
        this.logger.log(
          `[FASE3][BULLMQ] lead=${lead.id} enrollado enrollment=${enrolledResult.enrollmentId} pasos=${enrolledResult.stepsScheduled} outcome=${outcome} phase=${effectivePhase}`,
        );
      } catch (err) {
        this.logger.error(
          `[FASE3][BULLMQ] enroll FALLÓ lead=${lead.id} outcome=${outcome}: ${
            err instanceof Error ? err.message : err
          }`,
        );
        try {
          const recovered = await this.enrollments.enrollLead(lead.id, undefined, {
            replaceActive: isNurturingFastTest(
              this.config.get('NURTURING_FAST_TEST'),
            ),
          });
          enrolled = true;
          this.logger.warn(
            `[FASE3][BULLMQ] enroll recuperado lead=${lead.id} enrollment=${recovered.enrollmentId} pasos=${recovered.stepsScheduled}`,
          );
        } catch (retryErr) {
          this.logger.error(
            `[FASE3][BULLMQ] el reintento de enroll también falló lead=${lead.id}: ${
              retryErr instanceof Error ? retryErr.message : retryErr
            }`,
          );
        }
      }
    } else if (effectivePhase === 't0' && markPendiente) {
      this.logger.log(
        `[FASE3][PLAN] lead=${lead.id} sin enroll (outcome=${outcome} — solo PENDIENTE)`,
      );
    }

    if (plan.scheduleNextCall) {
      try {
        const queued = await this.enrollments.scheduleNextFollowup(
          lead.id,
          TEMPLATE_CALL_FOLLOWUP_D10,
        );
        this.logger.log(
          `[FASE3][BULLMQ] llamada 3 tras llamada 2 status=${queued.status} ` +
            `scheduledFor=${queued.scheduledFor ?? 'n/a'} madrid=${queued.scheduledForMadrid ?? 'n/a'} ` +
            `delayMin=${queued.delayMinutes ?? 'n/a'} jobId=${queued.jobId ?? 'n/a'} stepRun=${queued.stepRunId ?? 'n/a'} lead=${lead.id}`,
        );
      } catch (err) {
        this.logger.error(
          `[FASE3][BULLMQ] no se pudo encolar la llamada 3 lead=${lead.id}: ${
            err instanceof Error ? err.message : err
          }`,
        );
      }
    }

    if (plan.markIlocalizable) {
      const attemptDateMadrid = formatMadridDateTime(new Date());
      const stoppedDirect = await this.enrollments.stopActiveForLead(
        lead.id,
        't10_no_contact',
      );
      const statusResult = await this.leads.updateStatus(lead.id, {
        status: LeadStatus.ILOCALIZABLE,
        reason: 't10_no_contact',
      });
      markedIlocalizable = true;
      const totalStopped = stoppedDirect + statusResult.sequencesStopped;
      const lastAttemptNote = `Ilocalizable tras 3 intentos (último: ${outcome} · ${attemptDateMadrid})`;
      await this.prisma.lead.update({
        where: { id: lead.id },
        data: {
          metadata: {
            ...((lead.metadata as object) || {}),
            ilocalizable_at: new Date().toISOString(),
            last_attempt_at: attemptDateMadrid,
            last_attempt_result: outcome,
          },
        },
      });
      if (this.sheets && lead.phone) {
        try {
          await this.sheets.updateTraceabilityByPhone(
            lead.phone,
            {
              estadoLead: 'Ilocalizable',
              proximoSeguimiento: 'Finalizado (ilocalizable)',
              ilocalizable: 'SI',
              motivoDisponibilidad: lastAttemptNote,
            },
            hintRowNumber,
          );
        } catch (err) {
          this.logger.warn(
            `[Followup] No se pudo escribir trazabilidad ILOCALIZABLE lead=${lead.id}: ${err instanceof Error ? err.message : err}`,
          );
        }
      }
      this.logger.log(
        `[FASE3][ESTADO] lead=${lead.id} → ILOCALIZABLE (llamada 3 sin contacto, outcome=${outcome}, fecha=${attemptDateMadrid}). Secuencia terminada, enrollments detenidos=${totalStopped}.`,
      );
    }

    await this.prisma.lead.update({
      where: { id: lead.id },
      data: {
        metadata: {
          ...((lead.metadata as object) || {}),
          last_call_id: callData.call_id,
          last_outcome: outcome,
          last_phase: effectivePhase,
          last_phase_raw: phase,
          last_enroll_attempted: plan.enroll,
          last_enrolled: enrolled,
          last_sms_sent: smsSent,
          ...(callData.call_id
            ? { nurturing_handled_call_id: String(callData.call_id) }
            : {}),
        },
      },
    });

    this.logger.log(
      `[FASE3][HECHO] lead=${lead.id} phase=${effectivePhase} outcome=${outcome} wa=${whatsappSent} sms=${smsSent} enroll=${enrolled} ilocalizable=${markedIlocalizable} call=${callData.call_id || '?'}`,
    );

    return {
      outcome,
      phase: effectivePhase,
      whatsappSent,
      smsSent,
      enrolled,
      markedIlocalizable,
      leadId: lead.id,
    };
  }

  /**
   * Si el número no está en BD al finalizar la llamada, lo crea automáticamente.
   */
  private async findOrCreateLeadFromCall(
    phoneRaw: string,
    callData: Record<string, any>,
    outcome: CallOutcome,
  ) {
    const phone = normalizePhone(phoneRaw);
    const e164 = formatE164Spain(phoneRaw);
    const digits = phone.replace(/\D/g, '').slice(-9);

    let lead =
      (await this.prisma.lead.findUnique({ where: { phone } })) ||
      (phone !== e164
        ? await this.prisma.lead.findUnique({ where: { phone: e164 } })
        : null);

    if (!lead && digits.length >= 9) {
      lead = await this.prisma.lead.findFirst({
        where: { phone: { contains: digits } },
        orderBy: { updatedAt: 'desc' },
      });
    }

    if (!lead) {
      const storedPhone = e164 || phone;
      const callVars = {
        ...(callData.retell_llm_dynamic_variables || {}),
        ...(callData.collected_dynamic_variables || {}),
        ...(callData.call_analysis?.custom_analysis_data || {}),
      } as Record<string, unknown>;
      const nameFromCall =
        callData.call_analysis?.custom_analysis_data?.nombre_contacto ||
        resolveLeadContactName({ name: null, metadata: {} }, callVars) ||
        null;
      const propiedad = resolveLeadPropertyLabel(
        { name: null, metadata: {} },
        callVars,
      );
      lead = await this.prisma.lead.create({
        data: {
          phone: storedPhone,
          name: nameFromCall ? String(nameFromCall) : null,
          source: 'outbound',
          status: LeadStatus.NUEVO as any,
          sheetsRowNumber: extractSheetRowHintFromCall(callData) ?? null,
          externalRef: callData.call_id ? String(callData.call_id) : null,
          metadata: {
            last_call_id: callData.call_id,
            last_outcome: outcome,
            created_from: 'retell_webhook',
            ...(propiedad ? { propiedad } : {}),
            ...(callVars.municipio
              ? { municipio: String(callVars.municipio) }
              : {}),
            ...(callVars.tipo_inmueble
              ? { tipo_inmueble: String(callVars.tipo_inmueble) }
              : {}),
            ...(callVars.nombre_via
              ? { nombre_via: String(callVars.nombre_via) }
              : {}),
            ...(callVars.tipo_via
              ? { tipo_via: String(callVars.tipo_via) }
              : {}),
            ...(callVars['Direccion titulo anuncio']
              ? {
                  direccion_titulo_anuncio: String(
                    callVars['Direccion titulo anuncio'],
                  ),
                }
              : {}),
          },
        },
      });
      this.logger.log(
        `Lead creado automáticamente phone=${storedPhone} id=${lead.id} outcome=${outcome}`,
      );
    }

    return lead;
  }

  /**
   * Reserva el call_id antes de enviar mensajes o encolar. El segundo webhook
   * del mismo id espera el lock y sale sin repetir la llamada 2.
   */
  private async claimCallHandling(
    leadId: string,
    callId: string,
  ): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      await lockPhase3Key(tx, `fase3-call:${callId}`);
      const fresh = await tx.lead.findUnique({ where: { id: leadId } });
      const freshMeta =
        (fresh?.metadata as Record<string, unknown> | null) || {};
      if (freshMeta.nurturing_handled_call_id === callId) return true;
      await tx.lead.update({
        where: { id: leadId },
        data: {
          metadata: {
            ...freshMeta,
            nurturing_handled_call_id: callId,
          } as Prisma.InputJsonValue,
        },
      });
      return false;
    });
  }

  /**
   * Si el agente follow-up no trae template_key, usa la última fase del lead:
   * t0 → esta es T+7; t7 → esta es T+10; t10 → permanece t10.
   */
  private inferFollowupPhaseFromLead(
    meta: Record<string, unknown>,
  ): NurturingCallPhase {
    const last = String(meta.last_phase || '')
      .toLowerCase()
      .trim();
    if (last === 't0' || last === 'unknown' || !last) return 't7';
    if (last === 't7') return 't10';
    if (last === 't10') return 't10';
    return 't7';
  }

  private async resolveTemplateKey(
    callData: Record<string, any>,
  ): Promise<string | null> {
    const fromVars =
      callData.retell_llm_dynamic_variables?.template_key ||
      callData.collected_dynamic_variables?.template_key ||
      callData.call_analysis?.custom_analysis_data?.template_key;
    if (fromVars) return String(fromVars);

    const callId = callData.call_id;
    if (!callId) return null;

    const stepRun = await this.prisma.sequenceStepRun.findFirst({
      where: { providerRef: String(callId) },
      include: { step: true },
    });
    if (stepRun?.step?.templateKey) return stepRun.step.templateKey;

    const log = await this.prisma.communicationLog.findFirst({
      where: { providerRef: String(callId) },
    });
    if (log?.stepRunId) {
      const viaLog = await this.prisma.sequenceStepRun.findUnique({
        where: { id: log.stepRunId },
        include: { step: true },
      });
      if (viaLog?.step?.templateKey) return viaLog.step.templateKey;
    }
    return null;
  }

  private async sendToniBookingMessages(
    lead: { id: string; phone: string; name: string | null; email: string | null; metadata?: unknown },
    callId: string | undefined,
    opts: {
      whatsapp: boolean;
      sms: boolean;
      /** Rechazo explícito: no se llama a Twilio. */
      rejected?: boolean;
      waKey?: string;
      smsKey?: string;
      summaryPrefix: string;
      /** Variables Retell de la llamada (fallback si el lead aún no tiene metadata Sheets). */
      callVars?: Record<string, unknown> | null;
    },
  ): Promise<{ whatsappSent: boolean; smsSent: boolean }> {
    const bookingLink = resolveToniBookingLink(
      this.config.get<string>('BOOKING_LINK_CALL'),
      this.config.get<string>('BOOKING_LINK'),
      this.config.get<string>('CALENDAR_BOOKING_URL'),
    );
    const waContentSid = resolveWhatsappSeguimientoContentSid({
      envSid: this.config.get<string>('TWILIO_WHATSAPP_CONTENT_SID'),
    });
    if (
      !shouldSendFase3FollowupMessage({
        disponibilidad: opts.callVars?.disponibilidad,
        rejected: opts.rejected === true,
      })
    ) {
      this.logger.log(
        `[FASE3][MENSAJE] no se invoca contentSid=${waContentSid || '-'} lead=${lead.id}: inmueble no disponible o seguimiento rechazado`,
      );
      return { whatsappSent: false, smsSent: false };
    }
    // {{1}} = título del inmueble. wa.me/34644408099 va fijo en la plantilla WA.
    const contentVariables = buildSeguimientoSmsContentVariables(
      lead,
      opts.callVars,
    );
    this.logger.log(
      `[Followup] Content vars lead=${lead.id} {{1}} título=${JSON.stringify(contentVariables['1'])} waSid=${waContentSid || '-'}`,
    );
    if (!contentVariables['1']) {
      this.logger.warn(
        `[Followup] Content vars incompletas lead=${lead.id} título vacío — se envía igual con fallback`,
      );
    }

    const sharedPayload: Record<string, unknown> = {
      body: renderToniNoAnswerFallback(contentVariables, lead.name),
      booking_link: bookingLink,
      contentVariables,
      /** La llamada 1 de la secuencia siempre intenta WhatsApp, aunque el flag esté en false. */
      bypassWhatsappGate: true,
    };
    const explicitSmsSid =
      this.config.get<string>('TWILIO_SMS_CONTENT_SID') ??
      this.config.get<string>('TWILIO_CONTENT_SID_SEGUIMIENTO');
    const smsPayload: Record<string, unknown> = { ...sharedPayload };
    if (explicitSmsSid !== undefined && String(explicitSmsSid).trim() !== '') {
      smsPayload.contentSid = String(explicitSmsSid).trim();
    } else if (explicitSmsSid === undefined) {
      smsPayload.contentSid = TWILIO_CONTENT_SID_SEGUIMIENTO_FASE3;
    }
    const waPayload: Record<string, unknown> = {
      ...sharedPayload,
      ...(waContentSid ? { contentSid: waContentSid } : {}),
    };
    const stepRunId = `retell:${callId || 'unknown'}`;
    let whatsappSent = false;
    let smsSent = false;

    if (opts.whatsapp) {
      this.logger.log(
        `[FASE3][MENSAJE] enviando WhatsApp con enlace de cita lead=${lead.id} phone=${lead.phone} call=${callId}`,
      );
      const result = await this.whatsapp.send({
        leadId: lead.id,
        phone: lead.phone,
        name: lead.name,
        email: lead.email,
        templateKey: opts.waKey || TEMPLATE_WA_T0,
        templatePayload: waPayload,
        stepRunId,
      });
      whatsappSent = result.success;
      if (!result.success) {
        this.logger.error(
          `[Followup] WhatsApp FALLÓ lead=${lead.id} phone=${lead.phone}: ${result.error} — se aborta mensajería (sin SMS)`,
        );
        // FAILED_WHATSAPP ya persistido por WhatsappChannel; no SMS ni reintentos.
        return { whatsappSent: false, smsSent: false };
      }
      this.logger.log(
        `[FASE3][MENSAJE] WhatsApp enviado lead=${lead.id} phone=${lead.phone} sid=${result.providerRef || '?'} call=${callId || '?'}`,
      );
      await this.prisma.communicationLog.create({
        data: {
          leadId: lead.id,
          channel: PrismaChannel.whatsapp,
          direction: 'outbound',
          summary: `${opts.summaryPrefix}:whatsapp`,
          providerRef: result.providerRef,
        },
      });
    }

    // Solo SMS planificado (T+7). Nunca como fallback de un WA fallido.
    // SMS_AUTOMATION_ENABLED=false: se omite aquí (sin Twilio, sin CommunicationLog,
    // sin error); la llamada 3 y el resto del plan siguen su curso en el caller.
    if (opts.sms && !this.sms.isEnabled()) {
      this.logger.warn(
        `[FASE3][MENSAJE] ${SMS_AUTOMATION_DISABLED_LOG} SMS omitido lead=${lead.id} template=${opts.smsKey || TEMPLATE_SMS_T0} call=${callId || '?'}`,
      );
    } else if (opts.sms) {
      const result = await this.sms.send({
        leadId: lead.id,
        phone: lead.phone,
        name: lead.name,
        email: lead.email,
        templateKey: opts.smsKey || TEMPLATE_SMS_T0,
        templatePayload: smsPayload,
        stepRunId,
      });
      smsSent = result.success;
      if (!result.success) {
        this.logger.error(
          `[Followup] SMS FALLÓ lead=${lead.id} phone=${lead.phone}: ${result.error}`,
        );
      }
      if (result.success) {
        this.logger.log(
          `[FASE3][MENSAJE] SMS enviado lead=${lead.id} phone=${lead.phone} sid=${result.providerRef || '?'} template=${opts.smsKey || TEMPLATE_SMS_T0} call=${callId || '?'}`,
        );
        await this.prisma.communicationLog.create({
          data: {
            leadId: lead.id,
            channel: PrismaChannel.sms,
            direction: 'outbound',
            summary: `${opts.summaryPrefix}:sms`,
            providerRef: result.providerRef,
          },
        });
      }
    }

    return { whatsappSent, smsSent };
  }
}
