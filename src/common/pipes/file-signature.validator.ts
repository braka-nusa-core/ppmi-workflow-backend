import { FileValidator } from '@nestjs/common';

/**
 * Checks an upload by its first bytes instead of trusting the mimetype the
 * client sent. Nest's FileTypeValidator does the same through the file-type
 * package, but it loads that package with `eval('import(...)')`, which the
 * Vercel build cannot trace: the package is left out of the deployment and
 * every upload is rejected. This validator needs no extra package.
 *
 * A file passes when its declared mimetype matches `fileType` and its bytes
 * match a signature that may carry that mimetype.
 */
type Signature = {
  matches: (buffer: Buffer) => boolean;
  mimetypes: RegExp;
};

const startsWith = (buffer: Buffer, bytes: number[], offset = 0) =>
  buffer.length >= offset + bytes.length &&
  bytes.every((byte, index) => buffer[offset + index] === byte);

const ascii = (text: string) => [...text].map((char) => char.charCodeAt(0));

const isoBrand = (buffer: Buffer, brands: string[]) =>
  startsWith(buffer, ascii('ftyp'), 4) &&
  brands.includes(buffer.subarray(8, 12).toString('latin1'));

const SIGNATURES: Signature[] = [
  {
    matches: (b) => startsWith(b, ascii('%PDF-')),
    mimetypes: /^application\/pdf$/,
  },
  {
    matches: (b) =>
      startsWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    mimetypes: /^image\/png$/,
  },
  {
    matches: (b) => startsWith(b, [0xff, 0xd8, 0xff]),
    mimetypes: /^image\/(jpeg|jpg|pjpeg)$/,
  },
  {
    matches: (b) =>
      startsWith(b, ascii('GIF87a')) || startsWith(b, ascii('GIF89a')),
    mimetypes: /^image\/gif$/,
  },
  {
    matches: (b) =>
      startsWith(b, ascii('RIFF')) && startsWith(b, ascii('WEBP'), 8),
    mimetypes: /^image\/webp$/,
  },
  {
    matches: (b) => startsWith(b, ascii('BM')),
    mimetypes: /^image\/(bmp|x-bmp|x-ms-bmp)$/,
  },
  {
    matches: (b) =>
      startsWith(b, [0x49, 0x49, 0x2a, 0x00]) ||
      startsWith(b, [0x4d, 0x4d, 0x00, 0x2a]),
    mimetypes: /^image\/tiff$/,
  },
  {
    matches: (b) =>
      isoBrand(b, ['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1']),
    mimetypes: /^image\/(heic|heif)$/,
  },
  {
    matches: (b) => isoBrand(b, ['avif', 'avis']),
    mimetypes: /^image\/avif$/,
  },
  {
    // .docx, .xlsx and .pptx are ZIP archives.
    matches: (b) => startsWith(b, [0x50, 0x4b, 0x03, 0x04]),
    mimetypes: /^application\/vnd\.openxmlformats-officedocument\..+$/,
  },
  {
    // .doc, .xls and .ppt are OLE compound files.
    matches: (b) =>
      startsWith(b, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),
    mimetypes: /^application\/vnd\.ms-.+$/,
  },
];

export type FileSignatureValidatorOptions = { fileType: RegExp };

type UploadedFile = { mimetype: string; size: number; buffer?: Buffer };

export class FileSignatureValidator extends FileValidator<FileSignatureValidatorOptions> {
  isValid(
    file?: UploadedFile | UploadedFile[] | Record<string, UploadedFile[]>,
  ): boolean {
    if (!file || Array.isArray(file) || !('mimetype' in file)) return false;
    const mimetype = (file.mimetype as string | undefined)?.toLowerCase();
    const buffer = file.buffer as Buffer | undefined;
    if (!mimetype || !buffer?.length) return false;
    if (!this.validationOptions.fileType.test(mimetype)) return false;

    return SIGNATURES.some(
      (signature) =>
        signature.mimetypes.test(mimetype) && signature.matches(buffer),
    );
  }

  buildErrorMessage(file?: { mimetype?: string }): string {
    const expected = this.validationOptions.fileType;
    if (file?.mimetype) {
      return `Validation failed (current file type is ${file.mimetype}, expected type is ${expected}, and the file content must match it)`;
    }
    return `Validation failed (expected type is ${expected})`;
  }
}
