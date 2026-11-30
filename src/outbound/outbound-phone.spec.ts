import { formatOutboundE164 } from './outbound-phone';

describe('formatOutboundE164', () => {
  it('normaliza móviles y fijos españoles sin prefijo', () => {
    expect(formatOutboundE164('656 85 86 28')).toEqual({
      e164: '+34656858628',
      valid: true,
    });
    expect(formatOutboundE164('952-123-456')).toEqual({
      e164: '+34952123456',
      valid: true,
    });
    expect(formatOutboundE164('34656858628')).toEqual({
      e164: '+34656858628',
      valid: true,
    });
    expect(formatOutboundE164('+34 656 858 628')).toEqual({
      e164: '+34656858628',
      valid: true,
    });
  });

  it('preserva números internacionales (filas 101 +31 y 102 +33) sin anteponer +34', () => {
    expect(formatOutboundE164('+31625447341')).toEqual({
      e164: '+31625447341',
      valid: true,
    });
    expect(formatOutboundE164('+33 6 62 38 75 49')).toEqual({
      e164: '+33662387549',
      valid: true,
    });
    expect(formatOutboundE164('0031625447341')).toEqual({
      e164: '+31625447341',
      valid: true,
    });
    expect(formatOutboundE164('+34+31625447341')).toEqual({
      e164: '+31625447341',
      valid: true,
    });
  });

  it('rechaza teléfonos vacíos o malformados antes de llamar a Retell', () => {
    expect(formatOutboundE164('').valid).toBe(false);
    expect(formatOutboundE164('123').valid).toBe(false);
    expect(formatOutboundE164('no tiene').valid).toBe(false);
  });
});
