const MAX_FILE_SIZE_BYTES = 20 * 1024 * 1024; // 20 MB
const MAX_TEXT_CHARS = 250_000; // Prevents browser freeze when paginating huge text files into jsPDF

const ALLOWED_TEXT_TYPES = new Set([
  'text/plain',
  'text/csv',
  'text/markdown',
  'application/json',
]);

const ALLOWED_TEXT_EXTENSIONS = new Set(['txt', 'csv', 'md', 'json', 'log']);
const SUPPORTED_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/bmp']);
const SUPPORTED_IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp']);

function getExtension(name: string): string {
  const idx = name.lastIndexOf('.');
  return idx >= 0 ? name.slice(idx + 1).toLowerCase() : '';
}

function sanitizeBaseName(name: string): string {
  const stripped = name.replace(/\.[^/.]+$/, '').trim();
  const safe = stripped.replace(/[^\w\-. ]+/g, '_').slice(0, 120);
  return safe || 'medical_record';
}

function readFileAsDataURL(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(new Error('Could not read image file.'));
    reader.readAsDataURL(file);
  });
}

function readFileAsText(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(new Error('Could not read text file.'));
    reader.readAsText(file);
  });
}

// Rasterizes WebP/GIF/BMP cleanly onto an offscreen canvas so jsPDF always receives valid JPEG/PNG data.
async function normalizeImageForPdf(file: File): Promise<{ dataUrl: string; format: 'PNG' | 'JPEG'; width: number; height: number }> {
  const rawUrl = await readFileAsDataURL(file);
  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error('Invalid or corrupted image file.'));
    el.src = rawUrl;
  });

  if (file.type === 'image/png' || file.type === 'image/jpeg') {
    return {
      dataUrl: rawUrl,
      format: file.type === 'image/png' ? 'PNG' : 'JPEG',
      width: img.naturalWidth,
      height: img.naturalHeight,
    };
  }

  const canvas = document.createElement('canvas');
  canvas.width = img.naturalWidth;
  canvas.height = img.naturalHeight;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas context unavailable for image conversion.');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(img, 0, 0);

  return {
    dataUrl: canvas.toDataURL('image/jpeg', 0.92),
    format: 'JPEG',
    width: canvas.width,
    height: canvas.height,
  };
}

export const SUPPORTED_UPLOAD_ACCEPT = '.pdf,.png,.jpg,.jpeg,.webp,.gif,.bmp,.txt,.csv,.md,.json';

export const convertToPdf = async (file: File): Promise<File> => {
  if (file.size === 0) {
    throw new Error('The selected file is empty.');
  }
  if (file.size > MAX_FILE_SIZE_BYTES) {
    throw new Error('File exceeds the 20 MB limit.');
  }

  const ext = getExtension(file.name);

  if (file.type === 'application/pdf' || ext === 'pdf') {
    return file.type === 'application/pdf'
      ? file
      : new File([file], `${sanitizeBaseName(file.name)}.pdf`, { type: 'application/pdf' });
  }

  const isImage = SUPPORTED_IMAGE_TYPES.has(file.type) || (!file.type && SUPPORTED_IMAGE_EXTENSIONS.has(ext));
  const isText = ALLOWED_TEXT_TYPES.has(file.type) || ALLOWED_TEXT_EXTENSIONS.has(ext);

  if (!isImage && !isText) {
    throw new Error(
      'Unsupported file format. Please upload a PDF, image (PNG, JPG, WebP, GIF, BMP), or plain text file (TXT, CSV, MD, JSON).'
    );
  }

  // Dynamically load jsPDF only when converting non-PDF images/text so normal dashboard loads stay lightweight.
  const { jsPDF } = await import('jspdf');
  const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const margin = 12;

  try {
    if (isImage) {
      const normalized = await normalizeImageForPdf(file);
      const ratio = normalized.width / normalized.height;
      let w = pageWidth - margin * 2;
      let h = w / ratio;
      if (h > pageHeight - margin * 2) {
        h = pageHeight - margin * 2;
        w = h * ratio;
      }
      const x = (pageWidth - w) / 2;
      const y = (pageHeight - h) / 2;
      doc.addImage(normalized.dataUrl, normalized.format, x, y, w, h, undefined, 'FAST');
    } else {
      const text = await readFileAsText(file);
      if (text.includes('\u0000')) {
        throw new Error('Binary content detected in text file.');
      }
      if (text.length > MAX_TEXT_CHARS) {
        throw new Error('Text file is too large to convert (max 250,000 characters). Please upload it as a PDF.');
      }
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(10);
      const lines = doc.splitTextToSize(text, pageWidth - margin * 2);
      const lineHeight = 5.5;
      let y = margin + 4;
      for (const line of lines) {
        if (y > pageHeight - margin) {
          doc.addPage();
          y = margin + 4;
        }
        doc.text(String(line), margin, y);
        y += lineHeight;
      }
    }

    const pdfBlob = doc.output('blob');
    const newName = `${sanitizeBaseName(file.name)}.pdf`;
    return new File([pdfBlob], newName, { type: 'application/pdf' });
  } catch (e: any) {
    console.error('PDF Conversion Failed:', e);
    throw new Error(e?.message || 'Could not convert file to PDF.');
  }
};
