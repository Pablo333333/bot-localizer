import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Retell from 'retell-sdk';
import {
  OUTBOUND_AUTO_DIAL_PAUSED,
  OUTBOUND_AUTO_DIAL_PAUSED_LOG,
} from '../../outbound/outbound-enabled';
import {
  PAUSE_ALL_AUTOMATIONS_LOG,
  isPauseAllAutomations,
} from '../../outbound/pause-automations';
import {
  OUTBOUND_SANDBOX_WHITELIST_E164,
  SKIPPED_SANDBOX_WHITELIST,
  isAllowedOutboundSandboxPhone,
  safeCreatePhoneCall,
} from '../../outbound/outbound-sandbox-whitelist';
import { Channel } from '../enums';
import {
  TEMPLATE_CALL_FOLLOWUP_D10,
  TEMPLATE_CALL_FOLLOWUP_D7,
  isFollowupCallTemplate,
  resolveRetellFollowupAgentId,
  resolveRetellFromNumber,
} from '../toni-fase3.constants';
import {
  buildFollowupOpening,
  buildFollowupSheetVariables,
} from './followup-call-context';
import { SheetsService } from '../../sheets/sheets.service';
import { formatE164Spain } from '../utils/phone.util';
import {
  ChannelSendPayload,
  ChannelSendResult,
  NurturingChannel,
} from './channel.interface';
import { isProviderBalanceError } from '../engine/provider-balance';

/**
 * Re-llamadas T+7 / T+10: RETELL_AGENT_ID_FOLLOWUP + from +34 871 075 112.
 */
@Injectable()
export class CallChannel implements NurturingChannel {
  readonly channel = Channel.LLAMADA;
  private readonly logger = new Logger(CallChannel.name);
  private readonly retell: Retell | null;
  private readonly fromNumber: string;
  private readonly outboundAgentId: string | undefined;
  private readonly followupAgentId: string;

  constructor(
    private readonly config: ConfigService,
    private readonly sheets: SheetsService,
  ) {
    const apiKey = this.config.get<string>('RETELL_API_KEY');
    this.fromNumber = resolveRetellFromNumber(
      this.config.get<string>('RETELL_FROM_NUMBER'),
    );
    this.outboundAgentId =
      this.config.get<string>('RETELL_NURTURING_AGENT_ID') ||
      this.config.get<string>('RETELL_OUTBOUND_AGENT_ID');
    this.followupAgentId = resolveRetellFollowupAgentId(
      this.config.get<string>('RETELL_AGENT_ID_FOLLOWUP') ||
        this.config.get<string>('RETELL_NURTURING_AGENT_ID'),
    );
    this.retell = apiKey ? new Retell({ apiKey }) : null;
  }

  private resolveAgentId(templateKey: string): string | undefined {
    if (isFollowupCallTemplate(templateKey)) {
      return this.followupAgentId;
    }
    return this.outboundAgentId;
  }

