/**
 * Actualiza y publica en los 3 agentes Retell:
 * 1. `webhook_url` con `?secret=<RETELL_WEBHOOK_SECRET>` para pasar RetellWebhookGuard
 *    aunque el workspace firme `x-retell-signature` con otra API key.
 * 2. Esquema `post_call_analysis_data` saneado (sin forzar "En tramite" ni alucinar
 *    "publicacion_autorizada?=SI" en inmuebles no disponibles) + `clasificacion_llamada`
 *    y `motivo_clasificacion` en los 3 agentes (incluido Inbound).
 *
 * Uso:
 *   npx ts-node --transpile-only scripts/sync-retell-agents-webhooks-and-analysis.ts --dry-run
 *   npx ts-node --transpile-only scripts/sync-retell-agents-webhooks-and-analysis.ts
 */
import 'dotenv/config';
import Retell from 'retell-sdk';
import {
  INBOUND_SPANISH_SUMMARY_PROMPT,
  retellRequest,
} from '../src/retell/inbound-summary-language';

type AnalysisField = {
  type: 'string' | 'enum' | 'boolean' | 'number' | 'system-presets';
  name: string;
  description?: string;
  choices?: string[];
  examples?: string[];
};

const AGENTS = [
  {
    label: 'OUTBOUND',
    id:
      process.env.RETELL_OUTBOUND_AGENT_ID ||
      'agent_b8abf941c156192b1995f36c5d',
    isInbound: false,
  },
  {
    label: 'FOLLOWUP',
    id:
      process.env.RETELL_AGENT_ID_FOLLOWUP ||
      'agent_25c341a3bcc06e505b5ed2850c',
    isInbound: false,
  },
  {
    label: 'INBOUND',
    id:
      process.env.RETELL_INBOUND_AGENT_ID ||
      'agent_0f4976dcf81fabf8d95fce33e1',
    isInbound: true,
  },
];

const FIELD_PATCHES: Record<string, Partial<AnalysisField>> = {
  disponibilidad: {
    type: 'string',
    description:
      "Determina si el local sigue disponible según lo dicho explícitamente por el interlocutor en la llamada. Responder SOLO 'SI' si confirmó disponibilidad, 'NO' si confirmó que ya está alquilado/vendido/traspasado/no disponible, o dejar vacío '' si no se confirmó o no hubo conversación.",
  },
  'publicacion_autorizada?': {
    type: 'string',
    description:
      "Responder 'SI' SOLO si el inmueble está disponible Y el interlocutor autorizó explícitamente publicar o facilitó datos para su publicación. Responder 'NO' si rechazó dar visibilidad o si el inmueble NO está disponible. Dejar vacío '' si no se habló de ello.",
  },
  certificacion: {
    type: 'string',
    description:
      "Clasificación energética del inmueble SOLO si el interlocutor la menciona explícitamente en la llamada (No consta, Exento, En tramite, A, B, C, D, E, F, G). Si NO se menciona en la llamada, dejar completamente vacío ''.",
  },
  certificado_energetico: {
    type: 'string',
    description:
      "Clasificación energética del inmueble SOLO si el interlocutor la menciona explícitamente en la llamada (No consta, Exento, En tramite, A, B, C, D, E, F, G). Si NO se menciona en la llamada, dejar completamente vacío ''.",
  },
  estado: {
    type: 'string',
    description:
      "Estado físico de conservación del inmueble SOLO si el interlocutor lo confirma (Nuevo, Reformado, Buen estado, Buena conservación, Segunda mano - por Reformar, En construcción). NUNCA responder 'En tramite' ni inventar si no se habló.",
  },
};

const EXTRA_FIELDS: AnalysisField[] = [
  {
    type: 'enum',
    name: 'clasificacion_llamada',
    description:
      'Clasificación final de la llamada con el propietario: NO_DISPONIBLE (alquilado/vendido/traspasado/ya no disponible), DISPONIBLE (confirma que sigue disponible), NO_INTERESADO (rechaza el servicio/publicación sin decir que el local no esté disponible), NO_CONTACTAR (pide no volver a llamar ni escribir / baja), AMBIGUO (conversación sin confirmación clara o requiere revisión humana), SIN_CONTACTO (buzón, no contesta, llamada cortada sin conversación).',
    choices: [
      'NO_DISPONIBLE',
      'DISPONIBLE',
      'NO_INTERESADO',
      'NO_CONTACTAR',
      'AMBIGUO',
      'SIN_CONTACTO',
    ],
  },
  {
    type: 'string',
    name: 'motivo_clasificacion',
    description:
      "Motivo breve dicho por el interlocutor (ej: 'Ya está alquilado', 'Ya vendido', 'No quiere portales', 'Pidió no volver a llamar'). Dejar vacío '' si no aplica.",
  },
];

