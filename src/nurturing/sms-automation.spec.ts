import {
  SMS_AUTOMATION_DISABLED_CODE,
  isSmsAutomationEnabled,
} from './sms-automation';

describe('isSmsAutomationEnabled', () => {
  it('sin configurar mantiene el comportamiento previo (activo)', () => {
    expect(isSmsAutomationEnabled(undefined)).toBe(true);
    expect(isSmsAutomationEnabled(null)).toBe(true);
    expect(isSmsAutomationEnabled('')).toBe(true);
    expect(isSmsAutomationEnabled('  ')).toBe(true);
  });

  it('se desactiva con false explícito', () => {
    expect(isSmsAutomationEnabled(false)).toBe(false);
    expect(isSmsAutomationEnabled('false')).toBe(false);
    expect(isSmsAutomationEnabled('FALSE')).toBe(false);
    expect(isSmsAutomationEnabled(' false ')).toBe(false);
    expect(isSmsAutomationEnabled('0')).toBe(false);
    expect(isSmsAutomationEnabled('no')).toBe(false);
    expect(isSmsAutomationEnabled('off')).toBe(false);
  });

  it('valores desconocidos desactivan (fail-safe)', () => {
    expect(isSmsAutomationEnabled('fals')).toBe(false);
    expect(isSmsAutomationEnabled('maybe')).toBe(false);
  });

  it('se activa con true explícito', () => {
    expect(isSmsAutomationEnabled(true)).toBe(true);
    expect(isSmsAutomationEnabled('true')).toBe(true);
    expect(isSmsAutomationEnabled('TRUE')).toBe(true);
    expect(isSmsAutomationEnabled('1')).toBe(true);
    expect(isSmsAutomationEnabled('yes')).toBe(true);
  });

  it('expone un código estable de skip', () => {
    expect(SMS_AUTOMATION_DISABLED_CODE).toBe('sms_automation_disabled');
  });
});