  async send(payload: ChannelSendPayload): Promise<ChannelSendResult> {
    let toNumber = '';
    try {
      toNumber = formatE164Spain(payload.phone);
    } catch {
      this.logger.warn(
        `[CallChannel] ${SKIPPED_SANDBOX_WHITELIST} lead=${payload.leadId} phone vacío o inválido`,
      );
      return { success: true, providerRef: SKIPPED_SANDBOX_WHITELIST };
    }

    if (!isAllowedOutboundSandboxPhone(toNumber)) {
      this.logger.warn(
        `[CallChannel] ${SKIPPED_SANDBOX_WHITELIST} lead=${payload.leadId} to=${toNumber} — sandbox solo ${OUTBOUND_SANDBOX_WHITELIST_E164}`,
      );
      return { success: true, providerRef: SKIPPED_SANDBOX_WHITELIST };
    }

    if (
      OUTBOUND_AUTO_DIAL_PAUSED ||
      isPauseAllAutomations(this.config.get('PAUSE_ALL_AUTOMATIONS'))
    ) {
      this.logger.warn(
        `${
          OUTBOUND_AUTO_DIAL_PAUSED
            ? OUTBOUND_AUTO_DIAL_PAUSED_LOG
            : PAUSE_ALL_AUTOMATIONS_LOG
        } lead=${payload.leadId} template=${payload.templateKey}`,
      );
      // No success:true — evita cerrar el stepRun como "sent" sin llamar.
      return { success: false, error: 'paused_no_call' };
    }

    const forceMock =
      this.config.get<string>('NURTURING_MOCK_CHANNELS') === 'true';
    const agentId = this.resolveAgentId(payload.templateKey);

    if (forceMock || !this.retell || !this.fromNumber || !agentId) {
      const mockId = `mock_call_${Date.now()}`;
      this.logger.warn(
        `[MOCK Call/Retell] ${forceMock ? 'NURTURING_MOCK_CHANNELS=true' : 'Retell no configurado'} — simulado OK\n` +
          `  to: ${toNumber}\n` +
          `  agent: ${agentId || 'n/a'}\n` +
          `  from: ${this.fromNumber}\n` +
          `  template: ${payload.templateKey}\n` +
          `  leadId: ${payload.leadId}\n` +
          `  stepRunId: ${payload.stepRunId}\n` +
          `  providerRef: ${mockId}`,
      );
      return { success: true, providerRef: mockId };
    }

    try {
      const nurturingPhase =
        payload.templateKey === TEMPLATE_CALL_FOLLOWUP_D10
          ? 't10'
          : payload.templateKey === TEMPLATE_CALL_FOLLOWUP_D7
            ? 't7'
            : 't0';

      const sheetVars = await this.loadSheetVariables(
        toNumber,
        payload.sheetsRowNumber,
      );
      const dynamicVars: Record<string, string> = {
        ...sheetVars,
        nombre:
          payload.name ||
          sheetVars.nombre_interlocutor ||
          sheetVars.nombre_contacto_1 ||
          '',
        lead_id: payload.leadId,
        step_run_id: payload.stepRunId,
        template_key: payload.templateKey,
        nurturing_phase: nurturingPhase,
        summary:
          (payload.templatePayload?.summary as string | undefined) ||
          'Llamada de seguimiento nurturing',
      };

      const extra = payload.templatePayload?.retellVariables;
      if (extra && typeof extra === 'object') {
        for (const [k, v] of Object.entries(extra as Record<string, unknown>)) {
          if (v == null) continue;
          const text = String(v).trim();
          if (!text) continue;
          dynamicVars[k] = text;
        }
      }
      dynamicVars.template_key = payload.templateKey;
      dynamicVars.nurturing_phase = nurturingPhase;

      const isFollowup = isFollowupCallTemplate(payload.templateKey);
      const beginMessage = isFollowup
        ? buildFollowupOpening(dynamicVars)
        : undefined;
      const filled = ['tipo_inmueble', 'nombre_via', 'municipio', 'superficie_total']
        .filter((key) => dynamicVars[key])
        .join(', ');
      this.logger.log(
        `[FASE3][LLAMADA] contexto Sheet fase=${nurturingPhase} to=${toNumber} campos=${filled || '(sin ficha)'} saludo=${beginMessage || '(prompt)'}`,
      );

      const guarded = await safeCreatePhoneCall(
        this.retell,
        {
          from_number: this.fromNumber,
          to_number: toNumber,
          override_agent_id: agentId,
          retell_llm_dynamic_variables: dynamicVars,
          ...(beginMessage
            ? {
                agent_override: {
                  retell_llm: {
                    begin_message: beginMessage,
                    start_speaker: 'agent' as const,
                  },
                },
              }
            : {}),
        },
        (msg) => this.logger.warn(msg),
      );

      if (guarded.skipped) {
        return { success: true, providerRef: guarded.skipCode };
      }

      this.logger.log(
        `[FASE3][LLAMADA] Retell iniciada fase=${nurturingPhase} lead=${payload.leadId} call_id=${guarded.call.call_id} agent=${agentId} from=${this.fromNumber} to=${toNumber} template=${payload.templateKey}`,
      );
      return { success: true, providerRef: guarded.call.call_id };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const code = (error as { status?: number; code?: number })?.status
        ?? (error as { code?: number })?.code;
      this.logger.error(`Retell call failed lead=${payload.leadId}: ${message}`);
      if (isProviderBalanceError(message, code)) {
        return { success: false, error: message, hold: 'provider_balance' };
      }
      return { success: false, error: message };
    }
  }

  /** Ficha Localizados de este teléfono, con las mismas claves que la primera llamada. */
  private async loadSheetVariables(
    phoneE164: string,
    sheetsRowNumber?: number | null,
  ): Promise<Record<string, string>> {
    try {
      const located = await this.sheets.findLocalizadosRowByPhone(
        phoneE164,
        sheetsRowNumber,
      );
      if (!located) {
        this.logger.warn(
          `[FASE3][LLAMADA] sin fila Localizados para ${phoneE164} — la rellamada sale sin ficha`,
        );
        return {};
      }
      return {
        ...buildFollowupSheetVariables(located.row, { phoneE164 }),
        sheet_row_number: String(located.row.rowNumber),
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn(
        `[FASE3][LLAMADA] error leyendo ficha de ${phoneE164} (no se llama a ciegas, BullMQ reintentará): ${message}`,
      );
      throw err;
    }
  }
}
