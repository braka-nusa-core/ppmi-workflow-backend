import { describe, expect, it } from 'vitest';
import { FileSignatureValidator } from './file-signature.validator';

const PDF_OR_IMAGE = /^(application\/pdf|image\/.+)$/;
const DOCUMENTS =
  /^(application\/pdf|image\/.+|application\/vnd\.openxmlformats-officedocument\..+|application\/vnd\.ms-.+)$/;

const file = (mimetype: string, bytes: number[] | string) => {
  const buffer =
    typeof bytes === 'string'
      ? Buffer.from(bytes, 'latin1')
      : Buffer.from(bytes);
  return { mimetype, size: buffer.length, buffer };
};

const TINY_PDF =
  '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[]/Count 0>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n';
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d];
const JPEG = [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46];
const WEBP = 'RIFF\x24\x00\x00\x00WEBPVP8 ';
const HEIC = '\x00\x00\x00\x18ftypheic\x00\x00\x00\x00';
const ZIP = [0x50, 0x4b, 0x03, 0x04, 0x14, 0x00];
const OLE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0x00];

describe('FileSignatureValidator', () => {
  const pdfOrImage = new FileSignatureValidator({ fileType: PDF_OR_IMAGE });
  const documents = new FileSignatureValidator({ fileType: DOCUMENTS });

  it('accepts a small one page PDF', () => {
    expect(pdfOrImage.isValid(file('application/pdf', TINY_PDF))).toBe(true);
  });

  it.each([
    ['image/png', PNG],
    ['image/jpeg', JPEG],
    ['image/jpg', JPEG],
    ['image/gif', 'GIF89a\x01\x00'],
    ['image/webp', WEBP],
    ['image/heic', HEIC],
  ])('accepts a real %s', (mimetype, bytes) => {
    expect(pdfOrImage.isValid(file(mimetype, bytes))).toBe(true);
  });

  it('accepts Office files where the rule allows them', () => {
    const docx =
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    expect(documents.isValid(file(docx, ZIP))).toBe(true);
    expect(documents.isValid(file('application/vnd.ms-excel', OLE))).toBe(true);
  });

  it('rejects text sent as a PDF', () => {
    expect(
      pdfOrImage.isValid(file('application/pdf', 'just some text, not a pdf')),
    ).toBe(false);
  });

  it('rejects an executable sent as an image', () => {
    expect(pdfOrImage.isValid(file('image/png', 'MZ\x90\x00\x03\x00'))).toBe(
      false,
    );
  });

  it('rejects a file whose bytes belong to a different type', () => {
    expect(pdfOrImage.isValid(file('application/pdf', PNG))).toBe(false);
    expect(pdfOrImage.isValid(file('image/png', TINY_PDF))).toBe(false);
  });

  it('rejects a type the rule does not allow, even with matching bytes', () => {
    const docx =
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    expect(pdfOrImage.isValid(file(docx, ZIP))).toBe(false);
  });

  it('rejects a missing file, an empty buffer and a file list', () => {
    expect(pdfOrImage.isValid(undefined)).toBe(false);
    expect(pdfOrImage.isValid(file('application/pdf', []))).toBe(false);
    expect(pdfOrImage.isValid([file('application/pdf', TINY_PDF)])).toBe(false);
  });

  it('names the declared and expected types in the error', () => {
    expect(
      pdfOrImage.buildErrorMessage(file('application/pdf', 'x')),
    ).toContain('current file type is application/pdf');
  });
});
