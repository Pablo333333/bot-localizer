import { parseDisponibilidadConfirmada } from '../../sheets/sheet-operation-headers';
import type { OwnerReplyIntent } from '../inbound-owner/owner-reply.types';

export type CallOwnerClassification = OwnerReplyIntent | 'SIN_CONTACTO';

export interface CallClassificationResult {
  classification: CallOwnerClassification;
  motive: string;
  /** True cuando el interlocutor pide devolver la llamada más tarde (mantiene T+7/T+10). */
  isPostpone: boolean;
  /** True si hubo conversación real con el interlocutor (no buzón ni no-contesta). */
  hadConversation: boolean;
}

function fold(raw: unknown): string {
  return String(raw ?? '')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

function extractUserTranscriptLines(transcript: unknown): string {
  const raw = String(transcript ?? '');
  if (!raw.trim()) return '';
  const userLines = raw
    .split(/\r?\n/)
    .filter((line) => /^\s*user\s*:/i.test(line))
    .map((line) => line.replace(/^\s*user\s*:\s*/i, '').trim())
    .filter((line) => line && !/^\(unintelligible audio\)$/i.test(line));
  return userLines.join(' ').trim();
}

function resolveDurationMs(callData: Record<string, any>): number {
  const raw =
    callData.duration_ms ??
    callData.call?.duration_ms ??
    callData.duration ??
    0;
  const n = Number(raw);
  return Number.isFinite(n) ? n : 0;
}

function resolveReason(callData: Record<string, any>): string {
  return String(
    callData.disconnection_reason ||
      callData.disconnect_reason ||
      callData.call?.disconnection_reason ||
      '',
  )
    .toLowerCase()
    .trim()
    .replace(/\s+/g, '_');
}

function resolveStatus(callData: Record<string, any>): string {
  return String(
    callData.call_status || callData.status || callData.call?.call_status || '',
  )
    .toLowerCase()
    .trim();
}

function isNoContactReason(reason: string): boolean {
  if (!reason) return false;
  return (
    reason.includes('dial_no_answer') ||
    reason.includes('no_answer') ||
    reason.includes('not_answered') ||
    reason.includes('user_declined') ||
    reason.includes('dial_failed') ||
    reason.includes('registered_call_timeout') ||
    reason.includes('error_user_not_joined') ||
    reason.includes('invalid_destination') ||
    reason.includes('busy') ||
    reason.includes('voicemail') ||
    reason === 'canceled' ||
    reason === 'cancelled' ||
    reason.includes('dial_cancel')
  );
}

const NO_CONTACTAR_RE =
  /\b(no\s+me\s+(vuelvas?\s+a\s+)?(llamar|llames?|llameis|escribir|escribas?|escribais|contactar|contactes?|contacteis)|no\s+volver\s+a\s+(ser\s+)?(llamar|llamad[oa]|contactar|contactad[oa]|escribir|molestar)|no\s+contactar|no\s+molestar|no\s+me\s+molest|deja\s+de\s+(llamar|escribir|contactar)|sac(ar|a|ad)\s+(mi\s+(numero|telefono)\s+)?de\s+la\s+lista|quit(ar|a|ad)\s+(mi\s+(numero|telefono)\s+)?de\s+la\s+lista|borr(ar|a|ad)\s+mi\s+(numero|telefono)|darme\s+de\s+baja|opt[\s-]?out)\b/;

const NO_DISPONIBLE_RE =
  /\b(ya\s+(esta|se\s+ha|fue)\s+(alquilad[oa]|vendid[oa]|traspasad[oa]|reservad[oa]|ocupad[oa])|ya\s+se\s+(alquilo|vendio|traspaso)|esta\s+(alquilad[oa]|vendid[oa]|traspasad[oa]|ocupad[oa])|ya\s+no\s+(esta|se\s+encuentra)\s+disponible|no\s+(esta|sigue)\s+disponible|no\s+esta\s+en\s+(venta|alquiler|traspaso)|no\s+disponible|lo\s+he\s+(alquilado|vendido|traspasado)|lo\s+alquile|lo\s+vendi|lo\s+traspase|cerrado\s+el\s+local|retirado\s+del\s+mercado)\b/;

const CALL_SCREEN_RE =
  /graba\s+tu\s+nombre\s+y\s+el\s+motivo|comprobare\s+si\s+esta\s+persona\s+(esta\s+)?disponible|no\s+cuelgues,?\s+por\s+favor|ha\s+llamado\s+al\s+(buzon|boton)\s+de\s+voz/;

const NO_INTERESADO_RE =
  /\b(no\s+(le|me|nos)\s+interesa|no\s+estoy\s+interesad[oa]|no\s+quiere\s+(publicar|usar|el\s+servicio|dar\s+datos|colaborar)|no\s+quiero\s+(publicar|usar|el\s+servicio|inmobiliarias?|agencias?|portales?)|rechaz[oa]|rechazad[oa]|mostro\s+desconfianza|no\s+autoriza|paso\s+del\s+servicio|no\s+gracias)\b/;

const DISPONIBLE_RE =
  /\b(sigue\s+(actualmente\s+)?disponible|esta\s+(actualmente\s+)?disponible|confirmo\s+(que\s+)?(el\s+inmueble\s+)?(sigue|esta)\s+disponible|aun\s+(esta|sigue)\s+disponible|todavia\s+(esta|sigue)\s+disponible|si[,.]?\s*(sigue|esta)\s+disponible)\b/;

const POSTPONE_RE =
  /\b(pospon|mas\s+tarde|otro\s+dia|llamar\s+despues|llamame\s+(luego|despues|mas\s+tarde|manana)|llama\s+a\s+la|callback|call\s+back|reagend|ahora\s+(mismo\s+)?no\s+puedo|estoy\s+conduciendo|estoy\s+ocupad[oa]|estoy\s+trabajando|mas\s+adelante)\b/;

const RENTED_BUT_FOR_SALE_RE =
  /\b(alquilad[oa][\s\S]{0,140}(vendiendo|en\s+venta|traspasando|en\s+traspaso|se\s+vende|se\s+traspasa)|lo\s+(estoy|estamos)\s+(vendiendo|traspasando)|sigue\s+en\s+venta|(?<!\bno\s)esta\s+en\s+venta)\b/;

const EXPLICIT_CLASSIFICATIONS = new Set<CallOwnerClassification>([
  'NO_DISPONIBLE',
  'DISPONIBLE',
  'NO_INTERESADO',
  'NO_CONTACTAR',
  'AMBIGUO',
  'SIN_CONTACTO',
]);

function isMinimalGreetingOnlySpeech(userSpeechFolded: string): boolean {
  const tokens = userSpeechFolded
    .replace(/[^a-z0-9\s]/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) return true;
  if (tokens.length > 2) return false;
  const fillerTokens = new Set([
    'si',
    'hola',
    'buenas',
    'diga',
    'digame',
    'alo',
    'vale',
    'ok',
    'oyes',
    'oye',
    'quien',
    'es',
  ]);
  return tokens.every((t) => fillerTokens.has(t));
}

function inferUnavailableMotive(textFolded: string, explicitMotive: string): string {
  if (explicitMotive) return explicitMotive.slice(0, 200);
  if (/alquilad|alquilo|alquile/.test(textFolded)) return 'Ya está alquilado';
  if (/vendid|vendio|vendi/.test(textFolded)) return 'Ya está vendido';
  if (/traspasad|traspaso|traspase/.test(textFolded)) return 'Ya está traspasado';
  if (/reservad/.test(textFolded)) return 'Inmueble reservado';
  if (/ocupad/.test(textFolded)) return 'Inmueble ocupado';
  if (/retirad/.test(textFolded)) return 'Retirado del mercado';
  return 'Confirmado no disponible en llamada';
}

/**
 * Clasifica una llamada Retell en las 5 categorías de negocio acordadas
 * (NO_DISPONIBLE, DISPONIBLE, NO_INTERESADO, NO_CONTACTAR, AMBIGUO)
 * o SIN_CONTACTO cuando no hubo conversación real con el propietario.
 */
export function classifyRetellCall(
  callData: Record<string, any>,
): CallClassificationResult {
  const reason = resolveReason(callData);
  const status = resolveStatus(callData);
  const durationMs = resolveDurationMs(callData);
  const inVoicemail = callData.call_analysis?.in_voicemail === true;
  const callSuccessful = callData.call_analysis?.call_successful;
  const cad = (callData.call_analysis?.custom_analysis_data || {}) as Record<
    string,
    unknown
  >;
  const collected = (callData.collected_dynamic_variables || {}) as Record<
    string,
    unknown
  >;

  const summaryRaw = String(callData.call_analysis?.call_summary || '').trim();
  const userSpeechRaw = extractUserTranscriptLines(callData.transcript);
  const summary = fold(summaryRaw);
  const userSpeech = fold(userSpeechRaw);
  const combinedText = `${userSpeech} ${summary}`.trim();
  const estado = fold(cad.estado || cad.resultado);
  const explicitMotive = String(
    cad.motivo_clasificacion || cad.motivo_disponibilidad || '',
  ).trim();

  // 1. Sin contacto real (buzón, call-screen, no contesta, ocupado, fallo de marcación)
  const userWithoutCallScreen = userSpeech
    .replace(/hola[.,]?\s*/g, ' ')
    .replace(/graba\s+tu\s+nombre\s+y\s+el\s+motivo\s+de\s+la\s+llamada\s+y\s+comprobare\s+si\s+esta\s+persona\s+(esta\s+)?disponible[.,]?/g, ' ')
    .replace(/gracias[^.?!]*no\s+cuelgues[^.?!]*[.,]?/g, ' ')
    .trim();
  const isCallScreenOnly =
    CALL_SCREEN_RE.test(userSpeech) &&
    (isMinimalGreetingOnlySpeech(userWithoutCallScreen) ||
      /\bes\s+ia\b/.test(userWithoutCallScreen));

  if (
    status === 'not_connected' ||
    inVoicemail ||
    isNoContactReason(reason) ||
    summary.includes('buzon de voz') ||
    summary.includes('contestador') ||
    isCallScreenOnly
  ) {
    return {
      classification: 'SIN_CONTACTO',
      motive: isCallScreenOnly
        ? 'contestador_call_screen'
        : reason || status || 'sin_contacto',
      isPostpone: false,
      hadConversation: false,
    };
  }

  // Hangup muy corto (<8s) sin éxito y sin respuesta sustantiva del usuario
  const shortNoTalk =
    durationMs > 0 &&
    durationMs < 8_000 &&
    callSuccessful !== true &&
    userSpeech.length < 12;
  if (shortNoTalk) {
    return {
      classification: 'SIN_CONTACTO',
      motive: `llamada_corta_${reason || 'hangup'}`,
      isPostpone: false,
      hadConversation: false,
    };
  }

  // Corte temprano del interlocutor (<20s) diciendo solo "Sí." / "Hola" antes de responder
  // a la disponibilidad (evita falso DISPONIBLE si Retell alucina call_successful=true).
  const hasTranscript = String(callData.transcript ?? '').trim().length > 0;
  if (
    hasTranscript &&
    reason.includes('user_hangup') &&
    durationMs > 0 &&
    durationMs < 20_000 &&
    isMinimalGreetingOnlySpeech(userSpeech) &&
    !NO_CONTACTAR_RE.test(userSpeech) &&
    !NO_DISPONIBLE_RE.test(userSpeech) &&
    !NO_INTERESADO_RE.test(userSpeech) &&
    !POSTPONE_RE.test(userSpeech) &&
    !DISPONIBLE_RE.test(userSpeech)
  ) {
    return {
      classification: 'SIN_CONTACTO',
      motive: 'llamada_corta_sin_confirmacion',
      isPostpone: false,
      hadConversation: false,
    };
  }

  const hadConversation =
    callSuccessful === true ||
    durationMs >= 8_000 ||
    userSpeech.length >= 6 ||
    summary.length >= 25;

  // Sin conversación ni texto útil -> SIN_CONTACTO
  if (!hadConversation) {
    return {
      classification: 'SIN_CONTACTO',
      motive: reason || 'sin_conversacion',
      isPostpone: false,
      hadConversation: false,
    };
  }

  // 2. Prioridad de negocio: NO_CONTACTAR > NO_DISPONIBLE > NO_INTERESADO > POSTPONE > DISPONIBLE
  if (NO_CONTACTAR_RE.test(combinedText)) {
    return {
      classification: 'NO_CONTACTAR',
      motive: explicitMotive || 'Solicitó no volver a ser contactado en llamada',
      isPostpone: false,
      hadConversation: true,
    };
  }

  const explicitClassRaw = String(cad.clasificacion_llamada || '')
    .trim()
    .toUpperCase() as CallOwnerClassification;
  const hasExplicitClass = EXPLICIT_CLASSIFICATIONS.has(explicitClassRaw);

  if (hasExplicitClass && explicitClassRaw === 'NO_CONTACTAR') {
    return {
      classification: 'NO_CONTACTAR',
      motive: explicitMotive || 'Solicitó no volver a ser contactado en llamada',
      isPostpone: false,
      hadConversation: true,
    };
  }

  // NO_DISPONIBLE: texto explícito o CAD disponibilidad=NO (sin ser solo rechazo comercial ni alquilado-en-venta)
  const dispFromAnalysis = parseDisponibilidadConfirmada(
    cad.disponibilidad ?? collected.disponibilidad,
  );
  const rawUnavailableMatch = NO_DISPONIBLE_RE.test(combinedText);
  const rentedButForSale =
    RENTED_BUT_FOR_SALE_RE.test(combinedText) &&
    !/\b(vendid[oa]|traspasad[oa]|retirado\s+del\s+mercado)\b/.test(
      combinedText,
    );
  const textSaysUnavailable = rawUnavailableMatch && !rentedButForSale;
  const textSaysNotInterested = NO_INTERESADO_RE.test(combinedText);
  // Si call_successful es false y no hay texto ni discurso del usuario que indique no-disponible,
  // no confiar en alucinación disponibilidad='NO' de Retell (ej. cortes/silencios).
  const userSpokeSubstantive = userSpeech.length >= 6;
  const cadUnavailableTrusted =
    dispFromAnalysis === 'NO' &&
    !textSaysNotInterested &&
    !rentedButForSale &&
    (callSuccessful === true ||
      (hasExplicitClass && explicitClassRaw === 'NO_DISPONIBLE' && userSpokeSubstantive));

  if (
    textSaysUnavailable ||
    (hasExplicitClass &&
      explicitClassRaw === 'NO_DISPONIBLE' &&
      !rentedButForSale &&
      (callSuccessful === true || userSpokeSubstantive)) ||
    cadUnavailableTrusted
  ) {
    return {
      classification: 'NO_DISPONIBLE',
      motive: inferUnavailableMotive(combinedText, explicitMotive),
      isPostpone: false,
      hadConversation: true,
    };
  }

  if (
    textSaysNotInterested ||
    (hasExplicitClass && explicitClassRaw === 'NO_INTERESADO') ||
    estado === 'cerrado' ||
    estado === 'rechazado'
  ) {
    return {
      classification: 'NO_INTERESADO',
      motive: explicitMotive || summaryRaw.slice(0, 200) || 'Rechazo comercial en llamada',
      isPostpone: false,
      hadConversation: true,
    };
  }

  // Posponer / devolver llamada más tarde: tiene prioridad sobre alucinaciones de disponibilidad=SI
  const isPostpone =
    POSTPONE_RE.test(combinedText) ||
    estado === 'posponer' ||
    estado === 'postpone';
  const userConfirmedDisponible = DISPONIBLE_RE.test(userSpeech);

  if (isPostpone && !userConfirmedDisponible) {
    return {
      classification: 'SIN_CONTACTO',
      motive: explicitMotive || 'Pospuso la conversación para otro momento',
      isPostpone: true,
      hadConversation: true,
    };
  }

  if (
    DISPONIBLE_RE.test(combinedText) ||
    rentedButForSale ||
    (hasExplicitClass && explicitClassRaw === 'DISPONIBLE') ||
    (dispFromAnalysis === 'SI' &&
      (callSuccessful === true || userSpeech.length >= 4))
  ) {
    return {
      classification: 'DISPONIBLE',
      motive: explicitMotive || 'Confirmado disponible en llamada',
      isPostpone,
      hadConversation: true,
    };
  }

  // Llamada marcada como exitosa pero sin mención explícita en los patrones anteriores
  if (hasExplicitClass && explicitClassRaw === 'SIN_CONTACTO') {
    return {
      classification: 'SIN_CONTACTO',
      motive: explicitMotive || reason || 'sin_contacto',
      isPostpone: false,
      hadConversation: false,
    };
  }

  return {
    classification: 'AMBIGUO',
    motive:
      explicitMotive ||
      summaryRaw.slice(0, 200) ||
      'Conversación sin confirmación clara (requiere revisión)',
    isPostpone: false,
    hadConversation: true,
  };
}

/**
 * Extrae el CAD seguro para escribir en las columnas de inmueble de Google Sheets.
 * - NUNCA mezcla retell_llm_dynamic_variables (datos de entrada hablados como "setecientos euros").
 * - Bloquea escrituras cuando no hubo conversación o la respuesta fue ambigua / opt-out.
 * - Evita alucinaciones típicas de Retell ("En tramite" por defecto, "publicacion_autorizada?=SI" en inmuebles no disponibles).
 */
export function extractSafeCallPropertyCad(
  callData: Record<string, any>,
  result: CallClassificationResult,
): Record<string, any> {
  if (
    !result.hadConversation ||
    result.classification === 'SIN_CONTACTO' ||
    result.classification === 'AMBIGUO' ||
    result.classification === 'NO_CONTACTAR'
  ) {
    return {};
  }

  if (result.classification === 'NO_DISPONIBLE') {
    // Solo confirmar Disponibilidad = NO sin pisar dirección, descripción, certificación ni autorización.
    return {
      disponibilidad: 'NO',
    };
  }

  const collected = (callData.collected_dynamic_variables || {}) as Record<
    string,
    any
  >;
  const analysis = (callData.call_analysis?.custom_analysis_data ||
    {}) as Record<string, any>;
  const llm = (callData.retell_llm_dynamic_variables || {}) as Record<
    string,
    any
  >;

  const merged: Record<string, any> = {};
  for (const source of [collected, analysis]) {
    for (const [key, value] of Object.entries(source)) {
      if (value === undefined || value === null) continue;
      if (typeof value === 'string' && value.trim() === '') continue;
      merged[key] = value;
    }
  }

  // Preservar target_contact de entrada si el análisis no lo definió
  if (!merged.target_contact && llm.target_contact) {
    merged.target_contact = llm.target_contact;
  }

  // "En tramite" no es un estado físico del inmueble (solo aplica a certificación energética)
  if (/^en\s+tr[aá]mite$/i.test(String(merged.estado ?? '').trim())) {
    delete merged.estado;
  }

  // Evitar alucinación de "En tramite" cuando el certificado energético no se mencionó en la llamada.
  const combinedText = fold(
    `${callData.transcript || ''} ${callData.call_analysis?.call_summary || ''}`,
  );
  const mentionsCert =
    /certificad|energetic|eficiencia|etiqueta|tramite|exento/.test(
      combinedText,
    );
  if (!mentionsCert) {
    if (fold(merged.certificacion) === 'en tramite') {
      delete merged.certificacion;
    }
    if (fold(merged.certificado_energetico) === 'en tramite') {
      delete merged.certificado_energetico;
    }
  }

  // Nunca usar "0" de Ilocalizable de Retell cuando sí se habló con el propietario
  delete merged.Ilocalizable;

  if (result.classification === 'NO_INTERESADO') {
    // Rechazo comercial: NO marcar inmueble como no disponible ni autorizado para publicar.
    delete merged.disponibilidad;
    delete merged['publicacion_autorizada?'];
    delete merged.publicacion_autorizada;
    delete merged.descripcion_generada;
    delete merged.descripcion_propietario;
    return merged;
  }

  // DISPONIBLE
  merged.disponibilidad = 'SI';

  // Si call_successful es false, no auto-publicar ni volcar descripciones generadas sin confirmación
  if (callData.call_analysis?.call_successful === false) {
    delete merged['publicacion_autorizada?'];
    delete merged.publicacion_autorizada;
    delete merged.descripcion_generada;
    delete merged.descripcion_propietario;
  }

  return merged;
}

/**
 * Extrae el número de fila de Sheets (1-based) si fue enviado en las variables
 * dinámicas al disparar la llamada.
 */
export function extractSheetRowHintFromCall(
  callData: Record<string, any>,
): number | undefined {
  const raw =
    callData.retell_llm_dynamic_variables?.sheet_row_number ??
    callData.collected_dynamic_variables?.sheet_row_number ??
    callData.metadata?.sheet_row_number;
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return undefined;
  }
  const n = Number(raw);
  return Number.isInteger(n) && n >= 2 ? n : undefined;
}
