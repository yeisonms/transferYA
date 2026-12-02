export type AssistedOnboardingDevice = 'android' | 'iphone' | 'gmail_pc';
export type AssistedRemoteMethod = 'whatsapp_screen' | 'remote_control';

export interface AssistedSetupMessageInput {
  merchantName?: string;
  merchantId?: string;
  planName?: string;
  device: AssistedOnboardingDevice;
  method: AssistedRemoteMethod;
  supportWhatsappDigits?: string;
}

export interface RemoteToolRecommendation {
  title: string;
  subtitle: string;
  url?: string;
  urlLabel?: string;
  supportsControl: boolean;
}

/**
 * URL oficial del Atajo Maestro de TransferYA publicado en iCloud.
 * Cuando se publique desde un iPhone (https://www.icloud.com/shortcuts/<id>),
 * pegarla aquí y en `IOS_SHORTCUT_ICLOUD_URL` dentro de `public/index.html`
 * para habilitar la instalación en 1 clic con Import Question.
 */
export const DEFAULT_IOS_SHORTCUT_ICLOUD_URL = '';

export const MURSAT_SUPPORT_WHATSAPP_DIGITS = '573144886484';

const DEVICE_LABELS: Record<AssistedOnboardingDevice, string> = {
  android: 'Android (App Centinela + QR)',
  iphone: 'iPhone (Atajos SMS + Respaldo Gmail)',
  gmail_pc: 'Correo Gmail en PC (Filtro .xml)',
};

const METHOD_LABELS: Record<AssistedRemoteMethod, string> = {
  whatsapp_screen: 'Videollamada WhatsApp (Compartir pantalla sin instalar nada)',
  remote_control: 'Asistencia remota directa (RustDesk / Chrome Remote Desktop)',
};

/**
 * Valida que una URL corresponda a un enlace real de Atajos de iCloud.
 */
export function isValidIosShortcutIcloudUrl(url?: string): boolean {
  if (!url) return false;
  return /^https:\/\/(www\.)?icloud\.com\/shortcuts\/[a-zA-Z0-9]{16,64}\/?$/i.test(
    url.trim(),
  );
}

/**
 * Devuelve la herramienta remota más segura y sin fricción según el equipo del comerciante.
 */
export function getRecommendedRemoteTool(
  device: AssistedOnboardingDevice,
): RemoteToolRecommendation {
  if (device === 'iphone') {
    return {
      title: 'WhatsApp Compartir Pantalla (Solo visualización)',
      subtitle:
        'Por seguridad de Apple, en iPhone ninguna app controla la pantalla. Te guiamos en vivo mientras compartes pantalla en WhatsApp.',
      supportsControl: false,
    };
  }

  if (device === 'gmail_pc') {
    return {
      title: 'Chrome Remote Desktop (Google)',
      subtitle:
        '100% gratis, oficial de Google y sin instalaciones complejas. Ideal para importar tu filtro Gmail (.xml) en 2 minutos.',
      url: 'https://remotedesktop.google.com/support',
      urlLabel: 'Abrir Chrome Remote Desktop ↗',
      supportsControl: true,
    };
  }

  return {
    title: 'RustDesk (Control remoto Android gratuito)',
    subtitle:
      'Si prefieres que configuremos Centinela por ti, RustDesk es código abierto y permite asistencia temporal con tu autorización.',
    url: 'https://rustdesk.com/download',
    urlLabel: 'Descargar RustDesk ↗',
    supportsControl: true,
  };
}

/**
 * Construye el texto y enlace `wa.me` pre-llenado para solicitar
 * una sesión de instalación asistida remota de 10 minutos con MurSat Solutions.
 */
export function buildAssistedSetupWhatsappLink(
  input: AssistedSetupMessageInput,
): { text: string; url: string } {
  const digits = (
    input.supportWhatsappDigits || MURSAT_SUPPORT_WHATSAPP_DIGITS
  ).replace(/\D/g, '');
  const merchantLabel = input.merchantName?.trim() || 'Mi comercio';
  const shortId = input.merchantId?.trim()
    ? input.merchantId.trim().slice(0, 8)
    : 'Sin ID';
  const planLabel = input.planName?.trim() || 'Prueba / Emprendedor';
  const deviceLabel = DEVICE_LABELS[input.device] || DEVICE_LABELS.android;
  const methodLabel =
    input.device === 'iphone'
      ? METHOD_LABELS.whatsapp_screen
      : METHOD_LABELS[input.method] || METHOD_LABELS.whatsapp_screen;

  const text = [
    'Hola MurSat Solutions 👋, quiero solicitar la instalación asistida gratis de TransferYA (10 min).',
    `• Comercio: ${merchantLabel} (ID: ${shortId})`,
    `• Equipo a configurar: ${deviceLabel}`,
    `• Preferencia de sesión: ${methodLabel}`,
    `• Plan actual: ${planLabel}`,
  ].join('\n');

  return {
    text,
    url: `https://wa.me/${digits}?text=${encodeURIComponent(text)}`,
  };
}
