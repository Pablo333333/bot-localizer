import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  INBOUND_SPANISH_SUMMARY_PROMPT,
  retellRequest,
} from './inbound-summary-language';

/**
 * Deja el agente inbound con el mismo criterio que el outbound:
 * el resumen post-llamada se genera en español.
 * Solo publica si el prompt aún no era el español, para no re-publicar en cada arranque.
 */
@Injectable()
export class InboundSummaryLanguageService implements OnModuleInit {
  private readonly logger = new Logger(InboundSummaryLanguageService.name);

  constructor(private readonly config: ConfigService) {}

  async onModuleInit(): Promise<void> {
    const apiKey = this.config.get<string>('RETELL_API_KEY')?.trim();
    const agentId = this.config.get<string>('RETELL_INBOUND_AGENT_ID')?.trim();
    if (!apiKey || !agentId || /x{4,}/i.test(agentId)) {
      this.logger.warn(
        '[Retell inbound] Sin RETELL_API_KEY o RETELL_INBOUND_AGENT_ID real — el resumen en español queda solo en la respuesta call_inbound.',
      );
      return;
    }

    try {
      await this.ensureSpanishSummary(apiKey, agentId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(
        `[Retell inbound] No se pudo fijar el resumen en español de ${agentId}: ${message}. ` +
          'La respuesta call_inbound sigue enviando el override por llamada.',
      );
    }
  }

  async ensureSpanishSummary(
    apiKey: string,
    agentId: string,
    fetchImpl: typeof fetch = fetch,
  ): Promise<void> {
    const current = await this.readAgent(apiKey, agentId, fetchImpl);
    const prompt = String(current?.analysis_summary_prompt ?? '');
    const existingData = Array.isArray(current?.post_call_analysis_data)
      ? (current.post_call_analysis_data as Array<Record<string, unknown>>)
      : [];
    const presetEntry = existingData.find(
      (item) =>
        item &&
        item.type === 'system-presets' &&
        item.name === 'call_summary',
    );
    const hasSpanishPreset =
      String(presetEntry?.description ?? '') === INBOUND_SPANISH_SUMMARY_PROMPT;
    const published = current?.is_published === true;
    const currentVersion =
      typeof current?.version === 'number' ? current.version : undefined;

    if (
      (hasSpanishPreset || prompt === INBOUND_SPANISH_SUMMARY_PROMPT) &&
      published
    ) {
      this.logger.log(
        `[Retell inbound] agent=${agentId} ya tiene call_summary en español en la versión publicada.`,
      );
      return;
    }

    let draftVersion = currentVersion;
    if (published) {
      const existingDraft = await this.findExistingDraftVersion(
        apiKey,
        agentId,
        fetchImpl,
      );
      if (existingDraft != null) {
        draftVersion = existingDraft;
      } else {
        const created = await retellRequest({
          fetchImpl,
          apiKey,
          method: 'POST',
          path: `/create-agent-version/${encodeURIComponent(agentId)}`,
          jsonBody:
            currentVersion != null ? { base_version: currentVersion } : {},
          requireJsonBody: true,
        });
        if (typeof created?.version === 'number') {
          draftVersion = created.version;
        }
      }
    }

    if (draftVersion == null) {
      throw new Error(
        `No se pudo determinar versión borrador para agent=${agentId}`,
      );
    }

    const nextAnalysisData = [
      ...existingData.filter(
        (item) =>
          !(
            item &&
            item.type === 'system-presets' &&
            item.name === 'call_summary'
          ),
      ),
      {
        type: 'system-presets',
        name: 'call_summary',
        description: INBOUND_SPANISH_SUMMARY_PROMPT,
      },
    ];

    await retellRequest({
      fetchImpl,
      apiKey,
      method: 'PATCH',
      path: `/update-agent/${encodeURIComponent(agentId)}?version=${encodeURIComponent(String(draftVersion))}`,
      jsonBody: {
        language: 'es-ES',
        post_call_analysis_data: nextAnalysisData,
      },
      requireJsonBody: false,
    });

    await retellRequest({
      fetchImpl,
      apiKey,
      method: 'POST',
      path: `/publish-agent-version/${encodeURIComponent(agentId)}`,
      jsonBody: { version: draftVersion },
      requireJsonBody: false,
    });
    this.logger.log(
      `[Retell inbound] agent=${agentId} actualizado y publicado (v${draftVersion}): call_summary siempre en español.`,
    );
  }

  private async findExistingDraftVersion(
    apiKey: string,
    agentId: string,
    fetchImpl: typeof fetch,
  ): Promise<number | null> {
    try {
      const res = await fetchImpl(
        `https://api.retellai.com/list-agent-versions/${encodeURIComponent(agentId)}`,
        {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            Accept: 'application/json',
          },
        },
      );
      if (!res.ok) return null;
      const raw = (await res.json()) as unknown;
      const items = Array.isArray(raw)
        ? raw
        : raw && typeof raw === 'object' && Array.isArray((raw as any).items)
          ? (raw as any).items
          : [];
      const draft = items.find(
        (v: any) => v && v.is_published === false && typeof v.version === 'number',
      );
      return draft ? draft.version : null;
    } catch {
      return null;
    }
  }

  private async readAgent(
    apiKey: string,
    agentId: string,
    fetchImpl: typeof fetch = fetch,
  ): Promise<Record<string, unknown> | null> {
    return retellRequest({
      fetchImpl,
      apiKey,
      method: 'GET',
      path: `/get-agent/${encodeURIComponent(agentId)}`,
      requireJsonBody: true,
    });
  }
}
