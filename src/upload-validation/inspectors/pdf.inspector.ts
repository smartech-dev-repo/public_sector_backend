import { inflateSync } from 'zlib';
import { InspectionFailure } from './inspection-failure';

/**
 * PDF features that run code, open other programs, carry other files or send data. None of them
 * has a place in a KYC document, proof or CV, so a PDF containing any of them is refused.
 */
const DANGEROUS_NAMES = [
  'JavaScript',
  'JS',
  'Launch',
  'EmbeddedFile',
  'EmbeddedFiles',
  'RichMedia',
  'XFA',
  'SubmitForm',
  'ImportData',
  'GoToE',
];
const DANGEROUS = new RegExp(
  `/(?:${DANGEROUS_NAMES.join('|')})(?=[\\s/<>\\[\\]()%{}]|$)`,
);

/** Upper bound on decompressed stream data scanned per file, so a compression bomb can't exhaust memory. */
const MAX_INFLATED_BYTES = 100 * 1024 * 1024;

const UNREADABLE =
  "The PDF couldn't be read. It may be damaged or incomplete; export it again.";
const DANGEROUS_MESSAGE =
  'This PDF contains scripts, attachments or interactive content, which are not accepted. Print or export it to a new PDF and upload that.';

/**
 * PDF names may hide letters as #xx hex escapes ("/J#61vaScript" is "/JavaScript"). Decode them in
 * names only, so the scan sees what a PDF reader would.
 */
const decodeNames = (text: string) =>
  text.replace(/\/[^\s/<>[\]()%{}]+/g, (name) =>
    name.replace(/#([0-9a-fA-F]{2})/g, (_, hex: string) =>
      String.fromCharCode(parseInt(hex, 16)),
    ),
  );

/** Where a stream's data starts and ends, and the dictionary in front of it. */
interface PdfStream {
  dictionary: string;
  bodyStart: number;
  bodyEnd: number;
}

/** The streams in the file, in order. */
function findStreams(text: string): PdfStream[] {
  const streams: PdfStream[] = [];
  const streamStart = /stream\r?\n/g;
  let match: RegExpExecArray | null;
  while ((match = streamStart.exec(text)) !== null) {
    // "endstream" also ends in "stream": skip it, it closes a stream rather than opening one.
    if (text.startsWith('end', match.index - 3)) continue;
    const bodyStart = match.index + match[0].length;
    const bodyEnd = text.indexOf('endstream', bodyStart);
    if (bodyEnd === -1) break;
    // The stream's dictionary sits between the object header ("12 0 obj") and "stream".
    const header = text.lastIndexOf(' obj', match.index);
    streams.push({
      dictionary: text.slice(header === -1 ? Math.max(0, match.index - 4096) : header, match.index),
      bodyStart,
      bodyEnd,
    });
    streamStart.lastIndex = bodyEnd + 'endstream'.length;
  }
  return streams;
}

/**
 * Structure checks plus a scan for dangerous content.
 *
 * Actions, attachments and forms are declared in dictionaries, which sit either between streams or
 * inside compressed object streams (/Type /ObjStm). Only those are scanned. Image, font and page
 * content streams are skipped: they hold binary data where a short name such as "/JS " turns up by
 * chance (about 1 scanned 5 MB document in 55), which refused ordinary scans as dangerous.
 */
export function inspectPdf(buffer: Buffer): void {
  const tail = buffer
    .subarray(Math.max(0, buffer.length - 2048))
    .toString('latin1');
  if (!tail.includes('%%EOF') || !tail.includes('startxref')) {
    throw new InspectionFailure('undecodable', UNREADABLE);
  }

  const text = buffer.toString('latin1');
  const streams = findStreams(text);

  // Everything outside stream data: the objects, their dictionaries, the trailer.
  let structure = '';
  let from = 0;
  for (const stream of streams) {
    structure += text.slice(from, stream.bodyStart);
    from = stream.bodyEnd;
  }
  structure = decodeNames(structure + text.slice(from));

  if (/\/Encrypt(?=[\s/<>[\]()%{}]|$)/.test(structure)) {
    throw new InspectionFailure(
      'undecodable',
      'Password-protected PDFs are not accepted. Remove the password and upload it again.',
    );
  }
  if (DANGEROUS.test(structure)) {
    throw new InspectionFailure('dangerous-content', DANGEROUS_MESSAGE);
  }

  // Objects packed into compressed object streams don't appear in the raw bytes: inflate those
  // streams and scan them too.
  let inflatedTotal = 0;
  for (const stream of streams) {
    if (!/\/Type\s*\/ObjStm(?![A-Za-z0-9])/.test(decodeNames(stream.dictionary))) continue;

    let inflated: Buffer;
    try {
      inflated = inflateSync(buffer.subarray(stream.bodyStart, stream.bodyEnd), {
        maxOutputLength: MAX_INFLATED_BYTES - inflatedTotal + 1,
      });
    } catch (error) {
      if (
        error instanceof RangeError ||
        (error as NodeJS.ErrnoException)?.code === 'ERR_BUFFER_TOO_LARGE'
      ) {
        throw new InspectionFailure('dangerous-content', DANGEROUS_MESSAGE);
      }
      continue; // Not Flate-compressed (another filter): nothing we can scan.
    }
    inflatedTotal += inflated.length;
    if (inflatedTotal > MAX_INFLATED_BYTES) {
      throw new InspectionFailure('dangerous-content', DANGEROUS_MESSAGE);
    }
    if (DANGEROUS.test(decodeNames(inflated.toString('latin1')))) {
      throw new InspectionFailure('dangerous-content', DANGEROUS_MESSAGE);
    }
  }
}
