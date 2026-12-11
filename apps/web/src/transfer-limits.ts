import { formatBytes } from "./format.js";

export interface TransferLimits {
  readonly maxFiles: number;
  readonly maxBytes: number;
}

export function uploadSelectionLimit(limits: TransferLimits, itemCount: number, files: Iterable<Pick<File, "size">>): string | undefined {
  if (itemCount > limits.maxFiles) return `This upload exceeds the limit of ${limits.maxFiles.toLocaleString()} items.`;
  let bytes = 0;
  for (const file of files) {
    bytes += file.size;
    if (bytes > limits.maxBytes) return `This upload exceeds the total size limit of ${formatBytes(limits.maxBytes)}.`;
  }
}
