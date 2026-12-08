export interface ImageAttachment {
  id: string;
  name: string;
  path: string;
  url: string;
}

export const ACCEPTED_IMAGE_INPUT =
  'image/png,image/jpeg,image/gif,image/webp,image/bmp,image/avif';

const SUPPORTED_IMAGE_MIME_RE = /^image\/(png|jpe?g|gif|webp|bmp|avif)$/i;
const SUPPORTED_IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|bmp|avif)$/i;
const UPLOAD_PATH_RE =
  /(?:^|[/\\])uploads[/\\](img_[a-zA-Z0-9_-]+\.(?:png|jpe?g|gif|webp|bmp|avif))$/i;
const IMAGE_LINE_RE = /^!\[([^\]]*)\]\(([^)\r\n]+)\)$/;
const ANY_MARKDOWN_IMAGE_RE = /!\[[^\]]*\]\([^)\r\n]+\)/g;

export function sanitizeImageAlt(name: string): string {
  const cleaned = name
    .replace(/[\r\n]+/g, ' ')
    .replace(/[\[\]]/g, '')
    .trim();
  return cleaned || 'image';
}

export function extractUploadFilename(filePath: string): string | null {
  const trimmed = filePath.trim();
  const match = UPLOAD_PATH_RE.exec(trimmed);
  return match ? match[1] : null;
}

export function buildUploadPreviewUrl(filename: string): string {
  return `/api/uploads/${encodeURIComponent(filename)}`;
}

export function parseTextWithImages(value: string): {
  text: string;
  images: ImageAttachment[];
} {
  if (!value) {
    return { text: '', images: [] };
  }

  const lines = value.split('\n');
  const images: ImageAttachment[] = [];
  let idx = lines.length - 1;

  while (idx >= 0) {
    const line = lines[idx];
    const match = IMAGE_LINE_RE.exec(line);
    if (!match) {
      break;
    }
    const rawPath = match[2].trim();
    const filename = extractUploadFilename(rawPath);
    if (!filename) {
      break;
    }
    images.unshift({
      id: filename,
      name: match[1] || filename,
      path: rawPath,
      url: buildUploadPreviewUrl(filename),
    });
    idx -= 1;
  }

  if (images.length === 0) {
    return { text: value, images: [] };
  }

  const remaining = lines.slice(0, idx + 1);
  if (remaining.length === 0) {
    return { text: '', images };
  }

  // Strip the single blank-line separator inserted by composeTextWithImages
  if (remaining[remaining.length - 1] === '') {
    remaining.pop();
  }

  return {
    text: remaining.join('\n'),
    images,
  };
}

export function composeTextWithImages(
  text: string,
  images: ImageAttachment[]
): string {
  if (images.length === 0) {
    return text;
  }
  const block = images
    .map((img) => `![${sanitizeImageAlt(img.name)}](${img.path})`)
    .join('\n');
  return text.length > 0 ? `${text}\n\n${block}` : block;
}

export function insertTokenIntoTextWithImages(
  value: string,
  token: string
): string {
  const { text, images } = parseTextWithImages(value);
  if (!text.trim()) {
    return composeTextWithImages(token, images);
  }
  if (text.includes(token)) {
    return value;
  }
  const nextText = `${text}${text.endsWith(' ') ? '' : ' '}${token}`;
  return composeTextWithImages(nextText, images);
}

export function summarizeTextWithImages(value: string): string {
  const { text, images } = parseTextWithImages(value);
  const inlineMatches = text.match(ANY_MARKDOWN_IMAGE_RE);
  const totalImages = images.length + (inlineMatches ? inlineMatches.length : 0);
  const cleanText = text
    .replace(ANY_MARKDOWN_IMAGE_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (totalImages === 0) {
    return cleanText;
  }
  const imageLabel = totalImages === 1 ? '1 张图片' : `${totalImages} 张图片`;
  return cleanText ? `${cleanText} · ${imageLabel}` : imageLabel;
}

export function isSupportedImageFile(file: Pick<File, 'type' | 'name'>): boolean {
  const mime = (file.type || '').toLowerCase().split(';')[0].trim();
  if (mime) {
    return SUPPORTED_IMAGE_MIME_RE.test(mime);
  }
  return SUPPORTED_IMAGE_EXT_RE.test(file.name || '');
}

export function extractImageFilesFromDataTransfer(
  dataTransfer: DataTransfer | null
): File[] {
  if (!dataTransfer) return [];

  const result: File[] = [];
  if (dataTransfer.items && dataTransfer.items.length > 0) {
    for (let i = 0; i < dataTransfer.items.length; i += 1) {
      const item = dataTransfer.items[i];
      if (item.kind !== 'file') continue;
      const file = item.getAsFile();
      if (file && isSupportedImageFile(file)) {
        result.push(file);
      }
    }
  }

  if (result.length === 0 && dataTransfer.files && dataTransfer.files.length > 0) {
    for (let i = 0; i < dataTransfer.files.length; i += 1) {
      const file = dataTransfer.files[i];
      if (file && isSupportedImageFile(file)) {
        result.push(file);
      }
    }
  }

  return result;
}
