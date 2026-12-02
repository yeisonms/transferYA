import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  buildAssistedSetupWhatsappLink,
  getRecommendedRemoteTool,
  isValidIosShortcutIcloudUrl,
  MURSAT_SUPPORT_WHATSAPP_DIGITS,
} from '../remote-onboarding.js';

describe('Onboarding remoto (Atajos iPhone 1-clic + Instalación Asistida)', () => {
  it('valida correctamente enlaces oficiales de Atajos de iCloud', () => {
    expect(isValidIosShortcutIcloudUrl('')).toBe(false);
    expect(isValidIosShortcutIcloudUrl('https://example.com/shortcut')).toBe(false);
    expect(
      isValidIosShortcutIcloudUrl(
        'https://www.icloud.com/shortcuts/a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4',
      ),
    ).toBe(true);
    expect(
      isValidIosShortcutIcloudUrl(
        'https://icloud.com/shortcuts/1234567890abcdef1234567890abcdef/',
      ),
    ).toBe(true);
  });

  it('recomienda la herramienta remota adecuada para Android, iPhone y Gmail en PC', () => {
    const androidTool = getRecommendedRemoteTool('android');
    expect(androidTool.supportsControl).toBe(true);
    expect(androidTool.url).toContain('rustdesk.com');

    const pcTool = getRecommendedRemoteTool('gmail_pc');
    expect(pcTool.supportsControl).toBe(true);
    expect(pcTool.url).toContain('remotedesktop.google.com');

    const iphoneTool = getRecommendedRemoteTool('iphone');
    expect(iphoneTool.supportsControl).toBe(false);
    expect(iphoneTool.title).toContain('WhatsApp');
  });

  it('construye enlace wa.me pre-llenado para MurSat Solutions con contexto del comercio', () => {
    const res = buildAssistedSetupWhatsappLink({
      merchantName: 'Droguería La Salud',
      merchantId: 'bc8b5b58-1111-2222-3333-444455556666',
      planName: 'Plan Negocio',
      device: 'iphone',
      method: 'remote_control',
    });

    expect(res.url.startsWith(`https://wa.me/${MURSAT_SUPPORT_WHATSAPP_DIGITS}?text=`)).toBe(
      true,
    );
    expect(res.text).toContain('Droguería La Salud (ID: bc8b5b58)');
    expect(res.text).toContain('iPhone (Atajos SMS + Respaldo Gmail)');
    // En iPhone siempre fuerza modo pantalla compartida por seguridad de Apple
    expect(res.text).toContain('Compartir pantalla');
    expect(res.text).toContain('Plan Negocio');
  });

  it('public/index.html integra el modal de instalación asistida y el bloque 1-clic de iPhone', () => {
    const htmlPath = resolve(process.cwd(), 'public/index.html');
    const html = readFileSync(htmlPath, 'utf-8');

    expect(html).toContain('id="assistedSetupModal"');
    expect(html).toContain('openAssistedSetupModal(');
    expect(html).toContain('IOS_SHORTCUT_ICLOUD_URL');
    expect(html).toContain('handleIosShortcutOneClick()');
    expect(html).toContain('https://remotedesktop.google.com/support');
    expect(html).toContain('https://rustdesk.com/download');
  });
});
