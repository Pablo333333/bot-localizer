import { ConfigService } from '@nestjs/config';
import { SmsChannel } from './sms.channel';
import { SMS_AUTOMATION_DISABLED_CODE } from '../sms-automation';

const payload = {
  leadId: 'lead-1',
  phone: '+34644408099',
  name: 'Toni',
  templateKey: 'nurturing.sms.followup_d7',
  stepRunId: 'retell:call-1',
};

function channel(env: Record<string, string | undefined>): SmsChannel {
  const config = { get: (k: string) => env[k] } as unknown as ConfigService;
  return new SmsChannel(config);
}

describe('SmsChannel — SMS_AUTOMATION_ENABLED', () => {
  it('false: omite sin tocar Twilio ni siquiera en modo mock', async () => {
    const sms = channel({
      SMS_AUTOMATION_ENABLED: 'false',
      NURTURING_MOCK_CHANNELS: 'true',
    });
    expect(sms.isEnabled()).toBe(false);
    const result = await sms.send(payload);
    expect(result.success).toBe(false);
    expect(result.skipped).toBe(SMS_AUTOMATION_DISABLED_CODE);
    expect(result.providerRef).toBeUndefined();
  });

  it('true: sigue el flujo normal (mock devuelve éxito)', async () => {
    const sms = channel({
      SMS_AUTOMATION_ENABLED: 'true',
      NURTURING_MOCK_CHANNELS: 'true',
    });
    const result = await sms.send(payload);
    expect(result.success).toBe(true);
    expect(result.providerRef).toMatch(/^mock_sms_/);
  });

  it('sin definir: activo (compat)', async () => {
    const sms = channel({ NURTURING_MOCK_CHANNELS: 'true' });
    expect(sms.isEnabled()).toBe(true);
  });
});
