export const SMS_AUTOMATION_DISABLED_LOG =
  'SMS_AUTOMATION_ENABLED=false — envío automático de SMS desactivado. WhatsApp, llamadas y el resto del seguimiento siguen activos.';

/** Código de error/skip que devuelve SmsChannel cuando el flag está en false. */
export const SMS_AUTOMATION_DISABLED_CODE = 'sms_automation_disabled';

/**
 * SMS_AUTOMATION_ENABLED: interruptor del SMS automático (Fase 3: SMS de
 * respaldo T+7 y cualquier paso de secuencia con canal sms).
 *
 * - Ausente o vacío → true (compat: comportamiento previo).
 * - true | 1 | yes | si | on → true.
 * - false | 0 | no | off → false.
 * - Cualquier otro valor → false (fail-safe: evita gasto por typo).
 *
 * No afecta a WhatsApp, a las llamadas Retell ni al encolado de T+7/T+10.
 */
export function isSmsAutomationEnabled(
  raw?: string | boolean | null,
): boolean {
  if (raw === true) return true;
  if (raw === false) return false;
  if (raw == null) return true;
  const v = String(raw).trim().toLowerCase();
  if (v === '') return true;
  return v === 'true' || v === '1' || v === 'yes' || v === 'si' || v === 'sí' || v === 'on';
}
