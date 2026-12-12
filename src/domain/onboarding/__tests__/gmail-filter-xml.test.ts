import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  buildGmailFilterFilename,
  buildGmailFilterXml,
  escapeXmlValue,
  GMAIL_PAYMENT_EXCLUDE_QUERY,
  GMAIL_PAYMENT_SENDERS_QUERY,
  GMAIL_SETTINGS_URLS,
  isValidForwardingEmail,
} from '../gmail-filter-xml.js';

describe('Generador automático de filtros Gmail (.xml)', () => {
  it('genera un XML válido con el esquema Atom/apps de Gmail y dirección de reenvío exacta', () => {
    const xml = buildGmailFilterXml({
      forwardToEmail: 'pago+comercio-123@transferya.app',
      merchantName: 'Droguería La Salud',
      updatedAtIso: '2026-12-02T16:15:00Z',
    });

    expect(xml).toContain(`<?xml version='1.0' encoding='UTF-8'?>`);
    expect(xml).toContain(
      `<feed xmlns='http://www.w3.org/2005/Atom' xmlns:apps='http://schemas.google.com/apps/2006'>`,
    );
    expect(xml).toContain(`<category term='filter'></category>`);
    expect(xml).toContain(
      `<apps:property name='from' value='${GMAIL_PAYMENT_SENDERS_QUERY}'/>`,
    );
    expect(xml).toContain(
      `<apps:property name='doesNotHaveTheWord' value='${GMAIL_PAYMENT_EXCLUDE_QUERY}'/>`,
    );
    expect(xml).toContain(
      `<apps:property name='forwardTo' value='pago+comercio-123@transferya.app'/>`,
    );
    expect(xml).toContain(`<apps:property name='sizeOperator' value='s_sl'/>`);
    expect(xml).toContain(`<apps:property name='sizeUnit' value='s_smb'/>`);
    expect(xml).toContain(`<name>TransferYA (Droguería La Salud)</name>`);
    expect(xml).not.toContain(`name='label'`);
    expect(xml).not.toContain(`hasTheWord`);
    expect(xml).not.toContain(`factura`);
  });

  it('incluye propiedad label cuando se especifica una etiqueta opcional y escapa caracteres XML', () => {
    const xml = buildGmailFilterXml({
      forwardToEmail: 'pago+tienda@transferya.app',
      merchantName: `Café & Pan "El Sol" <1>`,
      gmailLabel: `TransferYA & Pagos`,
      updatedAtIso: '2026-12-02T16:15:00Z',
    });

    expect(xml).toContain(
      `<name>TransferYA (Café &amp; Pan &quot;El Sol&quot; &lt;1&gt;)</name>`,
    );
    expect(xml).toContain(
      `<apps:property name='label' value='TransferYA &amp; Pagos'/>`,
    );
  });

  it('rechaza correos placeholders o inválidos para evitar descargas corruptas', () => {
    expect(isValidForwardingEmail('Cargando correo...')).toBe(false);
    expect(isValidForwardingEmail('')).toBe(false);
    expect(isValidForwardingEmail('sin-arroba')).toBe(false);
    expect(isValidForwardingEmail('pago+abc@transferya.app')).toBe(true);

    expect(() =>
      buildGmailFilterXml({ forwardToEmail: 'Cargando correo...' }),
    ).toThrow(/inválida/i);
  });

  it('sanitiza correctamente el nombre del archivo XML descargable', () => {
    expect(buildGmailFilterFilename('La Sinvergüencería Burguer!')).toBe(
      'filtro-gmail-transferya-la-sinverguenceria-burguer.xml',
    );
    expect(buildGmailFilterFilename('')).toBe('filtro-gmail-transferya.xml');
    expect(buildGmailFilterFilename(undefined)).toBe(
      'filtro-gmail-transferya.xml',
    );
  });

  it('expone utilidades de escape y enlaces directos de configuración de Gmail', () => {
    expect(escapeXmlValue(`a & b < c > d 'e' "f"`)).toBe(
      'a &amp; b &lt; c &gt; d &apos;e&apos; &quot;f&quot;',
    );
    expect(GMAIL_SETTINGS_URLS.forwarding).toBe(
      'https://mail.google.com/mail/#settings/general',
    );
    expect(GMAIL_SETTINGS_URLS.filters).toBe(
      'https://mail.google.com/mail/#settings/filters',
    );
  });

  it('public/index.html integra el botón de descarga XML y el script principal es sintácticamente válido', () => {
    const htmlPath = resolve(process.cwd(), 'public/index.html');
    const html = readFileSync(htmlPath, 'utf-8');

    expect(html).toContain('downloadGmailFilterXml()');
    expect(html).toContain('GMAIL_PAYMENT_EXCLUDE_QUERY');
    expect(html).toContain('doesNotHaveTheWord');
    expect(html).toContain('https://mail.google.com/mail/#settings/filters');
    expect(html).toContain('https://mail.google.com/mail/#settings/general');
    expect(html).not.toContain('#settings/fwdandpop');

    // Extraer el bloque principal de script (el más grande) y compilarlo con new Function para prevenir SyntaxError
    const scriptMatches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
    expect(scriptMatches.length).toBeGreaterThan(0);
    const mainScript = scriptMatches
      .map((m) => m[1])
      .sort((a, b) => b.length - a.length)[0];

    expect(() => new Function(mainScript)).not.toThrow();
    expect(mainScript).toContain('function getDeviceConnectionHealth(');
    expect(mainScript).toContain('function evaluateDeviceHealthViews(');
    expect(mainScript).toContain('async function requestWakeLock(');
    expect(mainScript).toContain('function updatePosView(');
    expect(mainScript).toContain('function downloadGmailFilterXml(');
  });
});
