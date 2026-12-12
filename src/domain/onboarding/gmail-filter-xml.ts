export interface GmailFilterXmlOptions {
  /** Dirección exclusiva de reenvío del comercio (ej. pago+abc123@transferya.app) */
  forwardToEmail: string;
  /** Nombre del comercio (opcional, usado para metadatos y nombre del archivo) */
  merchantName?: string;
  /** Etiqueta opcional a aplicar en Gmail (por defecto sin etiqueta adicional) */
  gmailLabel?: string;
  /** Fecha ISO opcional para pruebas deterministas */
  updatedAtIso?: string;
  /** Consulta personalizada en el campo `from` (opcional) */
  fromQuery?: string;
  /** Consulta opcional de exclusión (`doesNotHaveTheWord`) para filtrar egresos sin perder ingresos reales */
  excludeQuery?: string;
}

/**
 * Dominios oficiales de comprobantes bancarios soportados por el parser de TransferYA
 * (Nequi / Bre-B y Bancolombia).
 */
export const GMAIL_PAYMENT_SENDERS_QUERY =
  '(nequi.com OR nequi.com.co OR notificacionesbancolombia.com OR bancolombia.com.co)';

/**
 * Exclusión segura para el filtro XML de Gmail: descarta solo verbos inequívocos de salida
 * de dinero en segunda persona sin usar `hasTheWord` ni `factura`, garantizando que no se
 * pierda ningún comprobante de ingreso real si Nequi o Bancolombia cambian sus textos.
 */
export const GMAIL_PAYMENT_EXCLUDE_QUERY =
  'pagaste OR compraste OR enviaste OR transferiste OR retiraste';

export const GMAIL_SETTINGS_URLS = {
  forwarding: 'https://mail.google.com/mail/#settings/general',
  filters: 'https://mail.google.com/mail/#settings/filters',
} as const;

const EMAIL_REGEX = /^[^\s@<>'"]+@[^\s@<>'"]+\.[^\s@<>'"]+$/;

/**
 * Escapa caracteres reservados en valores de atributos y texto XML.
 */
export function escapeXmlValue(raw: string): string {
  return String(raw)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Valida que la dirección de reenvío entrante tenga formato de correo válido
 * y no sea un texto placeholder del UI ("Cargando correo...").
 */
export function isValidForwardingEmail(email: string): boolean {
  const clean = String(email || '').trim();
  return EMAIL_REGEX.test(clean);
}

/**
 * Construye un nombre de archivo seguro para descargar el filtro XML en el navegador.
 */
export function buildGmailFilterFilename(merchantName?: string): string {
  const slug = String(merchantName || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);

  return slug
    ? `filtro-gmail-transferya-${slug}.xml`
    : 'filtro-gmail-transferya.xml';
}

/**
 * Genera un archivo XML compatible con el importador oficial de filtros de Gmail
 * (Configuración → Filtros y direcciones bloqueadas → Importar filtros).
 *
 * El filtro reenvía únicamente correos provenientes de dominios oficiales de
 * Nequi y Bancolombia hacia la dirección exclusiva de TransferYA del comercio,
 * preservando el 100% de privacidad de los demás correos personales.
 */
export function buildGmailFilterXml(options: GmailFilterXmlOptions): string {
  const forwardTo = String(options.forwardToEmail || '').trim();
  if (!isValidForwardingEmail(forwardTo)) {
    throw new Error(
      'Dirección de reenvío inválida para generar el filtro XML de Gmail.',
    );
  }

  const updatedIso =
    options.updatedAtIso || new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const fromQuery = (options.fromQuery || GMAIL_PAYMENT_SENDERS_QUERY).trim();
  const excludeQuery =
    options.excludeQuery !== undefined
      ? options.excludeQuery.trim()
      : GMAIL_PAYMENT_EXCLUDE_QUERY;
  const label = options.gmailLabel ? options.gmailLabel.trim() : '';
  const filterId = `transferya-${updatedIso.replace(/[^0-9]/g, '') || '1'}`;

  const properties: Array<{ name: string; value: string }> = [
    { name: 'from', value: fromQuery },
  ];

  if (excludeQuery) {
    properties.push({ name: 'doesNotHaveTheWord', value: excludeQuery });
  }

  properties.push({ name: 'forwardTo', value: forwardTo });

  if (label) {
    properties.push({ name: 'label', value: label });
  }

  properties.push(
    { name: 'sizeOperator', value: 's_sl' },
    { name: 'sizeUnit', value: 's_smb' },
  );

  const propsXml = properties
    .map(
      (prop) =>
        `\t\t<apps:property name='${escapeXmlValue(prop.name)}' value='${escapeXmlValue(prop.value)}'/>`,
    )
    .join('\n');

  const authorName = options.merchantName?.trim()
    ? `TransferYA (${options.merchantName.trim()})`
    : 'TransferYA';

  return [
    `<?xml version='1.0' encoding='UTF-8'?>`,
    `<feed xmlns='http://www.w3.org/2005/Atom' xmlns:apps='http://schemas.google.com/apps/2006'>`,
    `\t<title>Mail Filters</title>`,
    `\t<id>tag:mail.google.com,2008:filters:${escapeXmlValue(filterId)}</id>`,
    `\t<updated>${escapeXmlValue(updatedIso)}</updated>`,
    `\t<author>`,
    `\t\t<name>${escapeXmlValue(authorName)}</name>`,
    `\t\t<email>${escapeXmlValue(forwardTo)}</email>`,
    `\t</author>`,
    `\t<entry>`,
    `\t\t<category term='filter'></category>`,
    `\t\t<title>Mail Filter</title>`,
    `\t\t<id>tag:mail.google.com,2008:filter:${escapeXmlValue(filterId)}</id>`,
    `\t\t<updated>${escapeXmlValue(updatedIso)}</updated>`,
    `\t\t<content></content>`,
    propsXml,
    `\t</entry>`,
    `</feed>`,
    '',
  ].join('\n');
}
