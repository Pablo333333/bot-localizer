/**
 * Extrae el teléfono del destinatario (lead) desde payloads Retell variables.
 * Outbound: to_number = callee. Inbound: from_number = caller.
 */
export function resolveRetellLeadPhone(
  callData: Record<string, any>,
  body?: Record<string, any>,
  options?: { isInboundCall?: boolean; inboundAgentId?: string },
): string {
  const direction = String(
    callData.direction ||
      callData.call_type ||
      body?.call?.direction ||
      '',
  )
    .toLowerCase()
    .trim();

  const agentId = String(
    callData.agent_id ||
      callData.agentId ||
      body?.agent_id ||
      body?.call?.agent_id ||
      '',
  ).trim();

  const isInbound =
    options?.isInboundCall === true ||
    direction.includes('inbound') ||
    (Boolean(options?.inboundAgentId) && agentId === options?.inboundAgentId);

  const to =
    callData.to_number ||
    callData.toNumber ||
    callData.telephony_identifier ||
    body?.call?.to_number ||
    body?.to_number ||
    '';
  const from =
    callData.from_number ||
    callData.fromNumber ||
    body?.call?.from_number ||
    body?.from_number ||
    '';

  // Inbound: el lead es quien llama
  if (isInbound) {
    return String(from || to || '').trim();
  }

  // Outbound / default: el lead es el destino
  return String(to || from || '').trim();
}
