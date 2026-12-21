/**
 * Detection of DRM and copy protection. The server never decrypts and never removes protection;
 * protected files are rejected with an explanation.
 */

export class DrmError extends Error {
  constructor(detail: string) {
    super(
      `The file has DRM or copy protection (${detail}), and the server does not remove such protection. ` +
        'Buy the book or article DRM-free or watermarked (so-called "social DRM"), or use an open version.',
    );
    this.name = 'DrmError';
  }
}

/** Result of checking a PDF's encryption dictionary. */
export interface PdfEncryption {
  encrypted: boolean;
  filter?: string;
  /** Permission bits (/P), if they could be read. */
  permissions?: number;
}

/**
 * Reads the /Encrypt dictionary without parsing the whole PDF. The encryption dictionary is always unencrypted and
 * is not in object streams, so a text search in the file is enough.
 */
export function inspectPdfEncryption(data: Buffer): PdfEncryption {
  const text = data.toString('latin1');
  const ref = /\/Encrypt\s+(\d+)\s+(\d+)\s+R/.exec(text);
  let dict: string | undefined;
  if (ref) {
    const obj = new RegExp(`(?:^|[^0-9])${ref[1]}\\s+${ref[2]}\\s+obj([\\s\\S]*?)endobj`).exec(text);
    dict = obj?.[1];
  } else {
    // Direct dictionary: /Encrypt << … >>
    const direct = /\/Encrypt\s*<<([\s\S]*?)>>/.exec(text);
    dict = direct?.[1];
    if (!direct) return { encrypted: false };
  }
  if (!dict) return { encrypted: true };
  const filter = /\/Filter\s*\/([A-Za-z0-9_.#-]+)/.exec(dict)?.[1];
  const p = /\/P\s+(-?\d+)/.exec(dict)?.[1];
  return { encrypted: true, filter, permissions: p !== undefined ? Number(p) | 0 : undefined };
}

/** Bit 5 (value 16) in /P: copy or extract text and graphics. */
const PERMIT_EXTRACT = 1 << 4;

/** Throws `DrmError` if the PDF has DRM or does not allow text extraction. Ordinary password-less encryption is let through. */
export function assertPdfNotDrm(data: Buffer): void {
  if (data.subarray(0, 5).toString('latin1') !== '%PDF-') return;
  const enc = inspectPdfEncryption(data);
  if (!enc.encrypted) return;
  if (enc.filter && enc.filter !== 'Standard')
    throw new DrmError(`PDF encrypted with the security handler "${enc.filter}"`);
  if (enc.permissions !== undefined && (enc.permissions & PERMIT_EXTRACT) === 0)
    throw new DrmError('The PDF is encrypted and does not allow text extraction');
}

/** Algorithms in META-INF/encryption.xml that only obfuscate fonts. That is not DRM. */
export const FONT_OBFUSCATION_ALGORITHMS = new Set([
  'http://www.idpf.org/2008/embedding',
  'http://ns.adobe.com/pdf/enc#RC',
]);
