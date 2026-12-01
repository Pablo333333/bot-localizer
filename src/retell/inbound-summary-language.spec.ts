import { ConfigService } from '@nestjs/config';
import {
  buildInboundSpanishSummaryOverride,
  INBOUND_SPANISH_SUMMARY_PROMPT,
  interpretRetellHttpResponse,
  retellRequest,
} from './inbound-summary-language';
import { InboundSummaryLanguageService } from './inbound-summary-language.service';

describe('inbound summary language', () => {
  it('fuerza el resumen de la llamada inbound en español', () => {
    const body = buildInboundSpanishSummaryOverride();
    const agent = body.call_inbound.agent_override.agent;
    expect(agent.language).toBe('es-ES');
    expect(agent.analysis_summary_prompt).toBe(INBOUND_SPANISH_SUMMARY_PROMPT);
    expect(agent.analysis_summary_prompt.toLowerCase()).toContain('español');
    expect(agent.analysis_summary_prompt.toLowerCase()).toContain('prohibido el inglés');
    expect(agent.post_call_analysis_data[0]).toMatchObject({
      type: 'system-presets',
      name: 'call_summary',
    });
  });

  it('un 200 vacío al actualizar el agente no se parsea como JSON', () => {
    expect(
      interpretRetellHttpResponse({
        status: 200,
        rawBody: '',
        requireJsonBody: false,
      }),
    ).toEqual({ ok: true, body: null });
    expect(
      interpretRetellHttpResponse({
        status: 200,
        rawBody: '   ',
        requireJsonBody: true,
      }),
    ).toMatchObject({ ok: false, retry: true });
  });

  it('reintenta si Retell responde vacío al leer el agente y luego acepta el JSON', async () => {
    const calls: string[] = [];
    const fetchImpl = jest.fn(async (_url: string, init?: RequestInit) => {
      calls.push(String(init?.method));
      if (calls.length === 1) {
        return new Response('', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({ analysis_summary_prompt: 'ok', is_published: true }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const body = await retellRequest({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      apiKey: 'test-key',
      method: 'GET',
      path: '/get-agent/agent_1',
      requireJsonBody: true,
      attempts: 3,
      sleep: async () => undefined,
    });

    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(body).toMatchObject({ is_published: true });
  });

  it('un 200 vacío en publish cuenta como éxito y no reintenta', async () => {
    const fetchImpl = jest.fn(
      async () =>
        new Response('', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );

    const body = await retellRequest({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      apiKey: 'test-key',
      method: 'POST',
      path: '/publish-agent-version/agent_1',
      requireJsonBody: false,
      attempts: 3,
      sleep: async () => undefined,
    });

    expect(body).toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('ensureSpanishSummary crea borrador, actualiza con ?version= y publica sin 422', async () => {
    const requests: Array<{ url: string; method: string; body?: string }> = [];
    const fetchImpl = jest.fn(async (url: string, init?: RequestInit) => {
      requests.push({
        url,
        method: String(init?.method),
        body: init?.body ? String(init.body) : undefined,
      });
      if (url.includes('/get-agent/')) {
        return new Response(
          JSON.stringify({
            agent_id: 'agent_inbound',
            version: 3,
            is_published: true,
            analysis_summary_prompt: null,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/list-agent-versions/')) {
        return new Response(
          JSON.stringify([{ version: 3, is_published: true }]),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/create-agent-version/')) {
        return new Response(
          JSON.stringify({ version: 4, is_published: false }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const service = new InboundSummaryLanguageService({
      get: () => undefined,
    } as unknown as ConfigService);

    await service.ensureSpanishSummary(
      'key_test',
      'agent_inbound',
      fetchImpl as unknown as typeof fetch,
    );

    expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual([
      'GET https://api.retellai.com/get-agent/agent_inbound',
      'GET https://api.retellai.com/list-agent-versions/agent_inbound',
      'POST https://api.retellai.com/create-agent-version/agent_inbound',
      'PATCH https://api.retellai.com/update-agent/agent_inbound?version=4',
      'POST https://api.retellai.com/publish-agent-version/agent_inbound',
    ]);
  });
});
