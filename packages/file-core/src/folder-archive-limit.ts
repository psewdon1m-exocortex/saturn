export class FolderArchiveLimitError extends Error {
  constructor(limit: "item" | "size") {
    super(`Folder archive exceeds the configured ${limit} limit`);
  }
}