const INBOUND_BASE_FIELDS: AnalysisField[] = [
  {
    type: 'string',
    name: 'disponibilidad',
    description: FIELD_PATCHES.disponibilidad.description!,
  },
  {
    type: 'string',
    name: 'publicacion_autorizada?',
    description: FIELD_PATCHES['publicacion_autorizada?'].description!,
  },
  ...EXTRA_FIELDS,
];

function buildWebhookUrl(): string {
  const base = (
    process.env.PUBLIC_BASE_URL ||
    'https://bot-localicer-production.up.railway.app'
  ).replace(/\/$/, '');
  const secret = (
    process.env.RETELL_WEBHOOK_SECRET ||
    process.env.RETELL_TOOL_SECRET ||
    ''
  ).trim();
  if (!secret) {
    throw new Error(
      'Falta RETELL_WEBHOOK_SECRET en entorno (debe coincidir con Railway).',
    );
  }
  return `${base}/webhooks/retell?secret=${encodeURIComponent(secret)}`;
}

function mergeAnalysisSchema(
  current: AnalysisField[] | undefined,
  isInbound: boolean,
): AnalysisField[] {
  const list: AnalysisField[] = isInbound && (!current || current.length === 0)
    ? [...INBOUND_BASE_FIELDS]
    : (current || []).map((f) => {
        const patch = FIELD_PATCHES[f.name];
        return patch ? { ...f, ...patch } : { ...f };
      });

  if (isInbound) {
    const presetIdx = list.findIndex(
      (f) => f.type === 'system-presets' && f.name === 'call_summary',
    );
    const preset: AnalysisField = {
      type: 'system-presets',
      name: 'call_summary',
      description: INBOUND_SPANISH_SUMMARY_PROMPT,
    };
    if (presetIdx >= 0) {
      list[presetIdx] = preset;
    } else {
      list.unshift(preset);
    }
  }

  const byName = new Set(list.map((f) => f.name));
  for (const extra of EXTRA_FIELDS) {
    if (!byName.has(extra.name)) {
      list.push(extra);
      byName.add(extra.name);
    } else {
      const idx = list.findIndex((f) => f.name === extra.name);
      if (idx >= 0) list[idx] = extra;
    }
  }
  return list;
}

async function main(): Promise<void> {
  const dryRun = process.argv.includes('--dry-run');
  const apiKey = (process.env.RETELL_API_KEY || '').trim();
  if (!apiKey) throw new Error('Falta RETELL_API_KEY');

  const webhookUrl = buildWebhookUrl();
  const maskedUrl = webhookUrl.replace(/secret=[^&]+/, 'secret=***');
  const client = new Retell({ apiKey });

  console.log(
    `[sync-retell-agents] mode=${dryRun ? 'DRY-RUN' : 'APPLY'} webhook=${maskedUrl}`,
  );

  for (const agent of AGENTS) {
    const current = await client.agent.retrieve(agent.id);
    const versionsPage = await client.agent.listVersions(agent.id);
    const existingDraft = (versionsPage.items || []).find(
      (v) => v.is_published === false,
    );
    const nextSchema = mergeAnalysisSchema(
      current.post_call_analysis_data as AnalysisField[] | undefined,
      agent.isInbound,
    );

    console.log(
      `  -> ${agent.label} (${agent.id}) current_version=${current.version} published=${current.is_published} existingDraft=${existingDraft?.version ?? 'none'} fields=${(current.post_call_analysis_data || []).length} -> ${nextSchema.length}`,
    );

    if (dryRun) continue;

    let draftVersion: number;
    if (existingDraft) {
      draftVersion = existingDraft.version;
    } else if (current.is_published === false) {
      draftVersion = current.version;
    } else {
      const created = await client.agent.createVersion(agent.id, {
        base_version: current.version,
      });
      draftVersion = created.version;
      console.log(`     Creado borrador version=${draftVersion}`);
    }

    await retellRequest({
      fetchImpl: fetch,
      apiKey,
      method: 'PATCH',
      path: `/update-agent/${encodeURIComponent(agent.id)}?version=${encodeURIComponent(String(draftVersion))}`,
      jsonBody: {
        webhook_url: webhookUrl,
        post_call_analysis_data: nextSchema,
        ...(agent.isInbound
          ? {
              language: 'es-ES',
            }
          : {}),
      },
      requireJsonBody: false,
    });
    await retellRequest({
      fetchImpl: fetch,
      apiKey,
      method: 'POST',
      path: `/publish-agent-version/${encodeURIComponent(agent.id)}`,
      jsonBody: {
        version: draftVersion,
        version_description:
          'Webhook auth (?secret) + post-call analysis schema saneado',
      },
      requireJsonBody: false,
    });
    console.log(
      `     OK actualizado y publicado version=${draftVersion} webhook=${maskedUrl}`,
    );
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
