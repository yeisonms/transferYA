import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

const PLAY_STORE_URL =
  'https://play.google.com/store/apps/details?id=com.transferya.sentinel';

describe('Validación de Configuración para Despliegue en Vercel', () => {
  const rootDir = process.cwd();
  const vercelJsonPath = resolve(rootDir, 'vercel.json');
  const publicDirPath = resolve(rootDir, 'public');
  const indexHtmlPath = resolve(publicDirPath, 'index.html');
  const healthApiPath = resolve(rootDir, 'api', 'health.ts');

  it('debe existir el archivo vercel.json configurando el outputDirectory hacia public y redirect de /downloads a Google Play', () => {
    expect(existsSync(vercelJsonPath)).toBe(true);
    const vercelConfig = JSON.parse(readFileSync(vercelJsonPath, 'utf-8'));
    expect(vercelConfig.outputDirectory).toBe('public');
    expect(vercelConfig.redirects).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          source: '/downloads/:path*',
          destination: PLAY_STORE_URL,
          permanent: false,
        }),
      ]),
    );
  });

  it('debe existir el directorio public/ con index.html para evitar el error STATIC_BUILD_NO_OUT_DIR', () => {
    expect(existsSync(publicDirPath)).toBe(true);
    expect(existsSync(indexHtmlPath)).toBe(true);

    const htmlContent = readFileSync(indexHtmlPath, 'utf-8');
    expect(htmlContent).toContain('TransferYA');
    expect(htmlContent).toContain('Ingresar a mi Negocio');
    expect(htmlContent).toContain('Nequi');
    expect(htmlContent).toContain('DaviPlata');
    // Validación de distribución oficial en Google Play (sin APKs locales)
    expect(htmlContent).toContain(PLAY_STORE_URL);
    expect(htmlContent).not.toContain('/downloads/transferya-sentinel-');
    expect(htmlContent).not.toContain('.apk"');
    const downloadsDir = resolve(publicDirPath, 'downloads');
    if (existsSync(downloadsDir)) {
      const apkFiles = readdirSync(downloadsDir).filter((f) =>
        f.toLowerCase().endsWith('.apk'),
      );
      expect(apkFiles).toEqual([]);
    }
    // Validación de Onboarding en 3 pasos para comercios nuevos
    expect(htmlContent).toContain('Guía de Inicio Rápido');
    expect(htmlContent).toContain('Descarga la app en el celular donde recibes la plata');
    expect(htmlContent).toContain('Escanear QR');
    expect(htmlContent).toContain('Tus pagos sonarán automáticamente en la caja');
    // Validación Paso D: Modo Pantalla Mostrador (POS) con destello verde y sonido Cha-ching
    expect(htmlContent).toContain('Modo Pantalla Mostrador (POS)');
    expect(htmlContent).toContain('pos-green-flash');
    expect(htmlContent).toContain('pos-screen-burst-flash');
    expect(htmlContent).toContain('Probar Cobro ($ 25.000)');

    // Validación Anuncio en Voz Alta (Caja Parlante / Soundbox) Opción A
    expect(htmlContent).toContain('posVoiceToggleBtn');
    expect(htmlContent).toContain('togglePosVoice');
    expect(htmlContent).toContain('speakPaymentAnnouncement');
    expect(htmlContent).toContain('¡Recibiste');

    // Validación SEO & Open Graph para WhatsApp y Redes Sociales
    expect(htmlContent).toContain('property="og:image"');
    expect(htmlContent).toContain('images/og-share.jpg');
    expect(htmlContent).toContain('property="og:title"');
    expect(htmlContent).toContain('property="og:description"');
    expect(htmlContent).toContain('twitter:card');

    // Validación de existencia de assets de marca generados
    expect(existsSync(resolve(publicDirPath, 'favicon.ico'))).toBe(true);
    expect(existsSync(resolve(publicDirPath, 'images', 'og-share.jpg'))).toBe(true);
    expect(existsSync(resolve(publicDirPath, 'icons', 'icon-192.png'))).toBe(true);
    expect(existsSync(resolve(publicDirPath, 'icons', 'icon-512.png'))).toBe(true);
    expect(existsSync(resolve(publicDirPath, 'icons', 'logo-wordmark.png'))).toBe(true);
  });

  it('debe existir la Serverless Function api/health.ts y responder con estado ONLINE', async () => {
    expect(existsSync(healthApiPath)).toBe(true);

    const healthModule = await import(pathToFileURL(healthApiPath).href);
    const healthHandler = healthModule.default;

    let statusCode = 0;
    const headers: Record<string, string> = {};
    let responseBody = '';

    const mockRes: any = {
      statusCode: 200,
      setHeader: (key: string, value: string) => {
        headers[key] = value;
      },
      end: (data: string) => {
        responseBody = data;
      },
    };

    healthHandler({} as any, mockRes);

    expect(mockRes.statusCode).toBe(200);
    expect(headers['Content-Type']).toBe('application/json');

    const parsed = JSON.parse(responseBody);
    expect(parsed.status).toBe('ONLINE');
    expect(parsed.service).toContain('TransferYA');
    expect(parsed.supportedWallets).toContain('com.nequi.MobileApp');
  });
});
