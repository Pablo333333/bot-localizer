export interface OutboundPhoneResult {
  e164: string;
  valid: boolean;
  reason?: string;
}

const E164_RE = /^\+[1-9]\d{7,14}$/;

/**
 * Normaliza un teléfono del Sheet a formato E.164 válido para Retell.
 * - Preserva prefijos internacionales reales (+31, +33, +44, +351, etc.)
 *   sin anteponer "+34" por encima.
 * - Limpia prefijos rotos tipo "+34+31..." o "0031...".
 * - Aplica "+34" a números españoles de 9 dígitos sin prefijo.
 */
export function formatOutboundE164(rawPhone: string): OutboundPhoneResult {
  const original = String(rawPhone ?? '').trim();
  if (!original) {
    return { e164: '', valid: false, reason: 'Teléfono vacío' };
  }

  // Quitar espacios, guiones, paréntesis, puntos y barras
  let cleaned = original.replace(/[\s\-().\/]/g, '');

  // Corregir prefijo duplicado "+34+31..." / "+34+34..." o "34+31..."
  cleaned = cleaned.replace(/^\+?34(?=\+\d)/, '');

  // Convertir prefijo internacional europeo 00XX -> +XX
  if (cleaned.startsWith('00')) {
    cleaned = `+${cleaned.slice(2)}`;
  }

  let candidate: string;
  if (cleaned.startsWith('+')) {
    let digits = cleaned.slice(1).replace(/\D/g, '');
    if (digits.startsWith('3434') && digits.length >= 13) {
      digits = digits.slice(2);
    }
    candidate = `+${digits}`;
  } else {
    let digits = cleaned.replace(/\D/g, '');
    if (digits.startsWith('3434') && digits.length >= 13) {
      digits = digits.slice(2);
    }
    if (digits.length === 9 && /^[6789]\d{8}$/.test(digits)) {
      candidate = `+34${digits}`;
    } else if (digits.startsWith('34') && digits.length === 11) {
      candidate = `+${digits}`;
    } else if (digits.length >= 10 && digits.length <= 15) {
      // Número ya trae prefijo internacional sin '+'
      candidate = `+${digits}`;
    } else {
      candidate = `+34${digits}`;
    }
  }

  if (!E164_RE.test(candidate)) {
    return {
      e164: candidate,
      valid: false,
      reason: `Formato E.164 inválido ("${original}" → "${candidate}")`,
    };
  }

  return { e164: candidate, valid: true };
}
