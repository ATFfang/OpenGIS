import { shouldHandleLayer } from './layerDataRegistry';
import { readMapFile } from './readMapFile';

const supportedExtensions = new Set(['.geojson', '.json', '.csv', '.tsv', '.kml']);
type FileBridge = Partial<NonNullable<Window['electronAPI']>>;

export function canRestoreVectorFile(filePath?: string): filePath is string {
  return Boolean(filePath && supportedExtensions.has(getExtensionLower(filePath)));
}

export async function getFileInfo(
  api: FileBridge | undefined,
  filePath: string,
): Promise<{ size?: number }> {
  if (!api?.getFileInfo) return {};
  try {
    const result = await api.getFileInfo(filePath);
    const size = result?.success && typeof result.info?.size === 'number'
      ? result.info.size
      : undefined;
    return { size };
  } catch {
    return {};
  }
}

export async function readTextFileForMapLayer(
  api: FileBridge | undefined,
  filePath: string,
  sizeBytes?: number,
): Promise<{ text: string; sourceFile?: File }> {
  if (!api?.readFile) throw new Error('File access requires Electron');
  if (shouldHandleLayer(sizeBytes) && api.readFileChunk) {
    const sourceFile = await readMapFile(filePath, basenameWithoutExt(filePath));
    return {
      text: await sourceFile.text(),
      sourceFile: /\.(geojson|json)$/i.test(filePath) ? sourceFile : undefined,
    };
  }
  if (shouldHandleLayer(sizeBytes) && api.readFileAsBuffer) {
    const result = await api.readFileAsBuffer(filePath);
    if (!result?.success || !result.buffer) {
      throw new Error(result?.error || 'readFileAsBuffer returned no buffer');
    }
    return { text: new TextDecoder('utf-8').decode(result.buffer) };
  }

  const result = await api.readFile(filePath);
  if (!result?.success || typeof result.content !== 'string') {
    throw new Error(result?.error || 'readFile returned no content');
  }
  return { text: result.content };
}

/** 从路径里拿小写扩展名（含点），没扩展名返回空串。 */
export function getExtensionLower(filePath: string): string {
  const base = filePath.split(/[\\/]/).pop() ?? '';
  const i = base.lastIndexOf('.');
  return i >= 0 ? base.slice(i).toLowerCase() : '';
}

/** 从路径里拿不带扩展名的文件名，作为默认 displayName。 */
export function basenameWithoutExt(filePath: string): string {
  const base = filePath.split(/[\\/]/).pop() ?? 'layer';
  const i = base.lastIndexOf('.');
  return i > 0 ? base.slice(0, i) : base;
}
