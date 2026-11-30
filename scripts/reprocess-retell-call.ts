/**
 * Reenvía un evento `call_analyzed` real obtenido desde la API de Retell hacia
 * el endpoint `/webhooks/retell` (útil para recuperar llamadas que fallaron por
 * 401 antes del fix, ej. fila 442 `call_5d529e8e37148098ad6b8c15098`).
 *
 * Uso:
 *   npx ts-node --transpile-only scripts/reprocess-retell-call.ts call_5d529e8e37148098ad6b8c15098 [--row 442] [--dry-run]
 */
import 'dotenv/config';
import Retell from 'retell-sdk';

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const callId = args.find((a) => !a.startsWith('--'));
  const dryRun = args.includes('--dry-run');
  const rowIdx = args.indexOf('--row');
  const rowOverride =
    rowIdx >= 0 && args[rowIdx + 1] ? Number(args[rowIdx + 1]) : undefined;

  if (!callId) {
    throw new Error(
      'Uso: reprocess-retell-call.ts <call_id> [--row N] [--dry-run]',
    );
  }

  const apiKey = (process.env.RETELL_API_KEY || '').trim();
  const secret = (
    process.env.RETELL_WEBHOOK_SECRET ||
    process.env.RETELL_TOOL_SECRET ||
    ''
  ).trim();
  const base = (
    process.env.PUBLIC_BASE_URL ||
    'https://bot-localicer-production.up.railway.app'
  ).replace(/\/$/, '');

  const client = new Retell({ apiKey });
  const call = (await client.call.retrieve(callId)) as Record<string, any>;

  if (rowOverride && Number.isInteger(rowOverride)) {
    call.retell_llm_dynamic_variables = {
      ...(call.retell_llm_dynamic_variables || {}),
      sheet_row_number: String(rowOverride),
    };
  }

  const payload = {
    event: 'call_analyzed',
    call,
  };

  console.log(
    `[reprocess] call_id=${callId} agent=${call.agent_id} to=${call.to_number} status=${call.call_status} reason=${call.disconnection_reason} rowHint=${call.retell_llm_dynamic_variables?.sheet_row_number || '-'}`,
  );

  if (dryRun) {
    console.log('[reprocess] DRY-RUN — no se envió POST.');
    return;
  }

  const url = secret
    ? `${base}/webhooks/retell?secret=${encodeURIComponent(secret)}`
    : `${base}/webhooks/retell`;
  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const text = await resp.text();
  console.log(`[reprocess] HTTP ${resp.status} body=${text.slice(0, 300)}`);
  if (!resp.ok) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
