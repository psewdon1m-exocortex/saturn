import { PlutoPipelineCard } from "./pluto-pipeline-card.js";
import { runUploadQueue, type UploadQueueState } from "./upload-queue.js";
import { uploadSelectionLimit, type TransferLimits } from "./transfer-limits.js";
import { formatBytes } from "./format.js";
import { DropRecoveryAccessHint, UploadRecoveryPanel } from "./upload-recovery-panel.js";
import { UploadTreePanel } from "./upload-tree-panel.js";
import { hydrateUploadRecovery } from "./upload-recovery-durable.js";
import { DropUploadJobs, type DropUploadJob } from "./drop-upload-jobs.js";
import { useShareChildrenPage } from "./use-share-children-page.js";
import { useOwnerChildrenPage } from "./use-owner-children-page.js";
import "./owner-folder-page.css";
import { displayOpaqueKey, editOpaqueKey, pasteOpaqueKey, OpaqueKeyInput } from "./opaque-key-input.js";
import { ServiceLogsPanel } from "./ServiceLogsPanel";
import { StorageAnalysisPanel } from "./storage-analysis-panel.js";
import { DocumentationPage } from "./documentation-page.js";
import { StorageNewGrid } from "./storage-new-grid.js";
import { StorageNewShareDetails } from "./storage-new-share-details.js";
import { StorageNewNavigation, type StorageHistoryNavigation } from "./storage-new-navigation.js";
import { openAgentInitialization, confirmAgentAction, type InitializationJob } from "./agent-initialize.js";
import { BackupPolicyPanel } from "./service-agents";
import { updateCookieHeaders } from "./update-overlay.js";
import { request as agentRequest } from "./api";
const policyHeaders = () => updateCookieHeaders(["vault_csrf_dev", "__Host-vault_csrf"], "X-Vault-CSRF");
import { openSaturnUpdates } from "./update-flow.js";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type DragEvent, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode, type SyntheticEvent } from "react";
import DOMPurify from "dompurify";
import { marked } from "marked";
import pdfWorkerUrl from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?url";
import saturnLogo from "./assets/saturn-logo.png";
import type { PDFDocumentLoadingTask, PDFDocumentProxy, RenderTask } from "pdfjs-dist";
import { ApiError, api, downloadRecoverySnapshot, downloadUrl, dropApi, folderDownloadUrl, forgetRecoverableOwnerUpload, publicShareApi, recoverableOwnerUpload, resumeOwnerUpload, uploadDropFile, uploadFile, uploadRecoverySnapshot } from "./api.js";
import {
  BACKUPS_RESOURCE_ID,
  DROP_POINT_RESOURCE_ID,
  LABORATORY_RESOURCE_ID,
  MASTERMIND_RESOURCE_ID,
  OUTDOOR_CONNECTIONS_RESOURCE_ID,
  REFERENCES_RESOURCE_ID,
  ROOT_RESOURCE_ID,
  SYNC_RESOURCE_ID,
  VOLT_RESOURCE_ID,
  type BackupServiceInfo,
  type BackupRunInfo,
  type ArchiveJobInfo,
  type DeviceInfo,
  type FileVersion,
  type GryphonBot,
  type GryphonStatus,
  type KernelStatus,
  type OwnerPreferences,
  type OperatorOverview,
  type RecoveryStatus,
  type RecoveryRestoreCandidate,
  type RecoveryRestoreResult,
  type NeptuneAgentInfo,
  type NeptuneAvailability,
  type Resource,
  type ShareChild,
  type ShareInfo,
  type DropSessionInfo,
  type DropUploadStatus,
  type StorageConnectionInput,
  type StorageConnectionStatus,
  type UpdateStatus,
} from "./types.js";

type GatewayState = "checking" | "ready" | "degraded";
type GatewayHealth = { readonly gateway: GatewayState };
type PrimaryViewName = "dashboard" | "files" | "storage-new" | "inbox" | "shared" | "synchronization" | "settings" | "trash";
type ViewName = PrimaryViewName | "documentation";
type DashboardCardName = OwnerPreferences["dashboardOrder"][number];
type SettingsCardName = OwnerPreferences["settingsOrder"][number];
type Notice = { readonly id: string; readonly kind: "success" | "error" | "info"; readonly message: string };
type OwnerRoute = { readonly view: ViewName; readonly folderSegments: readonly string[] };
type OwnerHistory = { readonly session: string; readonly index: number; readonly routes: readonly OwnerRoute[] };
const OWNER_HISTORY_KEY = "saturnOwnerHistory";

function ownerHistoryIndex(value: unknown, history: OwnerHistory): number | undefined {
  if (typeof value !== "object" || value === null || !(OWNER_HISTORY_KEY in value)) return undefined;
  const position = (value as Record<string, unknown>)[OWNER_HISTORY_KEY];
  if (typeof position !== "object" || position === null || !("session" in position) || !("index" in position)) return undefined;
  return position.session === history.session && typeof position.index === "number" && Number.isInteger(position.index) && position.index >= 0 && position.index < history.routes.length ? position.index : undefined;
}
type SortField = "name" | "modified" | "size";
type SortDirection = "ascending" | "descending";
type ResourceClipboard = { readonly operation: "copy" | "cut"; readonly resource: Resource };
type ContextMenuState = { readonly x: number; readonly y: number; readonly resource?: Resource };
type ContextAction = "copy" | "cut" | "paste" | "download" | "folder" | "trash" | "rename" | "share" | "extract" | "compress" | "open" | "preview" | "versions" | "overwrite" | "move" | "copy-to";
type FileKind = "folder" | "image" | "video" | "audio" | "pdf" | "markdown" | "document" | "archive" | "file";

const NAV_ITEMS: Readonly<Record<PrimaryViewName, { readonly label: string }>> = {
  dashboard: { label: "Dashboard" },
  files: { label: "Storage" },
  "storage-new": { label: "Storage new" },
  inbox: { label: "Drop Point" },
  shared: { label: "Shared" },
  synchronization: { label: "Synchronization" },
  trash: { label: "Trash" },
  settings: { label: "Settings" },
};
const DEFAULT_NAVIGATION_ORDER: readonly PrimaryViewName[] = ["dashboard", "files", "storage-new", "inbox", "shared", "synchronization", "trash", "settings"];
const DEFAULT_DASHBOARD_ORDER: readonly DashboardCardName[] = ["cpu", "ram", "disk", "uptime", "storage", "drop", "reachability", "tasks"];
const DEFAULT_SETTINGS_ORDER: readonly SettingsCardName[] = ["appearance", "security", "storage", "backup", "gryphon", "updates", "logs"];
const SETTINGS_CARD_TITLES: Readonly<Record<SettingsCardName, string>> = {
  appearance: "Appearance",
  security: "Security",
  storage: "Storage connection",
  backup: "Backup",
  gryphon: "Gryphon Connection",
  updates: "Updates",
  logs: "Logs",
};
const OWNER_ROUTE_PATHS: Readonly<Record<ViewName, string>> = {
  dashboard: "/dashboard",
  files: "/files",
  "storage-new": "/storage-new",
  inbox: "/inbox",
  shared: "/shared",
  synchronization: "/synchronization",
  trash: "/trash",
  settings: "/settings",
  documentation: "/documentation",
};

function ownerRouteFromPathname(pathname: string): OwnerRoute {
  const normalized = pathname.replace(/\/+$/, "") || "/";
  if (normalized === "/") return { view: "dashboard", folderSegments: [] };
  for (const view of Object.keys(OWNER_ROUTE_PATHS) as ViewName[]) {
    const base = OWNER_ROUTE_PATHS[view];
    if (normalized === base) return { view, folderSegments: [] };
    if ((view === "files" || view === "storage-new" || view === "inbox") && normalized.startsWith(`${base}/`)) {
      try {
        const folderSegments = normalized.slice(base.length + 1).split("/").map((segment) => decodeURIComponent(segment));
        return { view, folderSegments };
      } catch {
        return { view, folderSegments: [] };
      }
    }
  }
  return { view: "files", folderSegments: [] };
}

function ownerRouteUrl(route: OwnerRoute): string {
  const base = OWNER_ROUTE_PATHS[route.view];
  if ((route.view !== "files" && route.view !== "storage-new" && route.view !== "inbox") || route.folderSegments.length === 0) return base;
  return `${base}/${route.folderSegments.map((segment) => encodeURIComponent(segment)).join("/")}`;
}

const PROTECTED_ROOT_RESOURCE_IDS = new Set([
  DROP_POINT_RESOURCE_ID,
  LABORATORY_RESOURCE_ID,
  BACKUPS_RESOURCE_ID,
  MASTERMIND_RESOURCE_ID,
  SYNC_RESOURCE_ID,
  VOLT_RESOURCE_ID,
  REFERENCES_RESOURCE_ID,
  OUTDOOR_CONNECTIONS_RESOURCE_ID,
]);

const defaultPreferences: Omit<OwnerPreferences, "updatedAt"> = {
  accentColor: "#00a8ff",
  sidebarMode: "fixed",
  navigationOrder: DEFAULT_NAVIGATION_ORDER,
  dashboardOrder: DEFAULT_DASHBOARD_ORDER,
  settingsOrder: DEFAULT_SETTINGS_ORDER,
  trashRetentionDays: 30,
  uploadBufferGiB: 110,
  maximumUploadFileGiB: 20,
  maximumTransferItems: 10_000,
};

function ownerPreferences(value: OwnerPreferences | Omit<OwnerPreferences, "updatedAt">): Omit<OwnerPreferences, "updatedAt"> {
  const order = "navigationOrder" in value ? value.navigationOrder : undefined;
  const validOrder = Array.isArray(order)
    && (order.length === DEFAULT_NAVIGATION_ORDER.length || order.length === DEFAULT_NAVIGATION_ORDER.length - 1 && !order.includes("storage-new"))
    && new Set(order).size === order.length
    && order.every((item) => item in NAV_ITEMS);
  const navigationOrder = [...(validOrder ? order as readonly PrimaryViewName[] : DEFAULT_NAVIGATION_ORDER)];
  if (!navigationOrder.includes("storage-new")) navigationOrder.splice(navigationOrder.indexOf("files") + 1, 0, "storage-new");
  const dashboardOrder = "dashboardOrder" in value ? value.dashboardOrder : undefined;
  const dashboardDestinations = new Set<string>(DEFAULT_DASHBOARD_ORDER);
  const validDashboardOrder = Array.isArray(dashboardOrder)
    && dashboardOrder.length === DEFAULT_DASHBOARD_ORDER.length
    && new Set(dashboardOrder).size === dashboardOrder.length
    && dashboardOrder.every((item: unknown) => typeof item === "string" && dashboardDestinations.has(item));
  const settingsOrder = "settingsOrder" in value ? value.settingsOrder : undefined;
  const settingsDestinations = new Set<string>(DEFAULT_SETTINGS_ORDER);
  const knownSettingsOrder = Array.isArray(settingsOrder)
    && settingsOrder.length > 0
    && settingsOrder.length <= DEFAULT_SETTINGS_ORDER.length
    && new Set(settingsOrder).size === settingsOrder.length
    && settingsOrder.every((item: unknown) => typeof item === "string" && settingsDestinations.has(item));
  const validSettingsOrder = knownSettingsOrder
    && settingsOrder.length === DEFAULT_SETTINGS_ORDER.length
  const typedSettingsOrder = knownSettingsOrder ? settingsOrder as SettingsCardName[] : undefined;
  const migratedSettingsOrder = [...(typedSettingsOrder ?? DEFAULT_SETTINGS_ORDER)];
  if (!migratedSettingsOrder.includes("storage")) {
    const securityIndex = migratedSettingsOrder.indexOf("security");
    migratedSettingsOrder.splice(securityIndex < 0 ? migratedSettingsOrder.length : securityIndex + 1, 0, "storage");
  }
  const normalizedSettingsOrder = [...migratedSettingsOrder, ...DEFAULT_SETTINGS_ORDER.filter((item) => !migratedSettingsOrder.includes(item))];
  const uploadBufferGiB = Number.isSafeInteger(value.uploadBufferGiB) && value.uploadBufferGiB >= 1 && value.uploadBufferGiB <= 8_192
    ? value.uploadBufferGiB
    : 110;
  const maximumUploadFileGiB = Number.isSafeInteger(value.maximumUploadFileGiB) && value.maximumUploadFileGiB >= 1 && value.maximumUploadFileGiB <= 4_096
    ? value.maximumUploadFileGiB
    : 20;
  const validUploadLimits = maximumUploadFileGiB * 10 <= uploadBufferGiB * 9;
  return {
    accentColor: value.accentColor,
    sidebarMode: "sidebarMode" in value && value.sidebarMode === "auto-hide" ? "auto-hide" : "fixed",
    navigationOrder,
    dashboardOrder: validDashboardOrder ? dashboardOrder as readonly DashboardCardName[] : DEFAULT_DASHBOARD_ORDER,
    settingsOrder: validSettingsOrder ? typedSettingsOrder ?? DEFAULT_SETTINGS_ORDER : normalizedSettingsOrder,
    trashRetentionDays: Number.isSafeInteger(value.trashRetentionDays) && value.trashRetentionDays >= 1 && value.trashRetentionDays <= 365
      ? value.trashRetentionDays
      : 30,
    uploadBufferGiB: validUploadLimits ? uploadBufferGiB : 110,
    maximumUploadFileGiB: validUploadLimits ? maximumUploadFileGiB : 20,
    maximumTransferItems: Number.isSafeInteger(value.maximumTransferItems) && value.maximumTransferItems >= 1 && value.maximumTransferItems <= 10_000 ? value.maximumTransferItems : 10_000,
  };
}

function formatStorageBytes(bytes: number): string {
  return formatBytes(bytes).replace("KiB", "KB").replace("MiB", "MB").replace("GiB", "GB").replace("TiB", "TB");
}

function formatStorageDate(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const day = String(date.getDate()).padStart(2, "0");
  const month = months[date.getMonth()] ?? "—";
  const hour = String(date.getHours()).padStart(2, "0");
  const minute = String(date.getMinutes()).padStart(2, "0");
  return `${day} ${month} ${String(date.getFullYear())}, ${hour}:${minute}`;
}

function droppedPayload(dataTransfer: DataTransfer): { readonly files: readonly File[]; readonly directoryCount: number } {
  const items = [...dataTransfer.items];
  if (items.length === 0) return { files: [...dataTransfer.files], directoryCount: 0 };
  const files: File[] = [];
  let directoryCount = 0;
  for (const item of items) {
    if (item.kind !== "file") continue;
    const entry = item.webkitGetAsEntry();
    if (entry?.isDirectory === true) { directoryCount += 1; continue; }
    const file = item.getAsFile();
    if (file === null) { directoryCount += 1; continue; }
    files.push(file);
  }
  return { files, directoryCount };
}

function dropContainsUploadableFiles(dataTransfer: DataTransfer): boolean {
  const items = [...dataTransfer.items];
  if (items.length === 0) return dataTransfer.files.length > 0;
  return items.some((item) => item.kind === "file" && item.webkitGetAsEntry()?.isDirectory !== true);
}

function skippedDirectoryMessage(directoryCount: number): string {
  return `${String(directoryCount)} ${directoryCount === 1 ? "folder was" : "folders were"} skipped. Open ${directoryCount === 1 ? "it" : "them"} and select the files inside.`;
}

function dropSessionRemainingMs(session: DropSessionInfo): number {
  if (Number.isFinite(session.remainingMs) && (session.remainingMs ?? -1) >= 0) return session.remainingMs ?? 0;
  const expiresAt = new Date(session.expiresAt).getTime();
  const serverNow = session.serverNow === undefined ? Date.now() : new Date(session.serverNow).getTime();
  return Math.max(0, expiresAt - serverNow);
}

function formatDropCountdown(remainingMs: number | undefined): string {
  if (remainingMs === undefined) return "—";
  const remainingSeconds = Math.max(0, Math.ceil(remainingMs / 1_000));
  const minutes = Math.floor(remainingSeconds / 60);
  const seconds = remainingSeconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

function formatShareAccess(mode: ShareInfo["mode"]): string {
  if (mode === "view") return "View";
  if (mode === "download") return "Download";
  if (mode === "browse") return "Browse";
  return "Browse + download";
}

function compareResources(left: Resource, right: Resource, field: SortField, direction: SortDirection): number {
  const multiplier = direction === "ascending" ? 1 : -1;
  if (field === "name") return left.name.localeCompare(right.name, undefined, { numeric: true, sensitivity: "base" }) * multiplier;
  if (field === "modified") return (new Date(left.updatedAt).getTime() - new Date(right.updatedAt).getTime()) * multiplier;
  return (left.sizeBytes - right.sizeBytes || left.name.localeCompare(right.name, undefined, { numeric: true, sensitivity: "base" })) * multiplier;
}

function resourceExtension(resource: Pick<Resource, "name">): string {
  return resource.name.split(".").pop()?.toLocaleLowerCase() ?? "";
}

function resourceKind(resource: Pick<Resource, "type" | "name" | "mimeType">): FileKind {
  if (resource.type === "folder") return "folder";
  const mime = resource.mimeType?.toLocaleLowerCase() ?? "";
  const extension = resourceExtension(resource);
  if (mime.startsWith("image/") || ["jpg", "jpeg", "png", "gif", "webp", "avif", "bmp", "svg"].includes(extension)) return "image";
  if (mime.startsWith("video/") || ["mp4", "webm", "mov", "m4v", "ogv"].includes(extension)) return "video";
  if (mime.startsWith("audio/") || ["mp3", "wav", "ogg", "oga", "m4a", "flac"].includes(extension)) return "audio";
  if (mime === "application/pdf" || extension === "pdf") return "pdf";
  if (mime === "text/markdown" || ["md", "markdown"].includes(extension)) return "markdown";
  if (["application/zip", "application/vnd.rar", "application/x-rar-compressed"].includes(mime) || ["zip", "rar"].includes(extension)) return "archive";
  if (mime.startsWith("text/") || ["txt", "log", "csv", "json", "yaml", "yml", "doc", "docx", "odt", "rtf"].includes(extension)) return "document";
  return "file";
}

function previewable(resource: Resource | undefined): resource is Resource {
  if (resource === undefined || resource.type !== "file") return false;
  const kind = resourceKind(resource);
  if (["image", "video", "audio", "pdf", "markdown"].includes(kind)) return true;
  const mime = resource.mimeType?.toLocaleLowerCase() ?? "";
  return kind === "document" && (mime.startsWith("text/") || ["application/json", "application/yaml", "application/octet-stream"].includes(mime))
    && ["txt", "log", "csv", "json", "yaml", "yml"].includes(resourceExtension(resource));
}

function FileKindIcon({ kind }: { readonly kind: FileKind }) {
  if (kind === "folder") return <svg viewBox="0 0 24 18" aria-hidden="true"><path d="M1 3.5h8l2-2h12v15H1z" /></svg>;
  if (kind === "image") return <svg viewBox="0 0 20 20" aria-hidden="true"><rect x="1" y="1" width="18" height="18" /><circle cx="6" cy="6" r="2" /><path d="m2 17 5-6 3 3 3-4 5 7" /></svg>;
  if (kind === "video") return <svg viewBox="0 0 20 20" aria-hidden="true"><rect x="1" y="3" width="18" height="14" /><path d="m8 7 6 3-6 3z" /></svg>;
  if (kind === "audio") return <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M8 4v10a3 3 0 1 1-2-2.83V6l9-2v8a3 3 0 1 1-2-2.83V2z" /></svg>;
  if (kind === "archive") return <svg viewBox="0 0 20 20" aria-hidden="true"><rect x="3" y="1" width="14" height="18" /><path d="M8 1v3h4V1M8 7h4v3H8zm0 6h4v3H8z" /></svg>;
  return <svg viewBox="0 0 18 20" aria-hidden="true"><path d="M2 1h9l5 5v13H2z" /><path d="M11 1v5h5" />{kind === "pdf" ? <text x="4" y="15">PDF</text> : kind === "markdown" ? <text x="4" y="15">MD</text> : null}</svg>;
}

function ResourceVisual({ resource }: { readonly resource: Resource }) {
  const kind = resourceKind(resource);
  if (kind === "image") return <span className="resource-visual resource-visual--thumbnail"><img src={downloadUrl(resource.id, true)} alt="" loading="lazy" /></span>;
  if (kind === "video") return <span className="resource-visual resource-visual--thumbnail"><video src={downloadUrl(resource.id, true)} muted preload="metadata" aria-hidden="true" /></span>;
  return <span className={`resource-visual resource-visual--${kind}`}><FileKindIcon kind={kind} /></span>;
}

async function importPdfJs() {
  const module = await import("pdfjs-dist/legacy/build/pdf.mjs");
  module.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;
  return module;
}

let pdfJsModulePromise: ReturnType<typeof importPdfJs> | undefined;
const bufferedPdfPreviewLimitBytes = 16 * 1024 * 1024;

function loadPdfJs(): ReturnType<typeof importPdfJs> {
  pdfJsModulePromise ??= importPdfJs();
  return pdfJsModulePromise;
}

function PdfPreview({ resource }: { readonly resource: Resource }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const pageViewport = useRef<HTMLDivElement>(null);
  const [document, setDocument] = useState<PDFDocumentProxy | undefined>();
  const [page, setPage] = useState(1);
  const [pages, setPages] = useState(1);
  const [zoom, setZoom] = useState(1);
  const [bounds, setBounds] = useState({ width: 0, height: 0 });
  const [loading, setLoading] = useState(true);
  const [rendering, setRendering] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    let task: PDFDocumentLoadingTask | undefined;
    const controller = new AbortController();
    setPage(1); setPages(1); setDocument(undefined); setError(""); setLoading(true);
    void loadPdfJs().then(async ({ getDocument }) => {
      if (resource.sizeBytes <= bufferedPdfPreviewLimitBytes) {
        const response = await fetch(downloadUrl(resource.id, true), {
          credentials: "same-origin",
          headers: { Accept: "application/pdf" },
          signal: controller.signal,
        });
        if (!response.ok) throw new Error(`PDF preview request failed with status ${String(response.status)}`);
        const contentLength = Number(response.headers.get("content-length"));
        if (Number.isFinite(contentLength) && contentLength > bufferedPdfPreviewLimitBytes) throw new Error("PDF preview response exceeds the buffered preview limit");
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (bytes.byteLength > bufferedPdfPreviewLimitBytes) throw new Error("PDF preview response exceeds the buffered preview limit");
        task = getDocument({ data: bytes });
      } else {
        task = getDocument({
          url: downloadUrl(resource.id, true),
          withCredentials: true,
          rangeChunkSize: 1024 * 1024,
        });
      }
      return task.promise;
    }).then((loaded) => {
      if (!active) return;
      setDocument(loaded); setPages(loaded.numPages); setLoading(false);
    }).catch((reason: unknown) => {
      if (active && !(reason instanceof DOMException && reason.name === "AbortError")) {
        setLoading(false); setError("PDF preview could not be loaded.");
      }
    });
    return () => { active = false; controller.abort(); if (task !== undefined) void task.destroy(); };
  }, [resource.id, resource.sizeBytes]);

  useEffect(() => {
    const element = pageViewport.current;
    if (element === null) return;
    const update = () => setBounds((current) => {
      const next = { width: element.clientWidth, height: element.clientHeight };
      return current.width === next.width && current.height === next.height ? current : next;
    });
    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (document === undefined || bounds.width <= 0 || bounds.height <= 0) return;
    let active = true;
    let renderTask: RenderTask | undefined;
    setRendering(true); setError("");
    void document.getPage(Math.min(page, document.numPages)).then(async (current) => {
      if (!active || canvas.current === null) return;
      const natural = current.getViewport({ scale: 1 });
      const fitScale = Math.max(0.1, Math.min(
        Math.max(1, bounds.width - 32) / natural.width,
        Math.max(1, bounds.height - 32) / natural.height,
      ));
      const cssScale = fitScale * zoom;
      const outputScale = Math.min(2, Math.max(1, window.devicePixelRatio || 1));
      const viewport = current.getViewport({ scale: cssScale * outputScale });
      const context = canvas.current.getContext("2d");
      if (context === null) throw new Error("Canvas is unavailable");
      canvas.current.width = Math.ceil(viewport.width);
      canvas.current.height = Math.ceil(viewport.height);
      canvas.current.style.width = `${String(Math.ceil(viewport.width / outputScale))}px`;
      canvas.current.style.height = `${String(Math.ceil(viewport.height / outputScale))}px`;
      renderTask = current.render({ canvas: canvas.current, canvasContext: context, viewport });
      await renderTask.promise;
      current.cleanup();
      setRendering(false);
    }).catch(() => { if (active) { setRendering(false); setError("PDF page could not be rendered."); } });
    return () => { active = false; renderTask?.cancel(); };
  }, [bounds.height, bounds.width, document, page, zoom]);

  return <div className="quick-preview__pdf">
    <div className="quick-preview__pdf-page" ref={pageViewport}>
      {error ? <p role="alert">{error}</p> : null}
      {loading ? <p role="status">Loading PDF…</p> : null}
      <canvas ref={canvas} aria-label={`PDF page ${String(page)} of ${String(pages)}`} hidden={loading || error !== ""} />
    </div>
    <div className="quick-preview__controls"><button type="button" disabled={loading || rendering || page <= 1} onClick={() => setPage((value) => value - 1)}>Previous</button><span>{String(page)} / {String(pages)}</span><button type="button" disabled={loading || rendering || page >= pages} onClick={() => setPage((value) => value + 1)}>Next</button><button type="button" aria-label="Zoom out" disabled={loading || rendering || zoom <= .5} onClick={() => setZoom((value) => Math.max(.5, value - .25))}>−</button><span>{String(Math.round(zoom * 100))}%</span><button type="button" aria-label="Zoom in" disabled={loading || rendering || zoom >= 3} onClick={() => setZoom((value) => Math.min(3, value + .25))}>+</button></div>
  </div>;
}

function MarkdownPreview({ resource }: { readonly resource: Resource }) {
  const [html, setHtml] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    setHtml(""); setError(""); setLoading(true);
    void fetch(downloadUrl(resource.id, true), { credentials: "same-origin", signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error("preview_failed");
        const text = await response.text();
        return DOMPurify.sanitize(await marked.parse(text, { async: true }));
      })
      .then((value) => { setHtml(value); setLoading(false); })
      .catch((reason: unknown) => { if (!(reason instanceof DOMException && reason.name === "AbortError")) { setLoading(false); setError("Markdown preview could not be rendered."); } });
    return () => controller.abort();
  }, [resource.id]);
  if (error) return <p role="alert">{error}</p>;
  if (loading) return <p role="status">Loading Markdown…</p>;
  return <article className="quick-preview__markdown" dangerouslySetInnerHTML={{ __html: html }} />;
}

function VideoPreview({ resource }: { readonly resource: Resource }) {
  const [error, setError] = useState(false);
  if (error) return <div className="quick-preview__media-error" role="alert"><p>This video codec is not supported by this browser.</p><a href={downloadUrl(resource.id)} onClick={(event) => { event.currentTarget.href = downloadUrl(resource.id); }}>Download file</a></div>;
  return <video
    src={downloadUrl(resource.id, true)}
    controls
    autoPlay
    muted
    playsInline
    preload="metadata"
    onError={() => setError(true)}
  />;
}

function QuickPreview({ resource, onClose }: { readonly resource: Resource; readonly onClose: () => void }) {
  const kind = resourceKind(resource);
  return <div className="quick-preview" role="dialog" aria-modal="true" aria-label={`Preview ${resource.name}`} onMouseDown={(event) => { if (event.currentTarget === event.target) onClose(); }}>
    <header><strong>{resource.name}</strong><span>{formatBytes(resource.sizeBytes)}</span><a href={downloadUrl(resource.id)} onClick={(event) => { event.currentTarget.href = downloadUrl(resource.id); }}>Download</a><button type="button" onClick={onClose} aria-label="Close preview">×</button></header>
    <div className={`quick-preview__content quick-preview__content--${kind}`}>
      {kind === "image" ? <img src={downloadUrl(resource.id, true)} alt={resource.name} />
        : kind === "video" ? <VideoPreview resource={resource} />
          : kind === "audio" ? <div className="quick-preview__audio"><FileKindIcon kind="audio" /><audio src={downloadUrl(resource.id, true)} controls autoPlay /></div>
            : kind === "pdf" ? <PdfPreview resource={resource} />
              : kind === "markdown" ? <MarkdownPreview resource={resource} />
                : <iframe title={`Preview of ${resource.name}`} src={downloadUrl(resource.id, true)} sandbox="allow-same-origin" />}
    </div>
  </div>;
}

function SortButton({ field, activeField, direction, children, onChange }: {
  readonly field: SortField;
  readonly activeField: SortField;
  readonly direction: SortDirection;
  readonly children: ReactNode;
  readonly onChange: (field: SortField) => void;
}) {
  const active = field === activeField;
  return <button className={`sort-button ${active ? "sort-button--active" : ""}`} type="button" onClick={() => onChange(field)} aria-pressed={active} aria-description={active ? `Sorted ${direction}` : "Not sorted"}>{children}<span aria-hidden="true">{active ? direction === "ascending" ? "↑" : "↓" : "↕"}</span></button>;
}

function ResourceContextMenu({ state, canPaste, canCompress, canExtract, protectedRoot, modern = false, canPreview = false, canTrashSelection = false, pending = false, onAction, onClose }: {
  readonly state: ContextMenuState;
  readonly canPaste: boolean;
  readonly canCompress: boolean;
  readonly canExtract: boolean;
  readonly protectedRoot: boolean;
  readonly modern?: boolean;
  readonly canPreview?: boolean;
  readonly canTrashSelection?: boolean;
  readonly pending?: boolean;
  readonly onAction: (action: ContextAction) => void;
  readonly onClose: () => void;
}) {
  const menu = useRef<HTMLDivElement>(null);
  const closeMenu = useRef(onClose);
  const returnFocus = useRef<HTMLElement | null>(null);
  useEffect(() => { closeMenu.current = onClose; }, [onClose]);
  const actions = [
    ...(modern && state.resource !== undefined ? [
      { id: "open", label: "Open", disabled: false },
      { id: "preview", label: "Preview", disabled: !canPreview },
      { id: "versions", label: "Versions", disabled: state.resource.type !== "file" },
      { id: "overwrite", label: "Overwrite", disabled: state.resource.type !== "file" },
      { id: "move", label: "Move", disabled: protectedRoot },
      { id: "copy-to", label: "Copy to folder", disabled: protectedRoot },
    ] as const : []),
    ...(!modern && state.resource?.type === "file" ? [
      { id: "versions", label: "Versions", disabled: pending },
      { id: "overwrite", label: "Overwrite", disabled: pending },
    ] as const : []),
    { id: "copy", label: "Copy", disabled: state.resource === undefined || protectedRoot },
    { id: "cut", label: "Cut", disabled: state.resource === undefined || protectedRoot },
    { id: "paste", label: "Paste", disabled: !canPaste },
    { id: "download", label: "Download", disabled: state.resource === undefined },
    { id: "folder", label: "New folder", disabled: false },
    { id: "trash", label: "Delete", disabled: state.resource === undefined || (modern ? !canTrashSelection : protectedRoot), danger: true },
    { id: "rename", label: "Rename", disabled: state.resource === undefined || protectedRoot },
    { id: "share", label: "Share", disabled: state.resource === undefined },
    { id: "extract", label: "Extract here", disabled: !canExtract },
    { id: "compress", label: "Compress to ZIP", disabled: !canCompress },
  ] as const;
  useEffect(() => {
    const close = () => closeMenu.current();
    const initialWindowScroll = { left: window.scrollX, top: window.scrollY };
    const initialAncestorScroll = new Map<HTMLElement, { left: number; top: number }>();
    if (modern) for (let ancestor = menu.current?.parentElement; ancestor != null; ancestor = ancestor.parentElement) {
      initialAncestorScroll.set(ancestor, { left: ancestor.scrollLeft, top: ancestor.scrollTop });
    }
    const closeOnScroll = (event: Event) => {
      if (modern) {
        if (event.target instanceof Node && menu.current?.contains(event.target)) return;
        // A pointer/focus scroll can be delivered after opening despite already
        // being reflected in the menu coordinates. Dismiss only on a new move.
        if (event.target === document && window.scrollX === initialWindowScroll.left && window.scrollY === initialWindowScroll.top) return;
        if (event.target instanceof HTMLElement) {
          const initial = initialAncestorScroll.get(event.target);
          if (initial !== undefined && event.target.scrollLeft === initial.left && event.target.scrollTop === initial.top) return;
        }
      }
      close();
    };
    window.addEventListener("pointerdown", close);
    window.addEventListener("resize", close);
    window.addEventListener("scroll", closeOnScroll, true);
    returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    menu.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus({ preventScroll: modern });
    return () => { window.removeEventListener("pointerdown", close); window.removeEventListener("resize", close); window.removeEventListener("scroll", closeOnScroll, true); };
  }, [state, modern]);
  const keyboard = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (modern && event.code === "Space") { event.stopPropagation(); return; }
    if (event.key === "Escape") { event.preventDefault(); onClose(); if (modern) returnFocus.current?.focus({ preventScroll: true }); return; }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "Home" && event.key !== "End") return;
    event.preventDefault();
    const buttons = [...(menu.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? [])];
    if (buttons.length === 0) return;
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 : event.key === "ArrowDown" ? (index + 1) % buttons.length : (index <= 0 ? buttons.length : index) - 1;
    buttons[next]?.focus();
  };
  const width = modern ? 220 : 155;
  const height = modern ? Math.min(actions.length * 40 + 18, window.innerHeight - 16) : actions.length * 25;
  const x = Math.max(8, Math.min(state.x, window.innerWidth - width - 8));
  const y = Math.max(8, Math.min(state.y, window.innerHeight - height - 8));
  return <div ref={menu} className="context-menu" role="menu" aria-label={state.resource === undefined ? "Folder actions" : `Actions for ${state.resource.name}`} style={{ left: x, top: y }} onKeyDown={keyboard} onPointerDown={(event) => event.stopPropagation()}>
    {actions.map((action, index) => <button className={"danger" in action ? "context-menu__danger" : ""} type="button" role="menuitem" key={action.id} disabled={action.disabled || modern && pending} onClick={() => { if (modern) returnFocus.current?.focus({ preventScroll: true }); onAction(action.id); }}><span className="context-menu__ordinal" aria-hidden="true">{String(index + 1)}.</span><span>{action.label}</span></button>)}
  </div>;
}

function useGatewayHealth(): GatewayHealth {
  const [state, setState] = useState<GatewayHealth>({ gateway: "checking" });
  useEffect(() => {
    let active = true;
    const check = async () => {
      try {
        const response = await fetch("/api/v1/public/reachability", { credentials: "same-origin", cache: "no-store" });
        const body = await response.json() as { readonly status?: string };
        if (active) {
          const gateway = response.ok && body.status === "ready" ? "ready" : "degraded";
          setState({ gateway });
        }
      } catch {
        if (active) setState({ gateway: "degraded" });
      }
    };
    void check();
    const timer = window.setInterval(() => void check(), 30_000);
    return () => { active = false; window.clearInterval(timer); };
  }, []);
  return state;
}

function LoginView({ health, onAuthenticated }: { readonly health: GatewayState; readonly onAuthenticated: () => void }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const accessKeyInput = useRef<HTMLInputElement>(null);
  const exactAccessKey = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!pending && error) accessKeyInput.current?.focus();
  }, [pending, error]);
  const clearAccessKey = () => {
    if (accessKeyInput.current !== null) accessKeyInput.current.value = "";
    exactAccessKey.current=undefined;
  };
  const submit = async (event: SyntheticEvent<HTMLFormElement>) => {
    event.preventDefault();
    const accessKey = exactAccessKey.current ?? accessKeyInput.current?.value ?? "";
    if (!accessKey || pending) return;
    setPending(true);
    setError("");
    try {
      await api.login(accessKey);
      clearAccessKey();
      onAuthenticated();
    } catch (caught) {
      clearAccessKey();
      setError(caught instanceof ApiError && caught.status === 429
        ? "Too many attempts. Wait before trying again."
        : "The access key was not accepted.");
    } finally {
      setPending(false);
    }
  };
  const reachabilityLabel = health === "checking"
    ? "Checking Reachability"
    : health === "ready"
      ? "Service Reachability"
      : "Service Unreachable";
  const reachabilityDescription = health === "checking" ? "checking" : health === "ready" ? "reachable" : "unreachable";
  return (
    <main className="login-view">
      <div className="login-composition">
        <header className="login-brand" aria-labelledby="login-title">
          <h1 id="login-title" className="wordmark" aria-label="Saturn">saturn</h1>
          <span className="login-brand__icon" aria-hidden="true"><img src={saturnLogo} alt="" /></span>
        </header>
        <section className="login-panel" aria-labelledby="login-title">
          <div
            className={`login-reachability login-reachability--${health}`}
            role="status"
            aria-live="polite"
            aria-label={`Service reachability: ${reachabilityDescription}`}
          >
            <span>{reachabilityLabel}</span>
            <span className="login-reachability__square" aria-hidden="true" />
          </div>
          <form className="login-form" onSubmit={(event) => void submit(event)}>
            <p id="login-error" className="login-error" role="alert">{error}</p>
            <label className="login-key-field" htmlFor="owner-access-key">
              <span className="sr-only">Access Key</span>
              <input
                ref={accessKeyInput}
                id="owner-access-key"
                name="owner-access-key"
                type="text"
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                onChange={event=>{exactAccessKey.current=editOpaqueKey(exactAccessKey.current??"",event.target.value);}}
                onPaste={event=>{event.preventDefault();const raw=pasteOpaqueKey(event.currentTarget,exactAccessKey.current??event.currentTarget.value,event.clipboardData.getData("text"));exactAccessKey.current=raw;event.currentTarget.value=displayOpaqueKey(raw);}}
                placeholder="Access Key..."
                aria-describedby="login-error"
                aria-invalid={error ? "true" : undefined}
                disabled={pending}
                required
              />
            </label>
            <button className="button login-submit" type="submit" disabled={pending}>
              {pending ? "Authenticating…" : "Enter service"}
            </button>
          </form>
        </section>
      </div>
    </main>
  );
}

function Dialog({ title, description, children, onClose, dismissible = true, className = "", initialFocus }: {
  readonly title: string;
  readonly description?: string;
  readonly children: ReactNode;
  readonly onClose: () => void;
  readonly dismissible?: boolean;
  readonly className?: string;
  readonly initialFocus?: string;
}) {
  const titleId = useId();
  const dialog = useRef<HTMLElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  const close = useRef(onClose);
  const drag = useRef<{ readonly x: number; readonly y: number; readonly left: number; readonly top: number } | undefined>(undefined);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  useEffect(() => { close.current = onClose; }, [onClose]);
  useEffect(() => {
    previousFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const node = dialog.current;
    const focusable = (initialFocus === undefined ? undefined : node?.querySelector<HTMLElement>(initialFocus)) ?? node?.querySelector<HTMLElement>("button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [href], [tabindex]:not([tabindex='-1'])");
    focusable?.focus();
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && dismissible) { event.preventDefault(); close.current(); return; }
      if (event.key !== "Tab" || node === null) return;
      const items = [...node.querySelectorAll<HTMLElement>("button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [href], [tabindex]:not([tabindex='-1'])")];
      if (items.length === 0) { event.preventDefault(); node.focus(); return; }
      const first = items[0]; const last = items.at(-1);
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    };
    window.addEventListener("keydown", handleKey);
    return () => { window.removeEventListener("keydown", handleKey); previousFocus.current?.focus(); };
  }, [dismissible, initialFocus]);
  const moveDialog = (event: ReactPointerEvent<HTMLElement>) => {
    const start = drag.current; const node = dialog.current;
    if (start === undefined || node === null) return;
    const dx = event.clientX - start.x; const dy = event.clientY - start.y;
    const width = node.offsetWidth; const height = node.offsetHeight;
    const desiredLeft = Math.min(Math.max(8, start.left + dx), Math.max(8, window.innerWidth - width - 8));
    const desiredTop = Math.min(Math.max(8, start.top + dy), Math.max(8, window.innerHeight - height - 8));
    const centeredLeft = (window.innerWidth - width) / 2; const centeredTop = (window.innerHeight - height) / 2;
    setOffset({ x: desiredLeft - centeredLeft, y: desiredTop - centeredTop });
  };
  return (
    <div className="dialog-backdrop" role="presentation" onMouseDown={(event) => { if (dismissible && event.target === event.currentTarget) onClose(); }}>
      <section ref={dialog} className={`dialog ${className}`} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1} style={{ transform: `translate(${String(offset.x)}px, ${String(offset.y)}px)` }}>
        <header
          className="dialog__head"
          onPointerDown={(event) => { if ((event.target as HTMLElement).closest("button") !== null || dialog.current === null) return; const box = dialog.current.getBoundingClientRect(); drag.current = { x: event.clientX, y: event.clientY, left: box.left, top: box.top }; event.currentTarget.setPointerCapture(event.pointerId); }}
          onPointerMove={moveDialog}
          onPointerUp={(event) => { drag.current = undefined; if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId); }}
        >
          <h2 id={titleId}>{title}</h2>
          <button className="icon-button" type="button" onClick={onClose} aria-label="Close dialog" disabled={!dismissible}>×</button>
        </header>
        {description === undefined ? null : <p className="muted">{description}</p>}
        {children}
      </section>
    </div>
  );
}

function ConfirmDialog({ title, description, confirmLabel, danger = false, pending, onConfirm, onClose }: {
  readonly title: string;
  readonly description: string;
  readonly confirmLabel: string;
  readonly danger?: boolean;
  readonly pending: boolean;
  readonly onConfirm: () => void;
  readonly onClose: () => void;
}) {
  return (
    <Dialog title={title} description={description} onClose={onClose} dismissible={!pending}>
      <div className="dialog__actions">
        <button className="button" type="button" onClick={onClose} disabled={pending}>Cancel</button>
        <button className={`button ${danger ? "button--danger" : "button--primary"}`} type="button" onClick={onConfirm} disabled={pending}>
          {pending ? "Working…" : confirmLabel}
        </button>
      </div>
    </Dialog>
  );
}

function DropReachability({ state }: { readonly state: GatewayState }) {
  const label = state === "checking" ? "Checking" : state === "ready" ? "Available" : "Unavailable";
  return <div className={`drop-reachability drop-reachability--${state}`} role="status" aria-live="polite" aria-label={`Service Reachability: ${label}`}>
    <span>Service Reachability</span><i aria-hidden="true" />
  </div>;
}

const DROP_CHANNEL_HISTORY_KEY = "saturnDropChannelId";

function expectedDropChannelId(): string | undefined {
  const value: unknown = window.history.state;
  if (typeof value !== "object" || value === null || !(DROP_CHANNEL_HISTORY_KEY in value)) return undefined;
  const channelId = (value as Record<string, unknown>)[DROP_CHANNEL_HISTORY_KEY];
  return typeof channelId === "string" ? channelId : undefined;
}

function rememberDropChannel(channelId: string): void {
  const current = typeof window.history.state === "object" && window.history.state !== null ? window.history.state as Record<string, unknown> : {};
  window.history.replaceState({ ...current, [DROP_CHANNEL_HISTORY_KEY]: channelId }, "", window.location.href);
}

function DropView({ health }: { readonly health: GatewayState }) {
  const [state, setState] = useState<"checking" | "redeem" | "active">("checking");
  const [session, setSession] = useState<DropSessionInfo | undefined>();
  const activeChannel = useRef<string | undefined>(undefined);
  const [code, setCode] = useState("");
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState("");
  const [jobs, setJobs] = useState<DropUploadJob[]>([]);
  const batchController = useRef<AbortController | undefined>(undefined);
  const [queue, setQueue] = useState<UploadQueueState | undefined>();
  const [draggingFiles, setDraggingFiles] = useState(false);
  const [countdownDeadline, setCountdownDeadline] = useState<number | undefined>();
  const [now, setNow] = useState(() => performance.now());
  const input = useRef<HTMLInputElement>(null);
  const dragDepth = useRef(0);
  const uploadControllers = useRef(new Map<string, AbortController>());
  const [cancelling, setCancelling] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => () => { batchController.current?.abort(); for (const controller of uploadControllers.current.values()) controller.abort(); }, []);
  const activateSession = useCallback((value: DropSessionInfo) => {
    const localNow = performance.now();
    activeChannel.current = value.channelId;
    setSession(value);
    setCountdownDeadline(localNow + dropSessionRemainingMs(value));
    setNow(localNow);
    setState("active");
  }, []);
  const applyUploads = useCallback((uploads: readonly DropUploadStatus[]) => setJobs((current) => {
    const previous = new Map(current.map(job => [job.id, job]));
    const received = new Set(uploads.map(upload => upload.id));
    return [...uploads.map(upload => ({ id: upload.id, name: upload.filename ?? previous.get(upload.id)?.name ?? "Upload", progress: upload.expectedSize === 0 ? 1 : upload.receivedSize / upload.expectedSize, state: upload.state })),
      ...current.filter(job => !received.has(job.id) && (job.state === "creating" || job.state === "unknown" || uploadControllers.current.has(job.id)))];
  }), []);

  useEffect(() => {
    const expectedChannelId = expectedDropChannelId();
    void dropApi.session().then(async (value) => {
      if (expectedChannelId !== undefined && value.channelId !== expectedChannelId) {
        setJobs([]); setSession(undefined); setMessage("This tab's Drop session has expired. Enter a code to open another channel."); setState("redeem");
        return;
      }
      rememberDropChannel(value.channelId);
      activateSession(value);
      const uploads = await dropApi.uploads().catch(() => []);
      if (activeChannel.current === value.channelId) applyUploads(uploads);
    }).catch(() => { setJobs([]); setSession(undefined); setCountdownDeadline(undefined); if (expectedChannelId !== undefined) setMessage("This Drop session has expired. Enter a code to continue."); setState("redeem"); });
  }, [activateSession, applyUploads]);
  useEffect(() => {
    if (state !== "active") return;
    const timer = window.setInterval(() => setNow(performance.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [state]);
  const remainingMs = countdownDeadline === undefined ? undefined : Math.max(0, countdownDeadline - now);
  const expired = session !== undefined && remainingMs === 0;
  const dropBlocked = pending || expired || session?.buffer?.state === "refusing";
  useEffect(() => {
    if (state !== "active" || expired) return;
    let subscribed = true;
    const unsubscribe = dropApi.subscribeUploads(uploads => { if (subscribed) applyUploads(uploads); });
    if (unsubscribe !== undefined) return () => { subscribed = false; unsubscribe(); };
    const controller = new AbortController();
    let inFlight = false;
    const poll = window.setInterval(() => {
      if (inFlight) return;
      inFlight = true;
      void dropApi.uploads(AbortSignal.any([controller.signal, AbortSignal.timeout(5_000)])).then(value => { if (!controller.signal.aborted) applyUploads(value); }).catch(() => undefined).finally(() => { inFlight = false; });
    }, 1_500);
    return () => { controller.abort(); window.clearInterval(poll); };
  }, [state, expired, applyUploads]);
  const continuationKey = jobs
    .filter((job) => !job.id.startsWith("local-") && !["stored", "completed", "failed", "cancelled"].includes(job.state))
    .map((job) => job.id)
    .sort()
    .join("|");
  useEffect(() => {
    if (state !== "active" || !expired || continuationKey === "") return;
    const ids = continuationKey.split("|");
    let stopped = false, inFlight = false;
    const controller = new AbortController();
    const refresh = async () => {
      if (inFlight) return;
      inFlight = true;
      const results = await runUploadQueue(ids, (id, _index, signal) => dropApi.status(id, AbortSignal.any([signal, AbortSignal.timeout(5_000)])).catch(() => undefined), { signal: controller.signal }).catch(() => []);
      inFlight = false;
      if (stopped) return;
      const byId = new Map<string, DropUploadStatus>();
      for (const upload of results) if (upload !== undefined) byId.set(upload.id, upload);
      setJobs((current) => current.map((job) => {
        const upload = byId.get(job.id);
        return upload === undefined ? job : {
          ...job,
          name: upload.filename ?? job.name,
          progress: upload.expectedSize === 0 ? 1 : upload.receivedSize / upload.expectedSize,
          state: upload.state,
        };
      }));
    };
    void refresh();
    const poll = window.setInterval(() => { void refresh(); }, 1_500);
    return () => { stopped = true; controller.abort(); window.clearInterval(poll); };
  }, [state, expired, continuationKey]);

  const redeem = async (event: SyntheticEvent<HTMLFormElement>) => {
    event.preventDefault(); if (!code || pending) return; setPending(true); setMessage("");
    try { const value = await dropApi.redeem(code); rememberDropChannel(value.channelId); setCode(""); activateSession(value); }
    catch (error) { setCode(""); setMessage(error instanceof ApiError && error.status === 429 ? "Too many attempts. Wait before trying again." : "The Drop code was not accepted."); }
    finally { setPending(false); }
  };

  const upload = async (files: readonly File[], initialMessage = "") => {
    if (files.length === 0 || pending || expired || batchController.current !== undefined) return;
    const batch = new AbortController();
    batchController.current = batch;
    setPending(true); setMessage(initialMessage);
    try { await runUploadQueue(files, async (file, _index, queueSignal) => {
      const localId = `local-${crypto.randomUUID()}`;
      let uploadId: string = localId;
      const controller = new AbortController();
      uploadControllers.current.set(localId, controller);
      setJobs((current) => [...current, { id: localId, name: file.name, progress: 0, state: "creating" }]);
      try {
        const result = await uploadDropFile(file, (progress) => setJobs((current) => current.map((job) => job.id === uploadId ? { ...job, progress } : job)), {
          ...(session?.channelId === undefined ? {} : { channelId: session.channelId }),
          signal: AbortSignal.any([controller.signal, queueSignal]),
          onCreated: (created) => {
            uploadId = created.id;
            uploadControllers.current.delete(localId);
            uploadControllers.current.set(uploadId, controller);
            setJobs((current) => current.some((job) => job.id === uploadId) ? current.filter((job) => job.id !== localId) : current.map((job) => job.id === localId ? { ...job, id: uploadId, state: created.state } : job));
          },
        });
        setJobs((current) => current.map((job) => job.id === uploadId && !["stored", "cancelled"].includes(job.state) ? { ...job, progress: 1, state: result.state } : job));
      } catch (error) {
        const remote = uploadId === localId ? undefined : await dropApi.status(uploadId, AbortSignal.timeout(5_000)).catch(() => undefined);
        setJobs((current) => current.map(job => job.id === uploadId ? { ...job, state: remote?.state ?? "unknown" } : job));
        if (controller.signal.aborted && !queueSignal.aborted) return;
        if (error instanceof ApiError && error.status === 401) { setState("redeem"); setSession(undefined); setCountdownDeadline(undefined); }
        throw error;
      } finally { uploadControllers.current.delete(localId); uploadControllers.current.delete(uploadId); }
    }, { signal: batch.signal, onState: setQueue }); }
    catch { setMessage("Uploads stopped. Stored files remain available; buffered files may still reach storage. Unknown results need a server status check before retrying."); }
    finally { batchController.current = undefined; setQueue(undefined); setPending(false); if (input.current !== null) input.current.value = ""; }
  };

  const acceptDrop = (dataTransfer: DataTransfer) => {
    const dropped = droppedPayload(dataTransfer);
    const directoryMessage = dropped.directoryCount > 0 ? skippedDirectoryMessage(dropped.directoryCount) : "";
    if (dropped.files.length > 0) void upload(dropped.files, directoryMessage);
    else if (directoryMessage) setMessage(directoryMessage);
  };

  const cancel = async (id: string) => {
    if (cancelling.has(id)) return;
    setCancelling((current) => new Set([...current, id]));
    uploadControllers.current.get(id)?.abort();
    try { const value = await dropApi.cancel(id); setJobs((current) => current.map((job) => job.id === id ? { ...job, state: value.state } : job)); }
    catch {
      const status = await dropApi.status(id).catch(() => undefined);
      if (status !== undefined) setJobs((current) => current.map((job) => job.id === id ? { ...job, state: status.state } : job));
      setMessage("This upload could not be removed. Its current server state is shown in the queue.");
    }
    finally { setCancelling((current) => { const next = new Set(current); next.delete(id); return next; }); }
  };

  if (state === "checking") return <main className="boot-state">Checking Drop session…</main>;
  return (
    <main
      className={`drop-view drop-view--${state === "redeem" ? "closed" : "opened"}`}
      onDragEnter={(event) => { if (state !== "active" || !event.dataTransfer.types.includes("Files")) return; event.preventDefault(); dragDepth.current += 1; setDraggingFiles(true); }}
      onDragLeave={() => { dragDepth.current = Math.max(0, dragDepth.current - 1); if (dragDepth.current === 0) setDraggingFiles(false); }}
      onDragOver={(event) => { if (!event.dataTransfer.types.includes("Files")) return; event.preventDefault(); event.dataTransfer.dropEffect = state === "active" && !dropBlocked && dropContainsUploadableFiles(event.dataTransfer) ? "copy" : "none"; }}
      onDropCapture={() => { dragDepth.current = 0; setDraggingFiles(false); }} onDrop={(event) => { if (!event.dataTransfer.types.includes("Files")) return; event.preventDefault(); dragDepth.current = 0; setDraggingFiles(false); if (state === "active" && !dropBlocked) acceptDrop(event.dataTransfer); }}
    >
      {state === "redeem" ? <div className="drop-closed-composition">
        <form className="drop-code-gate" aria-labelledby="drop-code-title" onSubmit={(event) => void redeem(event)}>
          <p id="drop-code-title">Please enter<br />drop point code:</p>
          <label className="sr-only" htmlFor="drop-code">Drop code</label>
          <input id="drop-code" value={code} onChange={(event) => setCode(event.target.value.toUpperCase())} autoComplete="one-time-code" inputMode="text" maxLength={9} placeholder="Code..." required autoFocus />
          <button className="drop-code-submit" type="submit" disabled={pending}>{pending ? "Checking..." : "Enter"}</button>
          <p className="drop-code-error" role="alert">{message}</p>
          <DropRecoveryAccessHint />
        </form>
        <DropReachability state={health} />
      </div> : <div className="drop-opened-composition">
        <h1 id="drop-title" className="drop-public-title">saturn drop point</h1>
        <section className="drop-opened-panel" aria-labelledby="drop-title">
          <div className="drop-public-notice"><strong>Upload only Gateway</strong><p>This page cannot list Saturn contents. Files uploaded through this Drop code appear here on every connected device.</p></div>
          <DropRecoveryAccessHint channelId={session?.channelId} />
          <button type="button" className="button" disabled={pending || cancelling.size > 0} onClick={() => {
            if (pending || cancelling.size > 0) return;
            activeChannel.current = undefined;
            setSession(undefined); setJobs([]); setCode(""); setMessage(""); setQueue(undefined);
            setCountdownDeadline(undefined); setDraggingFiles(false); dragDepth.current = 0; setState("redeem");
          }}>Enter another Drop code</button>
          <div className={`drop-session-status ${expired ? "drop-session-status--expired" : ""}`}><span>Drop code status:</span><strong>{formatDropCountdown(remainingMs)}</strong></div>
          <DropReachability state={health} />
          <div className={`drop-upload-stage ${jobs.length > 0 ? "drop-upload-stage--with-jobs" : ""}`}>
            <button className="drop-target" type="button" disabled={dropBlocked} onClick={() => input.current?.click()}>
              <span>Drop and drag files here</span><small>{session === undefined ? "or choose files" : `Up to ${session.maxFiles.toLocaleString()} items and ${formatBytes(session.maxBytes)} total`}</small>
            </button>
            <input ref={input} aria-label="Choose files for Drop" className="visually-hidden-input" type="file" multiple onChange={(event) => void upload([...event.target.files ?? []])} />
            {queue === undefined ? null : <p role="status">{queue.active} active · {queue.queued} queued <button type="button" onClick={() => batchController.current?.abort()}>Stop uploads</button></p>}
            <DropUploadJobs jobs={jobs} label="Shared Drop upload queue" cancelling={cancelling} canRemove={job => !expired && ["reserved", "uploading", "buffered"].includes(job.state) && (!pending || uploadControllers.current.has(job.id) || job.state === "buffered")} onRemove={id => void cancel(id)} />
            {session === undefined ? null : <UploadRecoveryPanel channel="drop" scopeId={session.channelId} disabled={pending} onBusy={setPending} onRecovered={() => { void dropApi.uploads().then(applyUploads).catch(() => undefined); }} />}
            {session === undefined ? null : <UploadTreePanel scope={{kind:"drop",channelId:session.channelId}} limits={session} disabled={pending||expired} onBusy={setPending} onStored={() => { void dropApi.uploads().then(applyUploads).catch(() => undefined); }} />}
          </div>
          {session?.buffer === undefined || session.buffer.state === "available" ? null : <p className={`buffer-state buffer-state--${session.buffer.state}`}>Local buffer {session.buffer.state.toUpperCase()} · {formatBytes(session.buffer.reservedBytes)} reserved of {formatBytes(session.buffer.maxBytes)}</p>}
          {message ? <p className="drop-message" role="alert">{message}</p> : null}
        </section>
      </div>}
      {draggingFiles ? <div className={`storage-drop-overlay ${dropBlocked ? "storage-drop-overlay--blocked" : ""}`} aria-hidden="true"><strong>{dropBlocked ? "UPLOAD UNAVAILABLE" : "UPLOAD HERE"}</strong><span>Drop Point</span></div> : null}
    </main>
  );
}

function NoticeStack({ notices, dismiss }: { readonly notices: readonly Notice[]; readonly dismiss: (id: string) => void }) {
  return (
    <div className="notice-stack" role="region" aria-live="polite" aria-label="Notifications">
      {notices.slice(-5).map((notice) => (
        <div className={`notice notice--${notice.kind}`} key={notice.id}>
          <span>{notice.message}</span>
          <button type="button" onClick={() => dismiss(notice.id)} aria-label="Dismiss notification">×</button>
        </div>
      ))}
    </div>
  );
}

function preferenceTransferLimits(preferences: Pick<OwnerPreferences, "maximumTransferItems" | "maximumUploadFileGiB">): TransferLimits {
  return { maxFiles: preferences.maximumTransferItems, maxBytes: preferences.maximumUploadFileGiB * 1024 ** 3 };
}

function FilesView({ preferences, initialFolderId, title, routeSegments, onPathChange, shareCapabilities, onShareCapabilityCreated, onShareCapabilityRevoked, addNotice, onUnauthorized, embeddedInHouse = false, refreshKey = 0, presentation = "original", storageHistory }: {
  readonly preferences: Pick<OwnerPreferences, "maximumTransferItems" | "maximumUploadFileGiB">;
  readonly initialFolderId: string;
  readonly title: string;
  readonly routeSegments: readonly string[];
  readonly onPathChange: (segments: readonly string[], replace?: boolean) => void;
  readonly shareCapabilities: Readonly<Record<string, string>>;
  readonly onShareCapabilityCreated: (id: string, url: string) => void;
  readonly onShareCapabilityRevoked: (id: string) => void;
  readonly addNotice: (kind: Notice["kind"], message: string) => void;
  readonly onUnauthorized: () => void;
  readonly embeddedInHouse?: boolean;
  readonly refreshKey?: number;
  readonly presentation?: "original" | "new";
  readonly storageHistory?: StorageHistoryNavigation;
}) {
  const modern = presentation === "new";
  const limits = preferenceTransferLimits(preferences);
  const [pathAttempt, setPathAttempt] = useState(0);
  const [folderId, setFolderId] = useState(initialFolderId);
  const [folder, setFolder] = useState<Resource | undefined>();
  const [breadcrumbs, setBreadcrumbs] = useState<Array<{ readonly id: string; readonly name: string; readonly segments: readonly string[] }>>([]);
  const childPage = useOwnerChildrenPage(JSON.stringify([initialFolderId, routeSegments, refreshKey, pathAttempt]));
  const items = childPage.items;
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<{ readonly field: SortField; readonly direction: SortDirection }>({ field: "name", direction: "ascending" });
  const [folderLoading, setLoading] = useState(true);
  const loading = folderLoading || childPage.loading;
  const folderLoad = useRef<AbortController | undefined>(undefined);
  const [pending, setPending] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<number | undefined>();
  const [uploadQueue, setUploadQueue] = useState<UploadQueueState | undefined>();
  const [uploadStopping, setUploadStopping] = useState(false);
  const uploadController = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => uploadController.current?.abort(), []);
  const [form, setForm] = useState<"folder" | "rename" | "move" | "copy" | undefined>();
  const [formName, setFormName] = useState("");
  const modernFolderForm = modern && form === "folder";
  const [destinationId, setDestinationId] = useState("");
  const [confirmTrash, setConfirmTrash] = useState(false);
  const [versions, setVersions] = useState<{ readonly resource: Resource; readonly items: readonly FileVersion[] } | undefined>();
  const [restoreVersion, setRestoreVersion] = useState<FileVersion | undefined>();
  const [preview, setPreview] = useState<Resource | undefined>();
  const [pathError, setPathError] = useState("");
  const [clipboard, setClipboard] = useState<ResourceClipboard | undefined>();
  const [contextMenu, setContextMenu] = useState<ContextMenuState | undefined>();
  const [shares, setShares] = useState<readonly ShareInfo[]>([]);
  const [shareResource, setShareResource] = useState<Resource | undefined>();
  const [shareMode, setShareMode] = useState<ShareInfo["mode"]>("download");
  const [shareExpiresAt, setShareExpiresAt] = useState("");
  const [sharePassword, setSharePassword] = useState("");
  const [shareError, setShareError] = useState("");
  const [shareDetails, setShareDetails] = useState<ShareInfo | undefined>();
  const [draggingFiles, setDraggingFiles] = useState(false);
  const [archiveName, setArchiveName] = useState("");
  const [archiveJobs, setArchiveJobs] = useState<readonly ArchiveJobInfo[]>([]);
  const dragDepth = useRef(0);
  const archiveStates = useRef(new Map<string, ArchiveJobInfo["state"]>());
  const selectionAnchor = useRef<string | undefined>(undefined);
  const uploadInput = useRef<HTMLInputElement>(null);
  const overwriteInput = useRef<HTMLInputElement>(null);

  const handleError = (error: unknown, message = "The operation could not be completed.") => {
    if (error instanceof ApiError && error.status === 401) onUnauthorized();
    else addNotice("error", message);
  };

  const reload = async () => {
    folderLoad.current?.abort();
    const controller = new AbortController(); folderLoad.current = controller;
    setLoading(true);
    try {
      const [resource, loaded] = await Promise.all([api.resource(folderId, controller.signal), childPage.load(folderId, 0, controller.signal)]);
      if (controller.signal.aborted || !loaded) return;
      setFolder(resource);
      setSelected(new Set());
      selectionAnchor.current = undefined;
      setPathError("");
    } catch (error) {
      if (controller.signal.aborted) return;
      handleError(error, "The folder could not be loaded.");
    } finally {
      if (folderLoad.current === controller) setLoading(false);
    }
  };

  const changePage = async (direction: "next" | "previous") => {
    if (loading || pending) return;
    setSelected(new Set()); selectionAnchor.current = undefined; setContextMenu(undefined);
    try { await childPage[direction](); }
    catch (error) { handleError(error, "The folder page could not be loaded."); }
  };

  const loadShares = async () => {
    try { const value = await api.shares(); setShares(Array.isArray(value) ? value : []); }
    catch (error) { handleError(error, "Share status could not be loaded."); }
  };

  const routeKey = JSON.stringify(routeSegments);
  useEffect(() => {
    folderLoad.current?.abort();
    const controller = new AbortController(); folderLoad.current = controller;
    setLoading(true);
    setPathError("");
    setSelected(new Set());
    selectionAnchor.current = undefined;
    void (async () => {
      try {
        const chain = await api.resolveFolder(initialFolderId, routeSegments, controller.signal);
        const current = chain.at(-1);
        if (current === undefined) throw new Error("Folder path could not be resolved");
        const [loaded, currentShares] = await Promise.all([childPage.load(current.id, 0, controller.signal), api.shares()]);
        if (controller.signal.aborted || !loaded) return;
        const canonicalSegments = chain.slice(1).map((resource) => resource.name);
        setFolderId(current.id);
        setFolder(current);
        setShares(Array.isArray(currentShares) ? currentShares : []);
        setBreadcrumbs(chain.slice(0, -1).map((resource, index) => ({
          id: resource.id,
          name: index === 0 ? initialFolderId === ROOT_RESOURCE_ID ? "root" : title.toLocaleLowerCase() : resource.name,
          segments: canonicalSegments.slice(0, index),
        })));
        if (canonicalSegments.some((segment, index) => segment !== routeSegments[index])) onPathChange(canonicalSegments, true);
      } catch (error) {
        if (controller.signal.aborted) return;
        setFolder(undefined);
        setBreadcrumbs([]);
        const message = error instanceof ApiError && error.status === 404
          ? "The folder in this URL does not exist."
          : "The folder path could not be loaded.";
        setPathError(message);
        handleError(error, message);
      } finally {
        if (!controller.signal.aborted && folderLoad.current === controller) setLoading(false);
      }
    })();
    return () => controller.abort();
  }, [initialFolderId, routeKey, refreshKey, pathAttempt]);

  const visible = useMemo(() => {
    const query = search.trim().toLocaleLowerCase();
    const filtered = query ? items.filter((item) => item.name.toLocaleLowerCase().includes(query)) : items;
    return [...filtered].sort((left, right) => compareResources(left, right, sort.field, sort.direction));
  }, [items, search, sort]);
  const selectedItems = items.filter((item) => selected.has(item.id));
  const single = selectedItems.length === 1 ? selectedItems[0] : undefined;
  const visibleSizeBytes = visible.reduce((total, item) => total + item.sizeBytes, 0);
  const atStorageRoot = folderId === ROOT_RESOURCE_ID;
  const folderUnavailable = folder === undefined;
  const selectedProtectedRoot = selectedItems.some((item) => PROTECTED_ROOT_RESOURCE_IDS.has(item.id));
  const singleProtectedRoot = single !== undefined && PROTECTED_ROOT_RESOURCE_IDS.has(single.id);
  const activeShareByResource = useMemo(() => new Map(shares.filter((share) => share.state === "active").map((share) => [share.resourceId, share])), [shares]);
  const activeArchiveJobs = archiveJobs.filter((job) => !["completed", "failed", "cancelled"].includes(job.state));

  useEffect(() => {
    const lifecycle = { active: true };
    const active = () => lifecycle.active;
    archiveStates.current.clear();
    const poll = async () => {
      try {
        const jobs = await api.archiveJobs(folderId);
        if (!active()) return;
        let refreshFolder = false;
        for (const job of jobs) {
          const previous = archiveStates.current.get(job.id);
          if (previous !== undefined && previous !== "completed" && job.state === "completed") {
            refreshFolder = true;
            addNotice("success", `${job.outputName} is ready.`);
          }
          if (previous !== undefined && !["failed", "cancelled"].includes(previous) && job.state === "failed") {
            addNotice("error", `${job.outputName} failed: ${job.failureCode ?? "archive processing failed"}.`);
          }
          archiveStates.current.set(job.id, job.state);
        }
        setArchiveJobs(jobs);
        if (refreshFolder && active()) await reload();
      } catch (error) {
        if (error instanceof ApiError && error.status === 401) onUnauthorized();
      }
    };
    void poll();
    const timer = window.setInterval(() => void poll(), 1_000);
    return () => { lifecycle.active = false; window.clearInterval(timer); };
  }, [folderId]);

  useEffect(() => {
    const keyboard = (event: globalThis.KeyboardEvent) => {
      const target = event.target;
      if (target instanceof Element && target.closest("input, textarea, select, [contenteditable='true']") !== null) return;
      if (event.key === "Escape" && preview !== undefined) { event.preventDefault(); setPreview(undefined); return; }
      if (event.code !== "Space") return;
      if (preview !== undefined) { event.preventDefault(); setPreview(undefined); return; }
      if (previewable(single)) { event.preventDefault(); setPreview(single); }
    };
    window.addEventListener("keydown", keyboard);
    return () => window.removeEventListener("keydown", keyboard);
  }, [preview, single]);

  const changeSort = (field: SortField) => setSort((current) => current.field === field
    ? { field, direction: current.direction === "ascending" ? "descending" : "ascending" }
    : { field, direction: field === "name" ? "ascending" : "descending" });

  const selectOnly = (resource: Resource) => {
    selectionAnchor.current = resource.id;
    setSelected(new Set([resource.id]));
  };

  const selectResource = (resource: Resource, additive: boolean, range: boolean) => {
    if (range) {
      const anchorIndex = visible.findIndex((item) => item.id === selectionAnchor.current);
      const resourceIndex = visible.findIndex((item) => item.id === resource.id);
      setSelected((current) => {
        if (anchorIndex < 0 || resourceIndex < 0) return new Set([resource.id]);
        const next = additive ? new Set(current) : new Set<string>();
        const start = Math.min(anchorIndex, resourceIndex);
        const end = Math.max(anchorIndex, resourceIndex);
        for (const item of visible.slice(start, end + 1)) next.add(item.id);
        return next;
      });
      if (anchorIndex < 0) selectionAnchor.current = resource.id;
      return;
    }

    selectionAnchor.current = resource.id;
    setSelected((current) => {
      if (!additive) return new Set([resource.id]);
      const next = new Set(current);
      if (next.has(resource.id)) next.delete(resource.id); else next.add(resource.id);
      return next;
    });
  };

  const openContextMenu = (event: ReactMouseEvent, resource?: Resource) => {
    event.preventDefault();
    if (modern) {
      if (pending || loading || folderUnavailable) return;
      (event.currentTarget as HTMLElement).focus({ preventScroll: true });
    }
    if (resource !== undefined && !selected.has(resource.id)) selectOnly(resource);
    setContextMenu({ x: event.clientX, y: event.clientY, ...(resource === undefined ? {} : { resource }) });
  };

  const openFolder = (resource: Resource) => {
    if (resource.type !== "folder") return;
    onPathChange([...routeSegments, resource.name]);
  };

  const navigateBreadcrumb = (index: number) => {
    const target = breadcrumbs[index];
    if (target === undefined) return;
    onPathChange(target.segments);
  };

  const performUpload = async (files: readonly File[], overwrite?: Resource) => {
    if (files.length === 0 || pending || uploadController.current !== undefined) return;
    if (atStorageRoot) {
      addNotice("error", "Create or open a folder first. Files cannot be stored directly in the Saturn root.");
      return;
    }
    if (overwrite !== undefined && files.some((file) => file.name !== overwrite.name)) {
      addNotice("error", `Overwrite file must be named ${overwrite.name}.`);
      return;
    }
    const limit = uploadSelectionLimit(limits, files.length, files);
    if (limit !== undefined) {
      if (uploadInput.current !== null) uploadInput.current.value = "";
      if (overwriteInput.current !== null) overwriteInput.current.value = "";
      addNotice("error", limit);
      return;
    }
    const controller = new AbortController();
    uploadController.current = controller;
    const progress = new Map<number, number>();
    let completed = 0;
    const reportProgress = () => setUploadProgress((completed + [...progress.values()].reduce((sum, value) => sum + value, 0)) / files.length);
    setPending(true);
    setUploadStopping(false);
    setUploadProgress(0);
    try {
      await runUploadQueue(files, async (file, index, signal) => {
        try {
          return await uploadFile(file, folderId, overwrite?.id, value => { progress.set(index, Math.max(0, Math.min(1, value))); reportProgress(); }, { signal });
        } finally { progress.delete(index); }
      }, { concurrency: overwrite === undefined ? 4 : 1, signal: controller.signal, onState: state => { completed = state.completed; setUploadQueue(state); reportProgress(); } });
      addNotice("success", overwrite === undefined ? "Upload committed and verified." : "File overwritten; the previous version is retained.");
      await reload();
    } catch (error) {
      handleError(error, "Upload stopped. Files already committed remain available; check Transfers to resume unfinished files.");
      await reload();
    } finally {
      uploadController.current = undefined;
      setPending(false);
      setUploadProgress(undefined);
      setUploadQueue(undefined);
      setUploadStopping(false);
      if (uploadInput.current !== null) uploadInput.current.value = "";
      if (overwriteInput.current !== null) overwriteInput.current.value = "";
    }
  };

  const submitForm = async (event: SyntheticEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (form === undefined || pending) return;
    setPending(true);
    try {
      if (form === "folder") await api.createFolder(folderId, formName);
      else if (single !== undefined && form === "rename") await api.move(single.id, folderId, formName);
      else if (single !== undefined && form === "move") await api.move(single.id, destinationId, formName || undefined);
      else if (single !== undefined && form === "copy") await api.copy(single.id, destinationId, formName || undefined);
      addNotice("success", `${form[0]?.toUpperCase() ?? ""}${form.slice(1)} completed.`);
      setForm(undefined);
      setFormName("");
      setDestinationId("");
      await reload();
    } catch (error) {
      handleError(error);
    } finally {
      setPending(false);
    }
  };

  const trashSelected = async () => {
    setPending(true);
    try {
      for (const item of selectedItems) await api.trashResource(item.id);
      addNotice("success", `${String(selectedItems.length)} item(s) moved to reversible trash.`);
      setConfirmTrash(false);
      await reload();
    } catch (error) {
      handleError(error, "The selection could not be moved to trash.");
    } finally {
      setPending(false);
    }
  };

  const pasteClipboard = async (targetFolderId = folderId) => {
    if (clipboard === undefined || pending) return;
    setPending(true);
    try {
      if (clipboard.operation === "copy") await api.copy(clipboard.resource.id, targetFolderId);
      else await api.move(clipboard.resource.id, targetFolderId);
      addNotice("success", `${clipboard.resource.name} ${clipboard.operation === "copy" ? "copied" : "moved"} here.`);
      if (clipboard.operation === "cut") setClipboard(undefined);
      await reload();
    } catch (error) { handleError(error, "Paste could not be completed. Check for a name conflict or protected root."); }
    finally { setPending(false); }
  };

  const beginShare = (resource: Resource) => {
    setShareResource(resource);
    setShareMode(resource.type === "folder" ? "browse" : "download");
    setShareExpiresAt("");
    setSharePassword("");
    setShareError("");
  };

  const closeShareComposer = () => {
    setShareResource(undefined);
    setSharePassword("");
    setShareError("");
  };

  const createShare = async (event: SyntheticEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (shareResource === undefined || pending) return;
    setPending(true);
    setShareError("");
    try {
      const created = await api.createShare({
        resourceId: shareResource.id,
        mode: shareMode,
        ...(shareExpiresAt ? { expiresAt: new Date(shareExpiresAt).toISOString() } : {}),
        ...(sharePassword ? { password: sharePassword } : {}),
      });
      onShareCapabilityCreated(created.share.id, created.url);
      closeShareComposer();
      setShareDetails(undefined);
      await loadShares();
      try {
        await navigator.clipboard.writeText(created.url);
        addNotice("success", "Share created and its link copied.");
      } catch {
        addNotice("info", "Share created. Clipboard access was blocked; the link remains available in Shared.");
      }
    } catch (error) {
      if (error instanceof ApiError && error.code === "share_denied") {
        setShareError("This resource cannot be shared in its current state or security classification.");
      } else if (error instanceof ApiError && error.code === "invalid_request") {
        setShareError("Check the expiry date and keep the optional password within 128 characters.");
      } else {
        handleError(error, "The share could not be created.");
      }
    }
    finally { setPending(false); }
  };

  const revokeShare = async (share: ShareInfo) => {
    if (pending) return;
    setPending(true);
    try {
      const revoked = await api.revokeShare(share.id);
      setShareDetails(revoked);
      onShareCapabilityRevoked(share.id);
      await loadShares();
      addNotice("success", "Share revoked immediately.");
    } catch (error) { handleError(error, "The share could not be revoked."); }
    finally { setPending(false); }
  };

  const copyText = async (value: string) => {
    try { await navigator.clipboard.writeText(value); addNotice("success", "Share link copied."); }
    catch { addNotice("error", "Clipboard access was blocked. Select and copy the visible link manually."); }
  };

  const copyShareCapability = async (share: ShareInfo) => {
    try {
      let value = shareCapabilities[share.id];
      let replaced = false;
      if (value === undefined) {
        const capability = await api.shareCapability(share.id);
        value = capability.url;
        replaced = capability.replaced;
        onShareCapabilityCreated(share.id, value);
      }
      await navigator.clipboard.writeText(value);
      addNotice("success", replaced ? "The legacy share link was securely replaced and copied. Its previous URL is no longer active." : "Share link copied.");
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) onUnauthorized();
      else addNotice("error", "The share link could not be copied.");
    }
  };

  const extractArchive = async (resource: Resource) => {
    if (pending) return;
    setPending(true);
    try {
      const job = await api.extractArchive(resource.id);
      archiveStates.current.set(job.id, job.state);
      setArchiveJobs((current) => [job, ...current.filter((item) => item.id !== job.id)]);
      addNotice("info", `${resource.name} queued for extraction.`);
    } catch (error) { handleError(error, "The archive could not be queued for extraction."); }
    finally { setPending(false); }
  };

  const createArchive = async (event: SyntheticEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending || selectedItems.length === 0 || atStorageRoot) return;
    setPending(true);
    try {
      const job = await api.createArchive(folderId, selectedItems.map((item) => item.id), archiveName);
      archiveStates.current.set(job.id, job.state);
      setArchiveJobs((current) => [job, ...current.filter((item) => item.id !== job.id)]);
      setArchiveName("");
      addNotice("info", `${job.outputName} queued for creation.`);
    } catch (error) { handleError(error, "The ZIP archive could not be queued."); }
    finally { setPending(false); }
  };

  const contextAction = (action: ContextAction) => {
    const resource = contextMenu?.resource;
    setContextMenu(undefined);
    if (action === "paste") { void pasteClipboard(resource?.type === "folder" ? resource.id : folderId); return; }
    if (action === "folder") { setForm("folder"); setFormName(""); return; }
    if (action === "compress") {
      const suggested = selectedItems.length === 1 ? selectedItems[0]?.name.replace(/\.(zip|rar)$/i, "") ?? "archive" : "archive";
      setArchiveName(`${suggested}.zip`);
      return;
    }
    if (resource === undefined) return;
    if (action === "extract") { void extractArchive(resource); return; }
    if (action === "copy" || action === "cut") { setClipboard({ operation: action, resource }); addNotice("info", `${resource.name} ready to ${action}.`); return; }
    if (action === "download") { window.location.assign(resource.type === "file" ? downloadUrl(resource.id) : folderDownloadUrl(resource.id)); return; }
    if (action === "trash") { if (!modern) selectOnly(resource); setConfirmTrash(true); return; }
    if (action === "rename") { selectOnly(resource); setForm("rename"); setFormName(resource.name); return; }
    if (action === "open") { const resourceId = resource.id; if (resource.type === "folder") openFolder(resource); else if (previewable(resource)) setPreview(resource); else window.location.assign(downloadUrl(resourceId)); return; }
    if (action === "preview") { if (previewable(resource)) setPreview(resource); return; }
    if (action === "versions") { void showVersions(resource); return; }
    if (action === "overwrite") { selectOnly(resource); overwriteInput.current?.click(); return; }
    if (action === "move" || action === "copy-to") { selectOnly(resource); setForm(action === "move" ? "move" : "copy"); setDestinationId(folderId); setFormName(resource.name); return; }
    beginShare(resource);
  };

  const showVersions = async (resource: Resource) => {
    try {
      setVersions({ resource, items: (await api.versions(resource.id)).filter(version => version.state === "active") });
    } catch (error) {
      handleError(error, "Versions could not be loaded.");
    }
  };

  const restoreSelectedVersion = async () => {
    if (versions === undefined || restoreVersion === undefined) return;
    setPending(true);
    try {
      await api.restoreVersion(versions.resource.id, restoreVersion.id);
      addNotice("success", "Version restored; the replaced current file was archived.");
      setRestoreVersion(undefined);
      setVersions(undefined);
      await reload();
    } catch (error) {
      handleError(error, "Version restore failed.");
    } finally {
      setPending(false);
    }
  };

  const drop = (event: DragEvent) => {
    event.preventDefault();
    dragDepth.current = 0;
    setDraggingFiles(false);
    if (modern && loading) {
      addNotice("info", "Wait for this folder to finish loading before uploading.");
      return;
    }
    if (folderUnavailable) return;
    if (atStorageRoot) {
      addNotice("error", "Create or open a folder first. Files cannot be stored directly in the Saturn root.");
      return;
    }
    const dropped = droppedPayload(event.dataTransfer);
    if (dropped.directoryCount > 0) addNotice("info", skippedDirectoryMessage(dropped.directoryCount));
    if (dropped.files.length > 0) void performUpload(dropped.files);
  };

  return (
    <section className={`workspace ${modern ? "storage-new" : "storage-workspace"} ${embeddedInHouse ? "storage-workspace--in-house" : ""} ${draggingFiles ? "storage-workspace--drop" : ""}`} aria-labelledby={embeddedInHouse ? undefined : "workspace-title"} aria-label={embeddedInHouse ? "Drop Point storage" : undefined} onDragEnter={(event) => { if (!event.dataTransfer.types.includes("Files")) return; event.preventDefault(); dragDepth.current += 1; setDraggingFiles(true); }} onDragLeave={() => { dragDepth.current = Math.max(0, dragDepth.current - 1); if (dragDepth.current === 0) setDraggingFiles(false); }} onDragOver={(event) => { if (event.dataTransfer.types.includes("Files")) { event.preventDefault(); event.dataTransfer.dropEffect = atStorageRoot || modern && (loading || folderUnavailable) || !dropContainsUploadableFiles(event.dataTransfer) ? "none" : "copy"; } }} onDropCapture={() => { dragDepth.current = 0; setDraggingFiles(false); }} onDrop={drop}>
      {modern ? <header className="storage-new-head">
        <div><p className="storage-new-kicker">Storage new · {routeSegments.length === 0 ? "All folders" : "Folder"}</p><h1 id="workspace-title">{routeSegments.length === 0 ? "Your storage" : folder?.name ?? routeSegments.at(-1) ?? "Storage"}</h1><p>Files, backups and synchronized folders in one place.</p></div>
        <div className="storage-new-actions"><button type="button" onClick={() => { setForm("folder"); setFormName(""); }} disabled={pending || folderUnavailable || loading}>New folder</button><button className="storage-new-primary" type="button" onClick={() => uploadInput.current?.click()} disabled={pending || atStorageRoot || folderUnavailable || loading}>{uploadProgress === undefined ? "Upload files" : `Uploading ${String(Math.round(uploadProgress * 100))}%`}</button></div>
        {uploadProgress === undefined ? null : <p className="storage-new-progress" role="status">Uploading {String(Math.round(uploadProgress * 100))}% · committing to this folder</p>}
      </header> : embeddedInHouse ? null : <header className="workspace__head">
        <div>
          <p className="eyebrow">Owner workspace</p>
          <h1 id="workspace-title" className="page-title">{title}</h1>
        </div>
        {uploadProgress === undefined ? null : <div className="upload-progress" role="status">Uploading {Math.round(uploadProgress * 100)}%</div>}
      </header>}
      {uploadQueue === undefined ? null : <div role="status" className="upload-queue-status"><span>{uploadQueue.completed} of {uploadQueue.total} committed · {uploadQueue.active} active · {uploadQueue.queued} queued</span><button type="button" disabled={uploadStopping} onClick={() => { setUploadStopping(true); uploadController.current?.abort(); }}>{uploadStopping ? "Stopping uploads…" : "Stop uploads"}</button></div>}
      <div className="storage-browserbar">
        <div className="storage-path-summary">
          {modern && storageHistory !== undefined ? <div className="storage-new-location">
            <StorageNewNavigation {...storageHistory} canUp={routeSegments.length > 0} onUp={() => onPathChange(routeSegments.slice(0, -1))} busy={pending || loading} />
            <nav className="breadcrumbs" aria-label="Folder breadcrumbs">
              {breadcrumbs.map((item, index) => <button type="button" key={`${item.id}-${String(index)}`} onClick={() => navigateBreadcrumb(index)}>{item.name}</button>)}
              <span>{folder?.id === initialFolderId ? "root" : folder?.name ?? routeSegments.at(-1) ?? title}</span>
            </nav>
          </div> :
          <nav className="breadcrumbs" aria-label="Folder breadcrumbs">
            {embeddedInHouse ? <><span className="breadcrumbs__boundary">root</span><span className="breadcrumbs__separator" aria-hidden="true">›</span></> : null}
            {breadcrumbs.map((item, index) => <button type="button" key={`${item.id}-${String(index)}`} onClick={() => navigateBreadcrumb(index)}>{item.name}</button>)}
            <span>{folder?.id === initialFolderId ? initialFolderId === ROOT_RESOURCE_ID ? "root" : title.toLocaleLowerCase() : folder?.name ?? routeSegments.at(-1) ?? title}</span>
          </nav>}
          <p className="storage-meta" aria-live="polite">{String(visible.length)} items · {String(selectedItems.length)} selected · {formatStorageBytes(visibleSizeBytes)}{embeddedInHouse && uploadProgress !== undefined ? ` · uploading ${String(Math.round(uploadProgress * 100))}%` : ""}</p>
        </div>
        <label className="search-control storage-search">
          <span className="sr-only">Search storage</span>
          <input type="search" aria-label={modern ? "Search storage" : undefined} value={search} onChange={(event) => setSearch(event.target.value)} placeholder={childPage.nextOffset !== null || childPage.offset > 0 ? "Search this page" : "Search"} />
        </label>
        {embeddedInHouse || modern ? null : <button className="button storage-upload" type="button" onClick={() => uploadInput.current?.click()} disabled={pending || atStorageRoot || folderUnavailable || loading}>Upload here</button>}
        <input ref={uploadInput} aria-label="Choose files to upload" className="visually-hidden-input" type="file" multiple onChange={(event) => void performUpload([...event.target.files ?? []])} />
      </div>
      <div className="storage-folder-content">
      <nav aria-label="Folder pages" className="storage-folder-pages"><button type="button" disabled={pending || loading || childPage.offset === 0} onClick={() => void changePage("previous")}>Previous page</button><span>Page {Math.floor(childPage.offset / 500) + 1} · {items.length} items shown</span><button type="button" disabled={pending || loading || childPage.nextOffset === null} onClick={() => void changePage("next")}>Next page</button>{childPage.nextOffset !== null || childPage.offset > 0 ? <small>Search and sorting apply to this page.</small> : null}</nav>
      <input ref={overwriteInput} aria-label="Choose replacement file" className="visually-hidden-input" type="file" onChange={(event) => { if (single !== undefined) void performUpload([...event.target.files ?? []], single); }} />
      <UploadRecoveryPanel channel="owner" scopeId={folderId} disabled={pending || loading || folderUnavailable} onBusy={setPending} onRecovered={() => { void reload(); }} />
      <UploadTreePanel scope={{kind:"owner",rootId:folderId}} limits={limits} disabled={pending || loading || folderUnavailable} onBusy={setPending} onStored={() => { void reload(); }} />
      {modern ? null : <div className="selection-bar storage-selection-bar" role="toolbar" aria-label="Selection actions">
        <span>{clipboard === undefined ? selectedItems.length === 0 ? "No selection" : `${String(selectedItems.length)} selected` : `${clipboard.operation === "copy" ? "Copy" : "Cut"}: ${clipboard.resource.name}`}</span>
        <button type="button" disabled={single === undefined} onClick={() => { if (single?.type === "folder") openFolder(single); }}>Open</button>
        <button type="button" disabled={single === undefined} onClick={() => { if (single !== undefined) window.location.assign(single.type === "file" ? downloadUrl(single.id) : folderDownloadUrl(single.id)); }}>Download</button>
        <button type="button" disabled={!previewable(single)} onClick={() => { if (previewable(single)) setPreview(single); }}>Preview</button>
        <button type="button" disabled={single?.type !== "file"} onClick={() => { if (single !== undefined) void showVersions(single); }}>Versions</button>
        <button type="button" disabled={single?.type !== "file" || pending} onClick={() => overwriteInput.current?.click()}>Overwrite</button>
        <button type="button" disabled={single === undefined || singleProtectedRoot} onClick={() => { if (single !== undefined) { setForm("rename"); setFormName(single.name); } }}>Rename</button>
        <button type="button" disabled={single === undefined || singleProtectedRoot} onClick={() => { if (single !== undefined) { setForm("move"); setDestinationId(folderId); setFormName(single.name); } }}>Move</button>
        <button type="button" disabled={single === undefined || singleProtectedRoot} onClick={() => { if (single !== undefined) { setForm("copy"); setDestinationId(folderId); setFormName(single.name); } }}>Copy</button>
        <button type="button" disabled={clipboard === undefined || pending} onClick={() => void pasteClipboard()}>Paste</button>
        <button type="button" disabled={single === undefined} onClick={() => { if (single !== undefined) beginShare(single); }}>Share</button>
        <button className="danger-link" type="button" disabled={selectedItems.length === 0 || selectedProtectedRoot} onClick={() => setConfirmTrash(true)}>Trash</button>
      </div>}
      {modern ? <>
        <div className="storage-new-sort" aria-label="Sort storage"><span>Files and folders</span><div><SortButton field="name" activeField={sort.field} direction={sort.direction} onChange={changeSort}>Name</SortButton><SortButton field="modified" activeField={sort.field} direction={sort.direction} onChange={changeSort}>Modified</SortButton><SortButton field="size" activeField={sort.field} direction={sort.direction} onChange={changeSort}>Size</SortButton></div></div>
        <StorageNewGrid items={visible} selected={selected} loading={loading} error={pathError} emptyMessage={search.trim() ? "No matching items. Try another search." : atStorageRoot ? "No folders yet. Create a folder to start storing files." : "This folder is empty. Create a folder or upload files."} shares={activeShareByResource} pending={pending} kind={resourceKind} icon={(kind) => <FileKindIcon kind={kind} />} size={formatStorageBytes} date={formatStorageDate} onSelect={selectResource} canPreview={previewable} onOpen={(item) => { const id = item.id; if (item.type === "folder") openFolder(item); else if (previewable(item)) setPreview(item); else window.location.assign(downloadUrl(id)); }} onMenu={openContextMenu} onKeyboardMenu={(item, x, y) => { if (pending || loading || folderUnavailable) return; if (item !== undefined && !selected.has(item.id)) selectOnly(item); setContextMenu({ x, y, ...(item === undefined ? {} : { resource: item }) }); }} onShare={setShareDetails} onRetry={() => setPathAttempt((attempt) => attempt + 1)} onDelete={() => { if (selectedItems.length > 0 && !selectedProtectedRoot) setConfirmTrash(true); }} />
      </> : <div className="collection storage-collection" tabIndex={0} onContextMenu={(event) => openContextMenu(event)} onKeyDown={(event) => { if (event.key === "Delete" && selectedItems.length > 0 && !selectedProtectedRoot) setConfirmTrash(true); }}>
        <div className="file-row file-row--head storage-file-row">
          <SortButton field="name" activeField={sort.field} direction={sort.direction} onChange={changeSort}>Name</SortButton>
          <SortButton field="modified" activeField={sort.field} direction={sort.direction} onChange={changeSort}>Modified</SortButton>
          <SortButton field="size" activeField={sort.field} direction={sort.direction} onChange={changeSort}>Size</SortButton>
          <span>Shared status</span>
        </div>
        {loading ? <p className="empty-state">Loading folder…</p> : pathError ? <p className="empty-state" role="alert">{pathError}</p> : visible.length === 0 ? <p className="empty-state">{atStorageRoot ? "No root folders are available. Create one to get started." : "No matching items. Drop files here or create a folder."}</p> : visible.map((item) => (
          <div className={`file-row storage-file-row ${item.type === "folder" ? "file-row--folder" : ""} ${selected.has(item.id) ? "file-row--selected" : ""}`} key={item.id} onClick={(event) => { if ((event.target as HTMLElement).closest("button, input") === null) selectResource(item, event.ctrlKey || event.metaKey, event.shiftKey); }} onContextMenu={(event) => { event.stopPropagation(); openContextMenu(event, item); }} onDoubleClick={() => item.type === "folder" ? openFolder(item) : previewable(item) ? setPreview(item) : undefined} onKeyDown={(event) => { if ((event.key === "F10" && event.shiftKey) || event.key === "ContextMenu") { const bounds = event.currentTarget.getBoundingClientRect(); setContextMenu({ x: bounds.left + 40, y: bounds.top + 30, resource: item }); } }}>
            <input
              className="file-row__selector"
              type="checkbox"
              aria-label={`Select ${item.name}`}
              checked={selected.has(item.id)}
              readOnly
              onClick={(event) => selectResource(item, true, event.shiftKey)}
            />
            <button className="file-name" type="button" onClick={(event) => selectResource(item, event.ctrlKey || event.metaKey, event.shiftKey)}>
              <ResourceVisual resource={item} /><span className="file-name__label">{item.name}</span>
            </button>
            <time dateTime={item.updatedAt}>{formatStorageDate(item.updatedAt)}</time>
            <span>{item.type === "folder" && item.sizeBytes === 0 ? "—" : formatStorageBytes(item.sizeBytes)}</span>
            {activeShareByResource.get(item.id) === undefined ? <span className="share-status share-status--private">Private</span> : <button className="share-status share-status--active" type="button" onClick={() => setShareDetails(activeShareByResource.get(item.id))}>[ Shared ]</button>}
          </div>
        ))}
      </div>}
      </div>
      {activeArchiveJobs.length === 0 ? null : <div className="storage-archive-jobs" role="status">{activeArchiveJobs.map((job) => <span key={job.id}>{job.kind === "extract" ? "Extracting" : "Compressing"} {job.outputName} · {job.state}</span>)}</div>}
      <p className="drop-hint">{modern && folderUnavailable ? "File actions will be available when this folder has loaded." : atStorageRoot ? "Create arbitrary folders here, then open one to upload files. Preinstalled system folders cannot be renamed, copied, moved or deleted." : "Drag and drop files anywhere in this workspace to upload into the current folder."}</p>
      {draggingFiles ? <div className={`storage-drop-overlay ${atStorageRoot ? "storage-drop-overlay--blocked" : ""}`} aria-hidden="true"><strong>{atStorageRoot ? "OPEN A FOLDER" : "UPLOAD HERE"}</strong><span>{atStorageRoot ? "Files cannot be stored directly in root" : folder?.name ?? title}</span></div> : null}

      {form === undefined ? null : (
        <Dialog title={modernFolderForm ? "New folder" : form === "folder" ? "Create folder" : `${form[0]?.toUpperCase() ?? ""}${form.slice(1)} ${single?.name ?? "item"}`} className={modernFolderForm ? "storage-new-dialog storage-new-folder-dialog" : ""} {...(modernFolderForm ? { initialFocus: "input" } : {})} onClose={() => setForm(undefined)}>
          <form className="dialog-form" onSubmit={(event) => void submitForm(event)}>
            {modernFolderForm ? <><p className="storage-new-folder-intro">Add a folder to organize your files.</p><div className="storage-new-folder-location"><span>Create in</span><strong>{["root", ...routeSegments].join(" / ")}</strong></div></> : null}
            {form === "move" || form === "copy" ? (
              <label>Destination folder ID<input value={destinationId} onChange={(event) => setDestinationId(event.target.value)} required autoComplete="off" /></label>
            ) : null}
            <label>{form === "folder" ? "Folder name" : "Name"}<input value={formName} onChange={(event) => setFormName(event.target.value)} {...(modernFolderForm ? { placeholder: "e.g. Project materials" } : {})} required autoComplete="off" autoFocus={!modernFolderForm} /></label>
            <div className="dialog__actions"><button className="button" type="button" onClick={() => setForm(undefined)}>Cancel</button><button className="button button--primary" type="submit" disabled={pending || modernFolderForm && !formName.trim()}>{modernFolderForm ? pending ? "Creating…" : "Create folder" : "Apply"}</button></div>
          </form>
        </Dialog>
      )}
      {archiveName === "" ? null : <Dialog title="Compress to ZIP" description={`${String(selectedItems.length)} selected item(s) will be archived by a background worker.`} onClose={() => setArchiveName("")}><form className="dialog-form" onSubmit={(event) => void createArchive(event)}><label>Archive name<input value={archiveName} onChange={(event) => setArchiveName(event.target.value)} required maxLength={255} autoComplete="off" autoFocus /></label><div className="dialog__actions"><button className="button" type="button" onClick={() => setArchiveName("")}>Cancel</button><button className="button button--primary" type="submit" disabled={pending || atStorageRoot}>Create ZIP</button></div></form></Dialog>}
      {confirmTrash ? <ConfirmDialog title="Move selection to trash" description={`${String(selectedItems.length)} item(s) will leave this folder. Bytes remain stored and can be restored until retention expires.`} confirmLabel="Move to trash" danger pending={pending} onConfirm={() => void trashSelected()} onClose={() => setConfirmTrash(false)} /> : null}
      {versions === undefined ? null : (
        <Dialog title={`Versions — ${versions.resource.name}`} description="Restoring a version archives the current bytes first." onClose={() => setVersions(undefined)}>
          <div className="version-list">
            {versions.items.length === 0 ? <p className="empty-state">No historical versions.</p> : versions.items.map((version) => (
              <div className="version-row" key={version.id}>
                <div><strong>{version.reason}</strong><span>{new Date(version.createdAt).toLocaleString()} · {formatBytes(version.sizeBytes)}</span></div>
                <button className="button" type="button" onClick={() => setRestoreVersion(version)}>Restore</button>
              </div>
            ))}
          </div>
        </Dialog>
      )}
      {restoreVersion === undefined ? null : <ConfirmDialog title="Restore historical version" description="The selected version becomes current. The current bytes are archived as another reversible version." confirmLabel="Restore version" pending={pending} onConfirm={() => void restoreSelectedVersion()} onClose={() => setRestoreVersion(undefined)} />}
      {preview === undefined ? null : <QuickPreview resource={preview} onClose={() => setPreview(undefined)} />}
      {contextMenu === undefined ? null : <ResourceContextMenu state={contextMenu} canPaste={clipboard !== undefined} canCompress={selectedItems.length > 0 && !atStorageRoot} canExtract={contextMenu.resource !== undefined && resourceKind(contextMenu.resource) === "archive"} protectedRoot={contextMenu.resource !== undefined && PROTECTED_ROOT_RESOURCE_IDS.has(contextMenu.resource.id)} modern={modern} canPreview={previewable(contextMenu.resource)} canTrashSelection={selectedItems.length > 0 && !selectedProtectedRoot} pending={pending} onAction={contextAction} onClose={() => setContextMenu(undefined)} />}
      {shareResource === undefined ? null : <Dialog title={`Share — ${shareResource.name}`} description="Create a read-only capability. Expiry and password are optional." onClose={closeShareComposer}><form className="dialog-form" onSubmit={(event) => void createShare(event)}>
        <label>Access<select value={shareMode} onChange={(event) => setShareMode(event.target.value as ShareInfo["mode"])}>{shareResource.type === "file" ? <><option value="view">View</option><option value="download">Download</option></> : <><option value="browse">Browse</option><option value="download_folder">Browse + download all</option></>}</select></label>
        <label>Expires<input type="datetime-local" value={shareExpiresAt} min={new Date().toISOString().slice(0, 16)} onChange={(event) => setShareExpiresAt(event.target.value)} /></label>
        <label>Password<input type="password" value={sharePassword} maxLength={128} onChange={(event) => setSharePassword(event.target.value)} autoComplete="new-password" placeholder="Off" /></label>
        {shareError ? <p className="form-error" role="alert">{shareError}</p> : null}
        <div className="dialog__actions"><button className="button" type="button" onClick={closeShareComposer}>Cancel</button><button className="button button--primary" type="submit" disabled={pending}>Create share</button></div>
      </form></Dialog>}
      {shareDetails === undefined ? null : <Dialog title={modern ? "Shared access" : "Share"} {...(modern ? {} : { description: shareDetails.resourceName })} className={modern ? "storage-new-dialog storage-new-share-dialog" : ""} onClose={() => setShareDetails(undefined)}>{modern ? <StorageNewShareDetails share={shareDetails} url={shareCapabilities[shareDetails.id]} pending={pending} access={formatShareAccess(shareDetails.mode)} onCopy={() => shareCapabilities[shareDetails.id] === undefined ? copyShareCapability(shareDetails) : copyText(shareCapabilities[shareDetails.id] ?? "")} onRevoke={() => void revokeShare(shareDetails)} /> : <div className="share-details">
        {shareCapabilities[shareDetails.id] === undefined ? <div className="share-link-field"><p className="muted">Load and copy this link. Legacy hash-only records are securely replaced once because their original token cannot be recovered.</p><button className="button" type="button" disabled={pending || shareDetails.state !== "active"} onClick={() => void copyShareCapability(shareDetails)}>Copy link</button></div> : <div className="share-link-field"><input aria-label="Share link" value={shareCapabilities[shareDetails.id]} readOnly /><button className="button" type="button" onClick={() => void copyText(shareCapabilities[shareDetails.id] ?? "")}>Copy</button></div>}
        <dl><div><dt>Access</dt><dd>{shareDetails.mode.replace("_", " ")}</dd></div><div><dt>Expires</dt><dd>{shareDetails.expiresAt === undefined ? "None" : new Date(shareDetails.expiresAt).toLocaleString()}</dd></div><div><dt>Password</dt><dd>{shareDetails.locked ? "On" : "Off"}</dd></div><div><dt>Status</dt><dd>{shareDetails.state}</dd></div></dl>
        <div className="dialog__actions"><button className="button button--danger" type="button" disabled={pending || shareDetails.state !== "active"} onClick={() => void revokeShare(shareDetails)}>Revoke</button></div>
      </div>}</Dialog>}
    </section>
  );
}

function InternalDropUploader({ health, limits, addNotice, onUnauthorized, onStored }: { readonly health: GatewayState; readonly limits: TransferLimits; readonly addNotice: (kind: Notice["kind"], message: string) => void; readonly onUnauthorized: () => void; readonly onStored: () => void }) {
  const [jobs, setJobs] = useState<DropUploadJob[]>([]);
  const batchController = useRef<AbortController | undefined>(undefined);
  const [queue, setQueue] = useState<UploadQueueState | undefined>();
  const [session, setSession] = useState<DropSessionInfo | undefined>();
  const [pending, setPending] = useState(false);
  const [dragging, setDragging] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const sessionExpiresAt = useRef(0);
  const sessionChannelId = useRef<string | undefined>(undefined);
  const dragDepth = useRef(0);
  const uploadControllers = useRef(new Map<string, AbortController>());
  const [cancelling, setCancelling] = useState<ReadonlySet<string>>(new Set());
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; batchController.current?.abort(); for (const controller of uploadControllers.current.values()) controller.abort(); }; }, []);
  useEffect(() => {
    const expected = expectedDropChannelId();
    if (expected === undefined) return;
    const lifecycle = { stopped: false };
    const stopped = () => lifecycle.stopped;
    void dropApi.session().then(async value => {
      if (stopped() || value.channelId !== expected) return;
      sessionChannelId.current = value.channelId; sessionExpiresAt.current = new Date(value.expiresAt).getTime(); setSession(value);
      const uploads = await dropApi.uploads(undefined, value.channelId);
      if (!stopped()) setJobs(uploads.map(upload => ({ id: upload.id, name: upload.filename ?? "Upload", progress: upload.expectedSize === 0 ? 1 : upload.receivedSize / upload.expectedSize, state: upload.state })));
    }).catch(() => undefined);
    return () => { lifecycle.stopped = true; };
  }, []);
  const waitingForStorage = jobs.some(job => ["buffered", "transferring", "verifying", "unknown"].includes(job.state));
  const storedCallback = useRef(onStored);
  storedCallback.current = onStored;
  const seenStored = useRef(new Set<string>());
  useEffect(() => {
    if (!waitingForStorage) return;
    const lifecycle = { stopped: false, inFlight: false };
    const stopped = () => lifecycle.stopped;
    const refresh = async () => {
      if (lifecycle.inFlight || stopped()) return;
      lifecycle.inFlight = true;
      try {
        const uploads = await dropApi.uploads(AbortSignal.timeout(5_000));
        if (stopped()) return;
        const statuses = new Map(uploads.map(upload => [upload.id, upload]));
        setJobs(current => current.map(job => { const status = statuses.get(job.id); return status === undefined ? job : { ...job, progress: status.expectedSize === 0 ? 1 : status.receivedSize / status.expectedSize, state: status.state }; }));
        const newlyStored = uploads.filter(upload => upload.state === "stored" && !seenStored.current.has(upload.id));
        newlyStored.forEach(upload => seenStored.current.add(upload.id));
        if (newlyStored.length > 0) storedCallback.current();
      } catch { /* Keep known receipts; a later refresh can reconcile unknown state. */ }
      finally { lifecycle.inFlight = false; }
    };
    const timer = window.setInterval(() => { void refresh(); }, 1_000);
    return () => { lifecycle.stopped = true; window.clearInterval(timer); };
  }, [waitingForStorage]);
  const upload = async (files: readonly File[]) => {
    if (files.length === 0 || pending || batchController.current !== undefined) return;
    const batch = new AbortController();
    batchController.current = batch;
    setPending(true);
    try {
      if (sessionExpiresAt.current <= Date.now() + 5_000) {
        const openedSession = await api.openInternalDropSession();
        sessionExpiresAt.current = new Date(openedSession.expiresAt).getTime();
        sessionChannelId.current = openedSession.channelId;
        rememberDropChannel(openedSession.channelId);
        setSession(openedSession);
      }
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) onUnauthorized();
      else addNotice("error", "The in-house Drop buffer could not be opened.");
      setPending(false);
      batchController.current = undefined;
      return;
    }
    let failed = 0;
    let accepted = 0;
    try { await runUploadQueue(files, async (file, _index, queueSignal) => {
      const id = `local-${crypto.randomUUID()}`;
      let uploadId: string = id;
      const controller = new AbortController();
      uploadControllers.current.set(id, controller);
      setJobs((current) => [...current, { id, name: file.name, progress: 0, state: "creating" }]);
      try {
        const result = await uploadDropFile(file, (progress) => setJobs((current) => current.map((job) => job.id === uploadId ? { ...job, progress } : job)), {
          ...(sessionChannelId.current === undefined ? {} : { channelId: sessionChannelId.current }),
          signal: AbortSignal.any([controller.signal, queueSignal]),
          onCreated: (created) => { uploadId = created.id; uploadControllers.current.delete(id); uploadControllers.current.set(uploadId, controller); setJobs((current) => current.map((job) => job.id === id ? { ...job, id: uploadId, state: created.state } : job)); },
        });
        accepted += 1;
        setJobs((current) => current.map((job) => job.id === uploadId && !["stored", "cancelled"].includes(job.state) ? { ...job, progress: 1, state: result.state } : job));
        if (result.state === "stored") { seenStored.current.add(result.id); onStored(); }
      } catch (error) {
        const remote = uploadId === id ? undefined : await dropApi.status(uploadId, AbortSignal.timeout(5_000)).catch(() => undefined);
        setJobs(current => current.map(job => job.id === uploadId ? { ...job, state: remote?.state ?? "unknown" } : job));
        if (controller.signal.aborted && !queueSignal.aborted) return;
        failed += 1;
        if (error instanceof ApiError && error.status === 401) onUnauthorized();
        throw error;
      } finally { uploadControllers.current.delete(id); uploadControllers.current.delete(uploadId); }
    }, { signal: batch.signal, onState: setQueue }); }
    catch { addNotice("error", "Uploads stopped. Stored files remain available; buffered files may still reach storage. Check unknown results before retrying."); }
    finally { batchController.current = undefined; setQueue(undefined); setPending(false); if (input.current !== null) input.current.value = ""; }
    if (failed > 0) addNotice("error", `${String(failed)} upload result(s) require a server status check.`);
    if (accepted > 0) addNotice("success", `${String(accepted)} file(s) entered the in-house Drop buffer.`);
  };
  const cancel = async (id: string) => {
    if (cancelling.has(id)) return;
    setCancelling((current) => new Set([...current, id]));
    uploadControllers.current.get(id)?.abort();
    try { const value = await dropApi.cancel(id); setJobs((current) => current.map((job) => job.id === id ? { ...job, state: value.state } : job)); }
    catch {
      const status = await dropApi.status(id).catch(() => undefined);
      if (status !== undefined) setJobs((current) => current.map((job) => job.id === id ? { ...job, state: status.state } : job));
      addNotice("error", "This upload could not be removed. Its current server state is shown in the queue.");
    } finally { setCancelling((current) => { const next = new Set(current); next.delete(id); return next; }); }
  };
  const acceptDrop = (dataTransfer: DataTransfer) => {
    const dropped = droppedPayload(dataTransfer);
    if (dropped.directoryCount > 0) addNotice("info", skippedDirectoryMessage(dropped.directoryCount));
    if (dropped.files.length > 0) void upload(dropped.files);
  };
  return <aside className={`internal-drop ${dragging ? "internal-drop--dragging" : ""}`} aria-labelledby="internal-drop-title" onDragEnter={(event) => { if (!event.dataTransfer.types.includes("Files")) return; event.preventDefault(); event.stopPropagation(); dragDepth.current += 1; setDragging(true); }} onDragLeave={(event) => { event.stopPropagation(); dragDepth.current = Math.max(0, dragDepth.current - 1); if (dragDepth.current === 0) setDragging(false); }} onDragOver={(event) => { if (event.dataTransfer.types.includes("Files")) { event.preventDefault(); event.stopPropagation(); event.dataTransfer.dropEffect = dropContainsUploadableFiles(event.dataTransfer) ? "copy" : "none"; } }} onDropCapture={() => { dragDepth.current = 0; setDragging(false); }} onDrop={(event) => { event.preventDefault(); event.stopPropagation(); dragDepth.current = 0; setDragging(false); acceptDrop(event.dataTransfer); }}>
    <h2 id="internal-drop-title" className="internal-drop__title">saturn drop point</h2>
    <div className="drop-public-notice"><strong>Upload only Gateway</strong><p>This page cannot list Saturn contents. Only files selected in this session appear here.</p></div>
    <div className="drop-session-status"><span>Drop code status:</span><strong>none</strong></div>
    <DropReachability state={health} />
    <div className={`drop-upload-stage ${jobs.length > 0 ? "drop-upload-stage--with-jobs" : ""}`}>
      <button className="drop-target" type="button" disabled={pending} onClick={() => input.current?.click()}><span>{dragging ? "Release to upload" : "Drop and drag files here"}</span><small>Up to {limits.maxFiles.toLocaleString()} items and {formatBytes(limits.maxBytes)} total</small></button>
      <input ref={input} className="visually-hidden-input" type="file" multiple aria-label="Choose files for in-house Drop" onChange={(event) => void upload([...event.target.files ?? []])} />
      {queue === undefined ? null : <p role="status">{queue.active} active · {queue.queued} queued <button type="button" onClick={() => batchController.current?.abort()}>Stop uploads</button></p>}
      <DropUploadJobs jobs={jobs} label="In-house upload queue" cancelling={cancelling} canRemove={job => ["reserved", "uploading", "buffered"].includes(job.state) && (!pending || uploadControllers.current.has(job.id) || job.state === "buffered")} onRemove={id => void cancel(id)} />
      {session === undefined ? null : <UploadRecoveryPanel channel="drop" scopeId={session.channelId} disabled={pending} onBusy={setPending} onRecovered={onStored} />}
      {session === undefined ? null : <UploadTreePanel scope={{kind:"drop",channelId:session.channelId}} limits={session} disabled={pending} onBusy={setPending} onStored={onStored} />}
    </div>
  </aside>;
}

function InHouseDropView({ preferences, health, routeSegments, onPathChange, shareCapabilities, onShareCapabilityCreated, onShareCapabilityRevoked, addNotice, onUnauthorized }: {
  readonly preferences: Pick<OwnerPreferences, "maximumTransferItems" | "maximumUploadFileGiB">;
  readonly health: GatewayState;
  readonly routeSegments: readonly string[];
  readonly onPathChange: (segments: readonly string[], replace?: boolean) => void;
  readonly shareCapabilities: Readonly<Record<string, string>>;
  readonly onShareCapabilityCreated: (id: string, url: string) => void;
  readonly onShareCapabilityRevoked: (id: string) => void;
  readonly addNotice: (kind: Notice["kind"], message: string) => void;
  readonly onUnauthorized: () => void;
}) {
  const [storageRevision, setStorageRevision] = useState(0);
  return <section className="workspace in-house-drop" aria-labelledby="in-house-drop-title">
    <header className="workspace__head"><h1 id="in-house-drop-title" className="page-title">drop point</h1></header>
    <div className="in-house-drop__body">
      <FilesView preferences={preferences} embeddedInHouse refreshKey={storageRevision} initialFolderId={DROP_POINT_RESOURCE_ID} title="Drop Point" routeSegments={routeSegments} onPathChange={onPathChange} shareCapabilities={shareCapabilities} onShareCapabilityCreated={onShareCapabilityCreated} onShareCapabilityRevoked={onShareCapabilityRevoked} addNotice={addNotice} onUnauthorized={onUnauthorized} />
      <InternalDropUploader health={health} limits={preferenceTransferLimits(preferences)} addNotice={addNotice} onUnauthorized={onUnauthorized} onStored={() => setStorageRevision((current) => current + 1)} />
    </div>
  </section>;
}

function TrashView({ retentionDays, addNotice, onUnauthorized }: { readonly retentionDays: number; readonly addNotice: (kind: Notice["kind"], message: string) => void; readonly onUnauthorized: () => void }) {
  const [items, setItems] = useState<readonly Resource[]>([]);
  const [search, setSearch] = useState("");
  const [expanded, setExpanded] = useState<string | undefined>();
  const [restoreCandidate, setRestoreCandidate] = useState<Resource | undefined>();
  const [purgeCandidate, setPurgeCandidate] = useState<Resource | undefined>();
  const [sort, setSort] = useState<{ readonly field: SortField; readonly direction: SortDirection }>({ field: "modified", direction: "descending" });
  const [pending, setPending] = useState(false);
  const [loading, setLoading] = useState(true);
  const load = async () => {
    setLoading(true);
    try { setItems(await api.trash()); } catch (error) { if (error instanceof ApiError && error.status === 401) onUnauthorized(); else addNotice("error", "Trash could not be loaded."); }
    finally { setLoading(false); }
  };
  useEffect(() => { void load(); }, []);
  const visible = useMemo(() => {
    const query = search.trim().toLocaleLowerCase();
    return items
      .filter((item) => [item.name, item.trashedFromName ?? "", item.storagePath, item.type].some((value) => value.toLocaleLowerCase().includes(query)))
      .sort((left, right) => compareResources(left, right, sort.field, sort.direction));
  }, [items, search, sort]);
  const visibleSizeBytes = visible.reduce((total, item) => total + item.sizeBytes, 0);
  const changeSort = (field: SortField) => setSort((current) => current.field === field
    ? { field, direction: current.direction === "ascending" ? "descending" : "ascending" }
    : { field, direction: field === "name" ? "ascending" : "descending" });
  const restore = async () => {
    if (restoreCandidate === undefined) return;
    const candidate = restoreCandidate;
    setPending(true);
    try {
      await api.restoreResource(candidate.id);
      setItems((current) => current.filter((item) => item.id !== candidate.id));
      setExpanded((current) => current === candidate.id ? undefined : current);
      setRestoreCandidate(undefined);
      addNotice("success", `${candidate.trashedFromName ?? candidate.name} restored to its original folder.`);
      await load();
    }
    catch (error) { if (error instanceof ApiError && error.status === 401) onUnauthorized(); else addNotice("error", "Restore failed; no bytes were discarded."); }
    finally { setPending(false); }
  };
  const purge = async () => {
    if (purgeCandidate === undefined) return;
    const candidate = purgeCandidate;
    setPending(true);
    try {
      await api.purgeTrashResource(candidate.id);
      setItems((current) => current.filter((item) => item.id !== candidate.id));
      setExpanded((current) => current === candidate.id ? undefined : current);
      setPurgeCandidate(undefined);
      addNotice("success", `${candidate.trashedFromName ?? candidate.name} permanently deleted.`);
      await load();
    }
    catch (error) {
      if (error instanceof ApiError && error.status === 401) onUnauthorized();
      else if (error instanceof ApiError && (error.status === 409 || error.status === 423)) {
        setPurgeCandidate(undefined);
        addNotice("info", "Permanent deletion is already running. Saturn will remove the item from Trash when it completes.");
        window.setTimeout(() => { void load(); }, 2_000);
      }
      else addNotice("error", "Permanent deletion failed. Saturn will safely retry the recorded operation on the next request.");
    }
    finally { setPending(false); }
  };
  return (
    <section className="workspace trash-workspace" aria-labelledby="trash-title">
      <header className="workspace__head"><h1 className="page-title" id="trash-title">trash</h1></header>
      <div className="trash-workspace__body">
        <div className="trash-command-bar">
          <div className="trash-path-summary"><span>reversible trash</span><p className="storage-meta" aria-live="polite">{String(visible.length)} items · {formatStorageBytes(visibleSizeBytes)} · {String(retentionDays)}-day retention</p></div>
          <label className="search-control storage-search trash-search">
            <span className="sr-only">Search trash</span>
            <input type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search" />
          </label>
        </div>
        <div className="trash-owner-list">
          <div className="trash-owner-list__head">
            <SortButton field="name" activeField={sort.field} direction={sort.direction} onChange={changeSort}>Name</SortButton>
            <SortButton field="modified" activeField={sort.field} direction={sort.direction} onChange={changeSort}>Deleted</SortButton>
            <SortButton field="size" activeField={sort.field} direction={sort.direction} onChange={changeSort}>Size</SortButton>
            <span>Retention</span><span aria-hidden="true" />
          </div>
          <div className="trash-owner-list__body">
            {loading ? <p className="empty-state">Loading trash…</p> : visible.length === 0 ? <p className="empty-state">{search.trim() ? "No matching trash records." : "Trash is empty."}</p> : visible.map((item) => {
              const isExpanded = expanded === item.id;
              const displayName = item.trashedFromName ?? item.name;
              return <article className={`trash-owner-row ${isExpanded ? "trash-owner-row--expanded" : ""}`} key={item.id}>
                <div className="trash-owner-row__summary">
                  <button className="trash-owner-row__toggle" type="button" aria-expanded={isExpanded} onClick={() => setExpanded((current) => current === item.id ? undefined : item.id)}>
                    <strong className={`trash-owner-row__name ${item.type === "folder" ? "trash-owner-row__name--folder" : ""}`}>{displayName}</strong>
                    <time dateTime={item.updatedAt}>{formatStorageDate(item.updatedAt)}</time>
                    <span>{item.type === "folder" && item.sizeBytes === 0 ? "—" : formatStorageBytes(item.sizeBytes)}</span>
                    <span>{item.purgeAfter === undefined ? "Manual" : formatStorageDate(item.purgeAfter)}</span>
                  </button>
                  <div className="trash-owner-row__actions">
                    <button className="trash-owner-row__restore" type="button" disabled={pending} onClick={() => setRestoreCandidate(item)}>Restore</button>
                    <button className="trash-owner-row__purge" type="button" disabled={pending} onClick={() => setPurgeCandidate(item)}>Delete permanently</button>
                  </div>
                </div>
                {isExpanded ? <div className="trash-owner-row__details"><dl>
                  <div><dt>Type</dt><dd>{item.type}</dd></div>
                  <div><dt>Deleted at</dt><dd>{formatStorageDate(item.updatedAt)}</dd></div>
                  <div><dt>Purge at</dt><dd>{item.purgeAfter === undefined ? "Manual" : formatStorageDate(item.purgeAfter)}</dd></div>
                  <div><dt>Original name</dt><dd>{displayName}</dd></div>
                  <div><dt>Original folder ID</dt><dd>{item.trashedFromParentId ?? "Unavailable"}</dd></div>
                  <div><dt>Status</dt><dd className="state-danger">{item.status}</dd></div>
                </dl><p>{item.type === "file" ? "Restore returns this file to its original folder. Permanent deletion destroys its stored bytes and retained versions after explicit confirmation." : "Restore returns this folder to its original location. Permanent deletion recursively destroys every file, subfolder and retained version after explicit confirmation."}</p></div> : null}
              </article>;
            })}
          </div>
        </div>
      </div>
      {restoreCandidate === undefined ? null : <ConfirmDialog title={`Restore ${restoreCandidate.trashedFromName ?? restoreCandidate.name}`} description="The item returns to its original folder and keeps the same stable resource ID. Restore stops if the original name is occupied." confirmLabel="Restore" pending={pending} onConfirm={() => void restore()} onClose={() => setRestoreCandidate(undefined)} />}
      {purgeCandidate === undefined ? null : <ConfirmDialog title={`Delete ${purgeCandidate.trashedFromName ?? purgeCandidate.name} permanently`} description={purgeCandidate.type === "folder" ? "This recursively destroys every stored file, subfolder and retained version in the folder. Nothing in this folder can be restored after this action." : "This permanently destroys the stored file bytes and every retained version. The file cannot be restored after this action."} confirmLabel="Delete permanently" danger pending={pending} onConfirm={() => void purge()} onClose={() => setPurgeCandidate(undefined)} />}
    </section>
  );
}

function SharedView({ shareCapabilities, onShareCapabilityCreated, onShareCapabilityRevoked, addNotice, onAnonymous }: {
  readonly shareCapabilities: Readonly<Record<string, string>>;
  readonly onShareCapabilityCreated: (id: string, url: string) => void;
  readonly onShareCapabilityRevoked: (id: string) => void;
  readonly addNotice: (kind: Notice["kind"], message: string) => void;
  readonly onAnonymous: () => void;
}) {
  const [shares, setShares] = useState<readonly ShareInfo[]>([]);
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<{ readonly field: SortField; readonly direction: SortDirection }>({ field: "modified", direction: "descending" });
  const [expanded, setExpanded] = useState<string | undefined>();
  const [pending, setPending] = useState(false);
  const load = async () => {
    try { const value = await api.shares(); setShares(value.filter((share) => share.state === "active")); }
    catch (error) { if (error instanceof ApiError && error.status === 401) onAnonymous(); else addNotice("error", "Shares could not be loaded."); }
  };
  useEffect(() => { void load(); }, []);
  const revoke = async (share: ShareInfo) => {
    if (pending) return;
    setPending(true);
    try {
      await api.revokeShare(share.id);
      setShares((current) => current.filter((item) => item.id !== share.id));
      setExpanded((current) => current === share.id ? undefined : current);
      onShareCapabilityRevoked(share.id);
      addNotice("success", "Share revoked immediately.");
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        onAnonymous();
      } else {
        addNotice("error", "The share could not be revoked.");
      }
    }
    finally { setPending(false); }
  };
  const copyLink = async (id: string) => {
    try {
      let value = shareCapabilities[id];
      let replaced = false;
      if (value === undefined) {
        const capability = await api.shareCapability(id);
        value = capability.url;
        replaced = capability.replaced;
        onShareCapabilityCreated(id, value);
      }
      await navigator.clipboard.writeText(value);
      addNotice("success", replaced ? "The legacy share link was securely replaced and copied. Its previous URL is no longer active." : "Share link copied.");
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) onAnonymous();
      else addNotice("error", "The share link could not be copied.");
    }
  };
  const changeSort = (field: SortField) => setSort((current) => current.field === field
    ? { field, direction: current.direction === "ascending" ? "descending" : "ascending" }
    : { field, direction: field === "name" ? "ascending" : "descending" });
  const visible = useMemo(() => {
    const query = search.trim().toLocaleLowerCase();
    const multiplier = sort.direction === "ascending" ? 1 : -1;
    return [...shares]
      .filter((share) => [share.resourceName, share.resourceType, share.mode, share.state, share.id, share.resourceId, share.createdAt, share.updatedAt]
        .some((value) => value.toLocaleLowerCase().includes(query)))
      .sort((left, right) => sort.field === "name"
        ? left.resourceName.localeCompare(right.resourceName, undefined, { numeric: true, sensitivity: "base" }) * multiplier
        : (new Date(left.updatedAt).getTime() - new Date(right.updatedAt).getTime()) * multiplier);
  }, [shares, search, sort]);
  return (
    <section className="workspace shared-workspace" aria-labelledby="shared-title">
      <header className="workspace__head"><h1 className="page-title" id="shared-title">shared</h1></header>
      <div className="shared-workspace__body">
        <div className="shared-command-bar" role="search" aria-label="Shared collection controls">
          <label className="shared-search-control">
            <span aria-hidden="true">⌕</span>
            <span className="sr-only">Search shared objects</span>
            <input type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search" aria-label="Search shared objects" />
          </label>
          <output className="sr-only" aria-live="polite">{String(visible.length)} of {String(shares.length)} shared objects</output>
        </div>
        <div className="share-owner-list">
          <div className="share-owner-list__head">
            <SortButton field="name" activeField={sort.field} direction={sort.direction} onChange={changeSort}>Name</SortButton>
            <SortButton field="modified" activeField={sort.field} direction={sort.direction} onChange={changeSort}>Modified</SortButton>
            <span>Access</span>
            <span aria-hidden="true" />
          </div>
          <div className="share-owner-list__body">
            {visible.length === 0 ? <p className="empty-state">No matching share records.</p> : visible.map((share) => {
              const capability = shareCapabilities[share.id];
              const isExpanded = expanded === share.id;
              return <article className={`share-owner-row ${isExpanded ? "share-owner-row--expanded" : ""}`} key={share.id}>
                <div className="share-owner-row__summary">
                  <button className="share-owner-row__toggle" type="button" aria-expanded={isExpanded} onClick={() => setExpanded((current) => current === share.id ? undefined : share.id)}>
                    <strong className={`share-owner-row__name ${share.resourceType === "folder" ? "share-owner-row__name--folder" : ""}`}>{share.resourceName}</strong>
                    <time dateTime={share.updatedAt}>{formatStorageDate(share.updatedAt)}</time>
                  </button>
                  <span className="share-owner-row__access">{formatShareAccess(share.mode)}</span>
                  <button className="share-owner-row__copy" type="button" disabled={share.state !== "active"} title="Copy capability URL" onClick={() => void copyLink(share.id)}>Copy link</button>
                </div>
                {isExpanded ? <div className="share-owner-row__details">
                  <dl>
                    <div><dt>Password</dt><dd>{share.locked ? "On" : "Off"}</dd></div>
                    <div><dt>Shared since</dt><dd>{new Date(share.createdAt).toLocaleString()}</dd></div>
                    <div><dt>Expires at</dt><dd>{share.expiresAt === undefined ? "None" : new Date(share.expiresAt).toLocaleString()}</dd></div>
                    <div><dt>Size</dt><dd>{share.resourceType === "folder" && share.resourceSize === 0 ? "—" : formatBytes(share.resourceSize)}</dd></div>
                    <div><dt>Access</dt><dd>{formatShareAccess(share.mode)}</dd></div>
                    <div><dt>Downloads</dt><dd>{String(share.downloadCount)}{share.maxDownloads === undefined ? "" : ` / ${String(share.maxDownloads)}`}</dd></div>
                  </dl>
                  {capability === undefined ? <p className="muted">Use Copy link to load the protected URL. A legacy hash-only link is replaced once because its original token cannot be recovered.</p> : <input aria-label={`Share URL for ${share.resourceName}`} value={capability} readOnly />}
                  <button className="button button--danger" type="button" onClick={() => void revoke(share)} disabled={pending || share.state !== "active"}>Revoke</button>
                </div> : null}
              </article>;
            })}
          </div>
        </div>
      </div>
    </section>
  );
}

function PublicShareReachability({ state }: { readonly state: GatewayState }) {
  const label = state === "checking" ? "Checking" : state === "ready" ? "Available" : "Unavailable";
  return <div className={`share-public-reachability share-public-reachability--${state}`} role="status" aria-label={`Service Reachability: ${label}`}>
    <span>Service Reachability</span><i aria-hidden="true" />
  </div>;
}

function PublicShareView({ token }: { readonly token: string }) {
  const health = useGatewayHealth();
  const [share, setShare] = useState<ShareInfo | undefined>();
  const [password, setPassword] = useState("");
  const childPage = useShareChildrenPage(token);
  const children = childPage.items, folderId = childPage.parentId;
  const [history, setHistory] = useState<readonly string[]>([]);
  const [message, setMessage] = useState("");
  const [pending, setPending] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const [sort, setSort] = useState<{ readonly field: "name" | "size"; readonly direction: SortDirection }>({ field: "name", direction: "ascending" });
  const loadChildren = childPage.load;
  useEffect(() => {
    let active = true;
    setShare(undefined); setHistory([]); setMessage("");
    void publicShareApi.metadata(token).then(async (value) => { if (!active) return; setShare(value); setUnavailable(false); if (!value.locked && value.resourceType === "folder") await loadChildren(); }).catch(() => { if (active) { setUnavailable(true); setMessage("This share is unavailable."); } });
    return () => { active = false; };
  }, [token]);
  const unlock = async (event: SyntheticEvent<HTMLFormElement>) => {
    event.preventDefault(); setPending(true); setMessage("");
    try { const value = await publicShareApi.unlock(token, password); setPassword(""); setShare(value); if (value.resourceType === "folder") await loadChildren(); }
    catch (error) { setPassword(""); setMessage(error instanceof ApiError && error.status === 429 ? "Too many attempts. Try later." : "The share password was not accepted."); }
    finally { setPending(false); }
  };
  const openFolder = async (id: string) => { if (pending || childPage.loading) return; setPending(true); try { if (await loadChildren(id)) setHistory(current => [...current, folderId ?? ""]); } catch { setMessage("That folder is outside this share."); } finally { setPending(false); } };
  const back = async () => { const next = history.at(-1); if (next === undefined || pending || childPage.loading) return; setPending(true); try { if (await loadChildren(next || undefined)) setHistory(current => current.slice(0, -1)); } catch { setMessage("That folder could not be loaded."); } finally { setPending(false); } };
  const changePage = async (direction: "next" | "previous") => { if (pending || childPage.loading) return; setMessage(""); try { await childPage[direction](); } catch { setMessage("This page could not be loaded. Try again."); } };
  const prepareAndDownload = async () => {
    setPending(true);
    setMessage("");
    try {
      let value = await publicShareApi.preparePackage(token);
      const deadline = Date.now() + 15 * 60_000;
      while (value.state === "preparing" && Date.now() < deadline) {
        setMessage("Preparing folder download…");
        await new Promise<void>(resolve => setTimeout(resolve, 2_000));
        value = await publicShareApi.packageStatus(token);
      }
      if (value.state !== "ready") throw new Error("Share package is not ready");
      setMessage("");
      const download = document.createElement("a");
      download.href = publicShareApi.packageUrl(token);
      download.download = `${share?.resourceName ?? "shared-folder"}.zip`;
      download.hidden = true;
      document.body.append(download);
      download.click();
      download.remove();
    } catch (error) {
      setMessage(error instanceof ApiError && error.code === "package_limit"
        ? "This folder exceeds the archive limits. Try downloading smaller folders or individual files."
        : "The folder download could not be prepared. Try again. If it still fails, contact the share owner.");
    } finally {
      setPending(false);
    }
  };
  const entries = useMemo<readonly ShareChild[]>(() => {
    const source: readonly ShareChild[] = share !== undefined && !share.locked && share.resourceType === "file"
      ? [{ id: share.resourceId, type: "file", name: share.resourceName, sizeBytes: share.resourceSize, ...(share.resourceMimeType === undefined ? {} : { mimeType: share.resourceMimeType }), updatedAt: share.updatedAt }]
      : children;
    const multiplier = sort.direction === "ascending" ? 1 : -1;
    return [...source].sort((left, right) => {
      const value = sort.field === "name" ? left.name.localeCompare(right.name, undefined, { numeric: true, sensitivity: "base" }) : left.sizeBytes - right.sizeBytes;
      return (value === 0 ? left.name.localeCompare(right.name, undefined, { numeric: true, sensitivity: "base" }) : value) * multiplier;
    });
  }, [children, share, sort]);
  const changeSort = (field: SortField) => {
    if (field === "modified") return;
    setSort((current) => current.field === field
      ? { field, direction: current.direction === "ascending" ? "descending" : "ascending" }
      : { field, direction: "ascending" });
  };
  const knownTotal = share?.resourceType === "file" ? share.resourceSize : children.reduce((sum, child) => sum + child.sizeBytes, 0);
  const expiry = share?.expiresAt === undefined ? "none" : new Date(share.expiresAt).toLocaleString();
  const modeLabel = share?.mode === "view" ? "View only Gateway" : share?.mode === "browse" ? "Browse Gateway" : "Download only Gateway";
  const bulkSize = share?.resourceSize ?? knownTotal;
  const emptyListing = childPage.loading ? "Loading shared folder…" : childPage.nextOffset !== null || childPage.offset > 0 ? "No visible items on this page." : "This shared folder is empty.";
  const pagination = share?.resourceType !== "folder" ? null : <nav aria-label="Shared folder pages"><button type="button" disabled={pending || childPage.loading || childPage.previousOffsets.length === 0} onClick={() => void changePage("previous")}>Previous page</button><span>Page {childPage.previousOffsets.length + 1} · {children.length} items shown</span><button type="button" disabled={pending || childPage.loading || childPage.nextOffset === null} onClick={() => void changePage("next")}>Next page</button></nav>;
  const legacyMode = new URLSearchParams(window.location.search).get("legacy") === "1";
  if (legacyMode) return (
    <main className={`share-public-view ${share?.locked === true ? "share-public-view--locked" : "share-public-view--opened"}`}>
      {share === undefined ? unavailable ? <div className="not-found-state"><strong>404</strong><span>Shared link not found</span></div> : <p className="share-public-loading">{message || "Checking share…"}</p> : share.locked ? <div className="share-locked-composition">
        <form className="share-password-gate" aria-labelledby="shared-password-title" onSubmit={(event) => void unlock(event)}>
          <p id="shared-password-title">Please enter<br />shared link password:</p>
          <label className="sr-only" htmlFor="shared-link-password">Shared link password</label>
          <input id="shared-link-password" type="password" value={password} onChange={(event) => setPassword(event.target.value)} autoComplete="current-password" placeholder="Password..." required autoFocus />
          <button className="share-password-submit" type="submit" disabled={pending}>{pending ? "Checking..." : "Enter"}</button>
          <p className="share-password-error" role="alert">{message}</p>
        </form>
        <PublicShareReachability state={health.gateway} />
      </div> : <div className="share-opened-composition">
        <h1 id="public-share-title" className="share-public-title">saturn shared link</h1>
        <section className="share-public-panel" aria-labelledby="public-share-title">
          <div className="share-public-notice"><strong>{modeLabel}</strong><p>Any content delivered to a browser can still be copied. Saturn does not promise impossible download prevention.{share.mode === "browse" ? " Download permission is not granted for this link." : ""}</p></div>
          <div className="share-public-facts"><span>Shared link expires:</span><strong>{expiry}</strong></div>
          <PublicShareReachability state={health.gateway} />
          <div className="share-public-files">
            <div className="share-public-files__title"><span>Files list:</span>{history.length > 0 ? <button type="button" onClick={() => void back()} disabled={pending}>← Back</button> : null}</div>
            <div className="share-browser" role="table" aria-label={`Shared files in ${share.resourceName}`}>
              <div className="share-browser__head" role="row">
                <span role="columnheader"><SortButton field="name" activeField={sort.field} direction={sort.direction} onChange={changeSort}>Name</SortButton></span>
                <span role="columnheader"><SortButton field="size" activeField={sort.field} direction={sort.direction} onChange={changeSort}>Size</SortButton></span>
                <span className="sr-only" role="columnheader">Action</span>
              </div>
              {entries.length === 0 ? <p className="share-browser__empty">{emptyListing}</p> : entries.map((child) => <div className="share-browser__row" role="row" key={child.id}>
                <span role="cell">{child.type === "folder" ? <button className="share-browser__name share-browser__name--folder" type="button" onClick={() => void openFolder(child.id)} disabled={pending}>{child.name}</button> : <span className="share-browser__name share-browser__name--file">{child.name}</span>}</span>
                <span role="cell">{formatBytes(child.sizeBytes)}</span>
                <span role="cell">{child.type === "file" && share.mode !== "browse" ? <a className="share-browser__download" aria-label={`${share.mode === "view" ? "Open" : "Download"} ${child.name}`} href={publicShareApi.contentUrl(token, share.resourceType === "file" ? undefined : child.id, share.mode !== "view")} onClick={(event) => { if (share.mode !== "view") event.currentTarget.href = publicShareApi.contentUrl(token, share.resourceType === "file" ? undefined : child.id, true); }}>{share.mode === "view" ? "↗" : "↓"}</a> : null}</span>
              </div>)}
            </div>
          </div>
          {share.resourceType === "file" ? <a className="share-public-download-all" href={publicShareApi.contentUrl(token, undefined, share.mode !== "view")} onClick={(event) => { if (share.mode !== "view") event.currentTarget.href = publicShareApi.contentUrl(token, undefined, true); }}>{share.mode === "view" ? "Open file" : "Download all"} - {formatBytes(share.resourceSize)}</a> : share.mode === "download_folder" ? <button className="share-public-download-all" type="button" onClick={() => void prepareAndDownload()} disabled={pending}>{pending ? "Preparing..." : `Download all - ${formatBytes(bulkSize)}`}</button> : share.mode === "browse" ? <button className="share-public-download-all" type="button" disabled>{`Download all - ${formatBytes(bulkSize)}`}</button> : null}
          {pagination}
          {share.mode === "download_folder" ? <p>Download all includes the entire shared folder, including other pages.</p> : null}
          <p className="share-public-error" role="alert">{message}</p>
        </section>
      </div>}
    </main>
  );
  const accessLabel = share?.mode === "view" ? "View only" : share?.mode === "browse" ? "Browse only" : "Download allowed";
  const expiryLabel = share?.expiresAt === undefined ? "No expiration" : `Available until ${new Date(share.expiresAt).toLocaleString()}`;
  const itemLabel = `${String(entries.length)} ${entries.length === 1 ? "item" : "items"}${share?.resourceType === "folder" ? " on this page" : ""}`;
  const primaryAction = share === undefined || share.locked ? null
    : share.resourceType === "file"
      ? <a className="share-client-primary-action" href={publicShareApi.contentUrl(token, undefined, share.mode !== "view")} onClick={(event) => { if (share.mode !== "view") event.currentTarget.href = publicShareApi.contentUrl(token, undefined, true); }}>{share.mode === "view" ? "Open file" : "Download"}</a>
      : share.mode === "download_folder"
        ? <button className="share-client-primary-action" type="button" onClick={() => void prepareAndDownload()} disabled={pending}>{pending ? "Preparing…" : "Download all"}</button>
        : <button className="share-client-primary-action share-client-primary-action--disabled" type="button" disabled>Download unavailable</button>;
  return (
    <main className={`share-public-view share-public-view--client ${share?.locked === true ? "share-public-view--client-locked" : "share-public-view--client-opened"}`}>
      {share === undefined ? unavailable ? <div className="share-client-not-found"><strong>404</strong><span>Shared link not found</span></div> : <p className="share-client-loading">{message || "Checking share…"}</p> : share.locked ? <div className="share-client-lock-shell">
        <header className="share-client-brand share-client-lock-wordmark" aria-label="Saturn"><strong>saturn</strong></header>
        <section className="share-client-lock-card" aria-labelledby="shared-password-title">
          <span className="share-client-lock-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="none">
              <path d="M7.5 10V7.5a4.5 4.5 0 0 1 9 0V10" />
              <rect x="5" y="10" width="14" height="11" rx="1" />
              <path d="M12 14v3" />
            </svg>
          </span>
          <p className="share-client-kicker">Private shared link</p>
          <h1 id="shared-password-title">This link is protected</h1>
          <p>Enter the password provided by the sender to view the shared content.</p>
          <form onSubmit={(event) => void unlock(event)}>
            <label htmlFor="shared-link-password">Password</label>
            <input id="shared-link-password" type="password" value={password} onChange={(event) => setPassword(event.target.value)} autoComplete="current-password" placeholder="Enter password" required autoFocus />
            <button type="submit" disabled={pending}>{pending ? "Checking…" : "Continue"}</button>
          </form>
          <p className="share-client-password-error" role="alert">{message}</p>
        </section>
        {health.gateway === "degraded" ? <div className="share-client-service-error" role="status">Saturn is temporarily unavailable. Please try again shortly.</div> : null}
        <p className="share-client-footer">Shared securely with Saturn</p>
      </div> : <div className="share-client-shell">
        <header className="share-client-topbar">
          <div className="share-client-brand" aria-label="Saturn"><img src={saturnLogo} alt="" /><strong>saturn</strong></div>
          <div className="share-client-status"><span>{accessLabel}</span><small>{expiryLabel}</small></div>
        </header>
        <section className="share-client-content" aria-labelledby="public-share-title">
          <header className="share-client-content__head">
            <div>
              <p className="share-client-kicker">Shared {share.resourceType}</p>
              <h1 id="public-share-title">{share.resourceName}</h1>
              <span>{itemLabel} · {formatBytes(bulkSize)}{share.resourceType === "folder" ? " total shared size" : ""}</span>
            </div>
            {primaryAction}
          </header>
          {health.gateway === "degraded" ? <div className="share-client-service-error" role="status">Saturn is temporarily unavailable. Some actions may not work.</div> : null}
          <div className="share-client-toolbar">
            <div>{history.length > 0 ? <button className="share-client-back" type="button" onClick={() => void back()} disabled={pending}>← Back</button> : <span>{share.resourceType === "folder" ? "Files and folders" : "Shared file"}</span>}</div>
            <div className="share-client-sort" aria-label="Sort this page"><SortButton field="name" activeField={sort.field} direction={sort.direction} onChange={changeSort}>Name</SortButton><SortButton field="size" activeField={sort.field} direction={sort.direction} onChange={changeSort}>Size</SortButton></div>
          </div>
          <div className="share-client-grid" aria-label={`Shared files in ${share.resourceName}`}>
            {entries.length === 0 ? <p className="share-client-empty">{emptyListing}</p> : entries.map((child) => {
              const kind = resourceKind(child);
              const hasThumbnail = child.type === "file" && ["image", "video", "pdf"].includes(kind);
              return <article className="share-client-file" key={child.id}>
                {child.type === "folder" ? <button className="share-client-file__open" type="button" onClick={() => void openFolder(child.id)} disabled={pending} aria-label={`Open folder ${child.name}`}><span className={`share-client-file__visual share-client-file__visual--${kind}`}><FileKindIcon kind={kind} /></span></button> : <span className={`share-client-file__visual share-client-file__visual--${kind}`}><FileKindIcon kind={kind} />{hasThumbnail ? <img className="share-client-file__thumbnail" src={publicShareApi.thumbnailUrl(token, child.id)} alt="" loading="lazy" onError={(event) => { event.currentTarget.hidden = true; }} /> : null}</span>}
                <div className="share-client-file__meta"><strong title={child.name}>{child.name}</strong><span>{child.type === "folder" ? `Folder · ${formatBytes(child.sizeBytes)}` : formatBytes(child.sizeBytes)}</span></div>
                {child.type === "file" && share.mode !== "browse" ? <a className="share-client-file__action" aria-label={`${share.mode === "view" ? "Open" : "Download"} ${child.name}`} href={publicShareApi.contentUrl(token, share.resourceType === "file" ? undefined : child.id, share.mode !== "view")} onClick={(event) => { if (share.mode !== "view") event.currentTarget.href = publicShareApi.contentUrl(token, share.resourceType === "file" ? undefined : child.id, true); }}>{share.mode === "view" ? "Open" : "Download"}</a> : null}
              </article>;
            })}
          </div>
          {pagination}
          {share.mode === "download_folder" ? <p>Download all includes the entire shared folder, including other pages.</p> : null}
          <details className="share-client-about"><summary>About access</summary><p>Any content displayed in a browser can still be copied. Saturn does not promise impossible download prevention.{share.mode === "browse" ? " Download permission is not granted for this link." : ""}</p></details>
          <p className="share-client-error" role="alert">{message}</p>
        </section>
        <footer className="share-client-footer">Shared via Saturn</footer>
      </div>}
    </main>
  );
}

function CardHandle({ label, draggable, onKeyDown, onDragStart, onDragEnd }: {
  readonly label: string;
  readonly draggable: boolean;
  readonly onKeyDown: (event: ReactKeyboardEvent<HTMLButtonElement>) => void;
  readonly onDragStart?: ((event: DragEvent<HTMLButtonElement>) => void) | undefined;
  readonly onDragEnd?: (() => void) | undefined;
}) {
  return <button className="card-handle" type="button" draggable={draggable} aria-label={label} aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown" title="Drag card · Alt+↑/↓" onKeyDown={onKeyDown} onDragStart={onDragStart} onDragEnd={onDragEnd}><span aria-hidden="true"><i /><i /><i /><i /></span></button>;
}

function UniversalCard({ ordinal, title, className = "", style, children, draggable = false, handleLabel, onHandleKeyDown, onDragStart, onDragOver, onDrop, onDragEnd }: {
  readonly ordinal: number;
  readonly title?: string;
  readonly className?: string;
  readonly style?: CSSProperties;
  readonly children: ReactNode;
  readonly draggable?: boolean;
  readonly handleLabel?: string;
  readonly onHandleKeyDown?: (event: ReactKeyboardEvent<HTMLButtonElement>) => void;
  readonly onDragStart?: (event: DragEvent<HTMLButtonElement>) => void;
  readonly onDragOver?: (event: DragEvent<HTMLElement>) => void;
  readonly onDrop?: (event: DragEvent<HTMLElement>) => void;
  readonly onDragEnd?: () => void;
}) {
  return <article className={`universal-card ${title === undefined ? "" : "universal-card--titled"} ${className}`} style={style} onDragOver={onDragOver} onDrop={onDrop}>
    <header className="universal-card__head"><span className="universal-card__ordinal">{String(ordinal).padStart(2, "0")}</span>{title === undefined ? null : <h2>{title}</h2>}<CardHandle label={handleLabel ?? `Reorder card ${String(ordinal)}`} draggable={draggable} onKeyDown={onHandleKeyDown ?? (() => undefined)} onDragStart={onDragStart} onDragEnd={onDragEnd} /></header>
    <div className="universal-card__body">{children}</div>
  </article>;
}

function metricPercent(metric: OperatorOverview["cpu"] | OperatorOverview["ram"] | OperatorOverview["disk"]): number | undefined {
  return metric.state === "available" ? Math.min(100, Math.max(0, metric.percent)) : undefined;
}

function isOperatorOverview(value: unknown): value is OperatorOverview {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return typeof record.sampledAt === "string"
    && typeof record.cpu === "object" && record.cpu !== null
    && typeof record.ram === "object" && record.ram !== null
    && typeof record.disk === "object" && record.disk !== null
    && typeof record.uptime === "object" && record.uptime !== null
    && typeof record.storage === "object" && record.storage !== null
    && typeof record.transfers === "object" && record.transfers !== null
    && Array.isArray((record.transfers as Record<string, unknown>).tasks);
}

function formatUptime(seconds: number): string {
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor(seconds % 86_400 / 3_600);
  const minutes = Math.floor(seconds % 3_600 / 60);
  return `${String(days)}d ${String(hours).padStart(2, "0")}h ${String(minutes).padStart(2, "0")}m`;
}

const DASHBOARD_CARD_LAYOUT: Readonly<Record<DashboardCardName, { readonly columns: 1 | 2 | 4; readonly rows: 1 | 2 }>> = {
  cpu: { columns: 2, rows: 1 },
  ram: { columns: 2, rows: 1 },
  disk: { columns: 2, rows: 1 },
  uptime: { columns: 2, rows: 1 },
  storage: { columns: 4, rows: 1 },
  drop: { columns: 1, rows: 1 },
  reachability: { columns: 1, rows: 1 },
  tasks: { columns: 4, rows: 2 },
};

function dashboardPlacements(order: readonly DashboardCardName[]): ReadonlyMap<DashboardCardName, CSSProperties> {
  const placements = new Map<DashboardCardName, CSSProperties>();
  const oneColumnStarts = [1, 3, 5, 7] as const;
  const oneColumnEnds = [2, 4, 6, 8] as const;
  let row = 1;
  let unit = 0;
  for (const id of order) {
    const layout = DASHBOARD_CARD_LAYOUT[id];
    if (layout.columns === 4) {
      if (unit > 0) { row += 1; unit = 0; }
      placements.set(id, { gridColumn: "1 / 8", gridRow: `${String(row)} / span ${String(layout.rows)}` });
      row += layout.rows;
      continue;
    }
    if (layout.columns === 2) {
      if (unit === 1 || unit === 3 || unit > 2) { row += 1; unit = 0; }
      placements.set(id, { gridColumn: unit === 0 ? "1 / 4" : "5 / 8", gridRow: String(row) });
      unit += 2;
    } else {
      placements.set(id, { gridColumn: `${String(oneColumnStarts[unit] ?? 1)} / ${String(oneColumnEnds[unit] ?? 2)}`, gridRow: String(row) });
      unit += 1;
    }
    if (unit >= 4) { row += 1; unit = 0; }
  }
  return placements;
}

function formatRate(bytesPerSecond: number | undefined): string {
  return bytesPerSecond === undefined ? "Sampling…" : `${formatBytes(Math.max(0, Math.round(bytesPerSecond)))}/s`;
}

const TRANSFER_STATE_LABELS: Readonly<Record<OperatorOverview["transfers"]["tasks"][number]["state"], string>> = {
  queued: "Queued",
  uploading: "Uploading",
  scanning: "Scanning",
  compressing: "Compressing",
  extracting: "Extracting",
  verifying: "Verifying",
  committing: "Committing",
  waiting_retry: "Waiting retry",
  downloading: "Downloading",
  paused: "Paused",
  cancelled: "Cancelled",
  completed: "Completed",
  failed: "Failed",
};

function TransferTasksBody({ overview, controllingTaskId, onControl }: {
  readonly overview: OperatorOverview | undefined;
  readonly controllingTaskId: string | undefined;
  readonly onControl: (task: OperatorOverview["transfers"]["tasks"][number], action: "pause" | "resume" | "cancel") => void;
}) {
  const transfers = overview?.transfers;
  const tasks = transfers?.tasks.filter((task) => task.state !== "completed" && task.state !== "cancelled") ?? [];
  return <div className="transfer-panel">
    <div className="transfer-flow" aria-label="Aggregate transfer flow">
      <div><span>Upload flow</span><strong>{formatRate(transfers?.uploadBytesPerSecond)}</strong></div>
      <div><span>Download flow</span><strong>{formatRate(transfers?.downloadBytesPerSecond)}</strong></div>
      <div><span>Active</span><strong>{transfers === undefined ? "Unavailable" : String(transfers.activeCount)}</strong></div>
      <div><span>Queued</span><strong>{transfers === undefined ? "Unavailable" : String(transfers.queuedCount)}</strong></div>
    </div>
    <div className="transfer-list" aria-live="polite">
      {transfers === undefined ? <p className="transfer-empty">Transfer telemetry unavailable.</p> : tasks.length === 0 ? <p className="transfer-empty">No active or queued file transfers.</p> : tasks.map((task) => <article className="transfer-task" key={`${task.direction}:${task.id}`}>
        <div className="transfer-task__identity"><span>{task.direction === "upload" ? "UPLOAD" : task.direction === "download" ? "DOWNLOAD" : "ARCHIVE"}</span><strong title={task.filename}>{task.filename}</strong></div>
        <div className="transfer-task__state"><span>{TRANSFER_STATE_LABELS[task.state]}{task.queuePosition === undefined ? "" : ` · #${String(task.queuePosition)}`}</span><strong>{task.sizeKnown === false ? "Streaming" : `${task.percent.toFixed(1)}%`}</strong></div>
        <div className="transfer-task__progress"><progress max={100} value={task.sizeKnown === false ? undefined : task.percent} aria-label={`${task.filename} ${task.sizeKnown === false ? "streaming" : `${task.percent.toFixed(1)}%`}`} /><span>{task.sizeKnown === false ? `${formatBytes(task.transferredBytes)} transferred` : `${formatBytes(task.transferredBytes)} / ${formatBytes(task.totalBytes)}`}</span></div>
        <strong className="transfer-task__rate">{formatRate(task.bytesPerSecond)}</strong>
        <div className="transfer-task__actions" aria-label={`Controls for ${task.filename}`}>
          <button className="button" type="button" disabled={!task.canPause || controllingTaskId !== undefined} onClick={() => onControl(task, "pause")}>Pause</button>
          <button className="button" type="button" disabled={(!task.canResume && recoverableOwnerUpload(task.id) === undefined) || controllingTaskId !== undefined} onClick={() => onControl(task, "resume")}>Resume</button>
          <button className="button button--danger" type="button" disabled={!task.canCancel || controllingTaskId !== undefined} onClick={() => onControl(task, "cancel")}>Cancel</button>
        </div>
      </article>)}
    </div>
    <time className="transfer-sampled" dateTime={overview?.sampledAt}>{overview === undefined ? "No current sample" : `Updated ${new Date(overview.sampledAt).toLocaleTimeString()}`}</time>
  </div>;
}

async function copyText(value: string): Promise<boolean> {
  const clipboard = Reflect.get(navigator, "clipboard") as Clipboard | undefined;
  try {
    if (clipboard !== undefined) {
      await clipboard.writeText(value);
      return true;
    }
  } catch {
    // Fall through to the selection-based copy path for restrictive browser contexts.
  }
  const textarea = document.createElement("textarea");
  textarea.value = value;
  textarea.readOnly = true;
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  textarea.style.pointerEvents = "none";
  document.body.append(textarea);
  textarea.select();
  const execute = Reflect.get(document, "execCommand") as ((command: string) => boolean) | undefined;
  try { return execute?.call(document, "copy") ?? false; }
  catch { return false; }
  finally { textarea.remove(); }
}

function beginClipboardWrite(challenge: Promise<{ readonly code: string }>): Promise<boolean> | undefined {
  const clipboard = Reflect.get(navigator, "clipboard") as Clipboard | undefined;
  if (clipboard === undefined || typeof ClipboardItem === "undefined") return undefined;
  try {
    const item = new ClipboardItem({
      "text/plain": challenge.then((value) => new Blob([value.code], { type: "text/plain" })),
    });
    return clipboard.write([item]).then(() => true).catch(() => false);
  } catch {
    return undefined;
  }
}

function DropCodeButton({ addNotice }: { readonly addNotice: (kind: Notice["kind"], message: string) => void }) {
  const [pending, setPending] = useState(false);
  const [issued, setIssued] = useState<{ readonly code: string; readonly expiresAt: string; readonly copied: boolean } | undefined>();

  const create = async () => {
    if (pending) return;
    setPending(true);
    try {
      const challengeRequest = api.createDropCode();
      const earlyCopy = beginClipboardWrite(challengeRequest);
      const challenge = await challengeRequest;
      const copiedEarly = earlyCopy === undefined ? false : await earlyCopy;
      const copied = copiedEarly || await copyText(challenge.code);
      setIssued({ ...challenge, copied });
      addNotice(copied ? "success" : "error", copied
        ? "Drop point code created and copied to the clipboard."
        : "Drop point code created, but the browser blocked clipboard access. Copy it from the card.");
    } catch {
      addNotice("error", "Drop point code could not be created.");
    } finally {
      setPending(false);
    }
  };

  const detail = issued === undefined
    ? "Create a shared temporary upload code"
    : `${issued.copied ? "Copied" : "Copy manually"} · expires ${new Date(issued.expiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
  return <button className="metric metric--action" type="button" aria-label="Create and copy Drop point code" disabled={pending} onClick={() => void create()}>
    <span className="metric__title" role="heading" aria-level={2}>Drop point code</span>
    <strong>{pending ? "Creating…" : issued?.code ?? "Create & copy"}</strong>
    <span>{detail}</span>
  </button>;
}

function DashboardView({ preferences, setPreferences, addNotice }: {
  readonly preferences: Omit<OwnerPreferences, "updatedAt">;
  readonly setPreferences: (value: Omit<OwnerPreferences, "updatedAt">) => void;
  readonly addNotice: (kind: Notice["kind"], message: string) => void;
}) {
  const [overview, setOverview] = useState<OperatorOverview | undefined>();
  const [controllingTaskId, setControllingTaskId] = useState<string | undefined>();
  const resumeInput = useRef<HTMLInputElement>(null);
  const resumeTask = useRef<OperatorOverview["transfers"]["tasks"][number] | undefined>(undefined);
  const [dragging, setDragging] = useState<DashboardCardName | undefined>();
  const [dropTarget, setDropTarget] = useState<DashboardCardName | undefined>();
  const load = useCallback(async () => {
    try { const value: unknown = await api.overview(); setOverview(isOperatorOverview(value) ? value : undefined); }
    catch { setOverview(undefined); }
  }, []);
  useEffect(() => {
    void load();
    const timer = window.setInterval(() => { if (!document.hidden) void load(); }, 2_000);
    const visible = () => { if (!document.hidden) void load(); };
    document.addEventListener("visibilitychange", visible);
    return () => { window.clearInterval(timer); document.removeEventListener("visibilitychange", visible); };
  }, [load]);
  const persist = async (next: readonly DashboardCardName[]) => {
    const previous = preferences;
    const candidate = { ...preferences, dashboardOrder: next };
    setPreferences(candidate);
    try { setPreferences(ownerPreferences(await api.updatePreferences(candidate))); }
    catch { setPreferences(previous); addNotice("error", "Dashboard order could not be saved."); }
  };
  const move = (source: DashboardCardName, target: DashboardCardName) => {
    if (source === target) return;
    const next = preferences.dashboardOrder.filter((item) => item !== source);
    next.splice(next.indexOf(target), 0, source);
    void persist(next);
  };
  const keyMove = (event: ReactKeyboardEvent<HTMLButtonElement>, item: DashboardCardName) => {
    if (!event.altKey || !["ArrowUp", "ArrowDown"].includes(event.key)) return;
    event.preventDefault();
    const index = preferences.dashboardOrder.indexOf(item);
    const target = preferences.dashboardOrder[index + (event.key === "ArrowUp" ? -1 : 1)];
    if (target !== undefined) move(item, target);
  };
  const controlTask = async (task: OperatorOverview["transfers"]["tasks"][number], action: "pause" | "resume" | "cancel") => {
    if (controllingTaskId !== undefined) return;
    setControllingTaskId(task.id);
    try {
      await api.controlTransferTask(task.id, action);
      if (action === "cancel") await forgetRecoverableOwnerUpload(task.id);
      addNotice("success", `Task ${action === "pause" ? "paused" : action === "resume" ? "resumed" : "cancelled"}.`);
      await load();
    } catch {
      addNotice("error", `Task could not be ${action === "pause" ? "paused" : action === "resume" ? "resumed" : "cancelled"}.`);
    } finally {
      setControllingTaskId(undefined);
    }
  };
  const requestTaskControl = (task: OperatorOverview["transfers"]["tasks"][number], action: "pause" | "resume" | "cancel") => {
    if (action === "resume" && recoverableOwnerUpload(task.id) !== undefined) {
      resumeTask.current = task;
      resumeInput.current?.click();
      return;
    }
    void controlTask(task, action);
  };
  const resumeDetachedUpload = async (file: File | undefined) => {
    const task = resumeTask.current;
    resumeTask.current = undefined;
    if (file === undefined || task === undefined || controllingTaskId !== undefined) return;
    setControllingTaskId(task.id);
    try {
      await resumeOwnerUpload(task.id, file, () => undefined, async () => {
        if (task.state === "paused") await api.controlTransferTask(task.id, "resume");
      });
      addNotice("success", "Upload resumed from its verified server offset and completed.");
      await load();
    } catch (error) {
      addNotice("error", error instanceof Error ? error.message : "Upload could not be resumed.");
      await load();
    } finally {
      setControllingTaskId(undefined);
      if (resumeInput.current !== null) resumeInput.current.value = "";
    }
  };
  const placements = useMemo(() => dashboardPlacements(preferences.dashboardOrder), [preferences.dashboardOrder]);
  const storageHealth: GatewayState = overview === undefined
    ? "checking"
    : overview.storageReachability.state === "available"
      ? "ready"
      : "degraded";
  const content: Record<DashboardCardName, ReactNode> = {
    cpu: <DashboardMetricBody title="CPU Usage" value={overview?.cpu.state === "available" ? `${overview.cpu.percent.toFixed(1)}%  [ ${String(overview.cpu.logicalCores)} logical cores ]` : "Unavailable"} percent={overview === undefined ? undefined : metricPercent(overview.cpu)} detail="Current API process utilization" />,
    ram: <DashboardMetricBody title="RAM Usage" value={overview?.ram.state === "available" ? `${overview.ram.percent.toFixed(1)}%  [ ${formatBytes(overview.ram.usedBytes)} / ${formatBytes(overview.ram.totalBytes)} ]` : "Unavailable"} percent={overview === undefined ? undefined : metricPercent(overview.ram)} detail={overview?.ram.state === "available" ? `API process ${formatBytes(overview.ram.processBytes)}` : "No reliable sample"} />,
    disk: <DashboardMetricBody title="Disk Usage" value={overview?.disk.state === "available" ? `${overview.disk.percent.toFixed(1)}%  [ ${formatBytes(overview.disk.usedBytes)} / ${formatBytes(overview.disk.totalBytes)} ]` : "Unavailable"} percent={overview === undefined ? undefined : metricPercent(overview.disk)} detail={overview?.disk.state !== "available" ? overview?.disk.reason ?? "No reliable sample" : "Local volume hosting the API"} />,
    uptime: <DashboardMetricBody title="Uptime" value={overview?.uptime.state === "available" ? formatUptime(overview.uptime.seconds) : "Unavailable"} detail="Current API process" />,
    storage: <DashboardStorageBody storage={overview?.storage} />,
    drop: <DropCodeButton addNotice={addNotice} />,
    reachability: <DashboardMetricBody title="Storage Reachability" value={storageHealth === "ready" ? "Available" : storageHealth === "checking" ? "Checking" : "Unavailable"} detail="SFTP storage readiness check" tone={storageHealth === "ready" ? "success" : "danger"} />,
    tasks: <TransferTasksBody overview={overview} controllingTaskId={controllingTaskId} onControl={requestTaskControl} />,
  };
  return <section className="workspace" aria-labelledby="dashboard-title">
    <input ref={resumeInput} className="visually-hidden-input" type="file" aria-label="Resume upload source" onChange={(event) => void resumeDetachedUpload(event.target.files?.[0])} />
    <PageHeader title="dashboard" id="dashboard-title" />
    <div className="card-grid card-grid--dashboard">
      {preferences.dashboardOrder.map((id, index) => <UniversalCard
        ordinal={index + 1}
        {...(id === "tasks" ? { title: "Tasks" } : {})}
        className={`${id === "tasks" ? "dashboard-card--tasks" : "universal-card--metric"} dashboard-card--${String(DASHBOARD_CARD_LAYOUT[id].columns)}x${String(DASHBOARD_CARD_LAYOUT[id].rows)}${dropTarget === id ? " universal-card--drop-target" : ""}`}
        style={placements.get(id) ?? {}}
        draggable
        handleLabel={`Reorder ${id} card`}
        onHandleKeyDown={(event) => keyMove(event, id)}
        onDragStart={(event) => { setDragging(id); event.dataTransfer.effectAllowed = "move"; event.dataTransfer.setData("text/plain", id); }}
        onDragOver={(event) => { if (dragging !== undefined && dragging !== id) { event.preventDefault(); setDropTarget(id); } }}
        onDrop={(event) => { event.preventDefault(); if (dragging !== undefined) move(dragging, id); setDragging(undefined); setDropTarget(undefined); }}
        onDragEnd={() => { setDragging(undefined); setDropTarget(undefined); }}
        key={id}
      >{content[id]}</UniversalCard>)}
    </div>
  </section>;
}

function DashboardMetricBody({ title, value, percent, detail, tone }: { readonly title: string; readonly value: string; readonly percent?: number | undefined; readonly detail: string; readonly tone?: "success" | "danger" }) {
  const percentLabel = percent === undefined ? "" : formatMetricPercent(percent);
  return <div className={`metric${tone === undefined ? "" : ` metric--${tone}`}`}><h2>{title}</h2><strong>{value}</strong><span>{detail}</span>{percent === undefined ? null : <div className="metric__progress" role="meter" aria-label={`${title} ${percentLabel}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} aria-valuetext={percentLabel}><i style={{ width: `${String(percent)}%`, minWidth: percent > 0 ? "1px" : undefined }} /></div>}</div>;
}

function formatMetricPercent(percent: number): string {
  if (percent === 0) return "0%";
  if (percent < 0.00001) return "<0.00001%";
  if (percent < 0.001) return `${percent.toFixed(5)}%`;
  if (percent < 0.1) return `${percent.toFixed(3)}%`;
  return `${percent.toFixed(1)}%`;
}

function DashboardStorageBody({ storage }: { readonly storage: OperatorOverview["storage"] | undefined }) {
  if (storage === undefined || storage.state === "unavailable") {
    return <DashboardMetricBody title="Storage" value="Unavailable" detail={storage?.reason ?? "No reliable sample"} />;
  }
  if (storage.capacity.state === "unavailable" || storage.capacity.totalBytes <= 0) {
    const contentLabel = `${String(storage.directoryCount)} ${storage.directoryCount === 1 ? "folder" : "folders"} / ${String(storage.fileCount)} ${storage.fileCount === 1 ? "file" : "files"}`;
    const capacityLabel = storage.capacity.state === "unavailable" && storage.capacity.reason.includes("Local DEV")
      ? "Local DEV backing disk excluded"
      : "Capacity unavailable";
    return <DashboardMetricBody title="Storage" value={formatBytes(storage.indexedBytes)} detail={`${contentLabel} · ${capacityLabel}`} />;
  }
  const percent = Math.min(100, Math.max(0, storage.capacity.usedBytes / storage.capacity.totalBytes * 100));
  const contentLabel = `${String(storage.directoryCount)} ${storage.directoryCount === 1 ? "folder" : "folders"} / ${String(storage.fileCount)} ${storage.fileCount === 1 ? "file" : "files"}`;
  return <DashboardMetricBody
    title="Storage"
    value={`${formatBytes(storage.capacity.usedBytes)} / ${formatBytes(storage.capacity.totalBytes)}`}
    percent={percent}
    detail={`${formatMetricPercent(percent)} occupied · ${formatBytes(storage.indexedBytes)} indexed · ${contentLabel}`}
  />;
}

function PageHeader({ eyebrow, title, id }: { readonly eyebrow?: string; readonly title: string; readonly id: string }) {
  return <header className="workspace__head"><div>{eyebrow === undefined ? null : <p className="eyebrow">{eyebrow}</p>}<h1 className="page-title" id={id}>{title}</h1></div></header>;
}

function StatusRow({ label, state, detail }: { readonly label: string; readonly state: "ready" | "unavailable" | "busy"; readonly detail?: string | undefined }) {
  return <div className="status-row"><span>{label}</span><span className={`semantic-status semantic-status--${state}`}>{detail ?? (state === "ready" ? "Service Reachability" : state === "busy" ? "Busy" : "Unavailable")}<i aria-hidden="true" /></span></div>;
}

const INTERNAL_PIPELINE_TYPES = [
  { namespace: "kernel", label: "Kernel" },
  { namespace: "chronos", label: "Chronos" },
  { namespace: "saturn", label: "Saturn" },
  { namespace: "laboratory", label: "Laboratory" },
] as const;
type SynchronizationPipelineType = "host_updater" | "host_neptune" | "host_gryphon" | "host_wyvern" | "host_window"
  | typeof INTERNAL_PIPELINE_TYPES[number]["namespace"] | "volt" | "mastermind" | "windows" | "pluto";

function backupPipelineTypeLabel(service: BackupServiceInfo): string {
  if (service.pipelineKind === "host_service") {
    const labels: Record<string, string> = { updater: "Servitor recovery", neptune: "Servitor Backup recovery", gryphon: "Gryphon recovery", wyvern: "Wyvern recovery", window: "Window recovery" };
    return labels[service.namespaceSlug] ?? `Host recovery · ${service.namespaceSlug}`;
  }
  if (service.pipelineKind === "volt" || service.pipelineKind === "mastermind") {
    const channels = [service.archivePipeline === false ? "" : "archive", service.mirrorRoot ? service.pipelineKind === "volt" ? "personal.volt mirror" : "full vault tree mirror" : ""].filter(Boolean);
    return `${service.pipelineKind === "volt" ? "Volt" : "Mastermind"} · ${channels.join(" + ")}`;
  }
  return INTERNAL_PIPELINE_TYPES.find(type => type.namespace === service.namespaceSlug)?.label ?? service.namespaceSlug;
}

function NeptunePipelineRow({ service, agent, pending, onSetup, onRevoke }: {
  readonly service: BackupServiceInfo;
  readonly agent?: NeptuneAgentInfo | undefined;
  readonly pending: boolean;
  readonly onSetup: (id: string) => Promise<void>;
  readonly onRevoke: () => void;
}) {
  const [runs, setRuns] = useState<readonly BackupRunInfo[]>([]);
  useEffect(() => {
    let live = true;
    const load = () => { void api.backupRuns(service.id, 5).then((value) => { if (live) setRuns(value); }).catch(() => undefined); };
    load();
    const timer = window.setInterval(load, 30_000);
    return () => { live = false; window.clearInterval(timer); };
  }, [service.id]);
  const lastSeenAt = agent?.observed.lastSeenAt;
  const online = agent?.observed.online ?? (lastSeenAt !== undefined && Date.now() - new Date(lastSeenAt).getTime() < 45_000);
  const applied = agent !== undefined && agent.observed.appliedRevision >= agent.desired.revision;
  const versionPending = agent?.desired.version !== undefined && agent.desired.version !== agent.observed.version;
  const heartbeat = online
    ? `online · Linux worker ${agent?.observed.version ?? "unknown"}`
    : lastSeenAt === undefined ? "waiting for first check-in" : `offline · last seen ${new Date(lastSeenAt).toLocaleString()}`;
  const archiveLastAttempt = typeof agent?.observed.archive["lastAttemptAt"] === "string" ? agent.observed.archive["lastAttemptAt"] : undefined;
  const archiveLastSuccess = typeof agent?.observed.archive["lastSuccessAt"] === "string" ? agent.observed.archive["lastSuccessAt"] : service.usage.lastCompletedAt;
  const archiveNextRun = typeof agent?.observed.archive["nextRunAt"] === "string" ? agent.observed.archive["nextRunAt"] : undefined;
  return <article className="pipeline-connection-card fleet-agent" aria-label={service.name}>
    <div className="fleet-agent__summary"><span className="pipeline-identity__label">Connection name</span><strong>{service.name}</strong><span className="pipeline-identity__type">{backupPipelineTypeLabel(service)}</span><span>Host name: {service.deploymentId}</span><span>Namespace: {service.namespaceSlug} · {service.state} · {formatBytes(service.usage.storedBytes)}/{formatBytes(service.storedQuotaBytes)} stored</span>{service.pipelineKind === "host_service" ? <span>Manual recovery · Servitor TUI</span> : <span>{heartbeat} · {applied ? "schedule applied" : "schedule pending"}{versionPending ? ` · update ${agent.desired.version} pending` : ""}</span>}<span>{service.archivePipeline === false ? "Archive pipeline not selected" : archiveLastSuccess === undefined ? service.pipelineKind === "host_service" ? "no successful archive reported" : "no successful ZIP reported" : `last ${service.pipelineKind === "host_service" ? "archive" : "ZIP"} ${new Date(archiveLastSuccess).toLocaleString()}`}{archiveNextRun === undefined ? "" : ` · next ${new Date(archiveNextRun).toLocaleString()}`}{archiveLastAttempt === undefined || archiveLastAttempt === archiveLastSuccess ? "" : ` · last attempt ${new Date(archiveLastAttempt).toLocaleString()}`}</span>{agent?.observed.latestError === undefined ? null : <span className="danger-text">{agent.observed.latestError}</span>}</div>
    <p>{service.pipelineKind === "host_service" ? "Create and restore recovery archives from the host’s Servitor TUI. This panel manages identity, enrollment and access." : "Automatic backup schedules are controlled from each service’s Settings → Backup. This panel shows observed state and manages identity, enrollment and access."}</p>
    <div className="inline-actions"><button className="button" type="button" disabled={pending || service.state !== "active"} onClick={() => void onSetup(service.id)}>Setup code</button><button className="button button--danger" type="button" disabled={pending || service.state !== "active"} onClick={onRevoke}>Revoke</button></div>
    {service.archivePipeline === false ? null : <details className="fleet-agent__runs"><summary>Recent {service.pipelineKind === "host_service" ? "archive" : "ZIP"} runs ({runs.length})</summary>{runs.length === 0 ? <p className="empty-state">No runs recorded.</p> : <div className="compact-list">{runs.map((run) => <div className="compact-row" key={run.id}><span>{run.state} · {new Date(run.updatedAt).toLocaleString()} · {formatBytes(run.expectedSize)}</span><span>{run.receipt?.logicalPath ?? run.failureCode ?? run.filename}</span></div>)}</div>}</details>}
  </article>;
}

function SynchronizationView({ addNotice }: { readonly addNotice: (kind: Notice["kind"], message: string) => void }) {
  const [pending, setPending] = useState(false);
  const [agents, setAgents] = useState<readonly NeptuneAgentInfo[]>([]);
  const [services, setServices] = useState<readonly BackupServiceInfo[]>([]);
  const [devices, setDevices] = useState<readonly DeviceInfo[]>([]);
  const [revokeCandidate, setRevokeCandidate] = useState<{ readonly kind: "service" | "windows" | "pluto"; readonly id: string; readonly name: string }>();
  const [pipeline, setPipeline] = useState<SynchronizationPipelineType>("host_updater");
  const [connectionName, setConnectionName] = useState("");
  const [hostName, setHostName] = useState("");
  const [archivePipeline, setArchivePipeline] = useState(true);
  const [mirrorPipeline, setMirrorPipeline] = useState(true);
  const [enrollments, setEnrollments] = useState<readonly { readonly label: string; readonly code: string; readonly expiresAt: string }[]>([]);

  const loadAgents = async () => { try { setAgents(await api.neptuneAgents()); } catch { addNotice("error", "Backup worker status could not be loaded."); } };
  const loadServices = async () => { try { setServices(await api.backupServices()); } catch { addNotice("error", "Backup identities could not be loaded."); } };
  const loadDevices = async () => { try { setDevices(await api.devices()); } catch { addNotice("error", "Synchronization clients could not be loaded."); } };
  useEffect(() => { void Promise.all([loadAgents(), loadServices(), loadDevices()]); }, []);
  useEffect(() => { const timer = window.setInterval(() => { void Promise.all([loadAgents(), loadDevices()]); }, 15_000); return () => window.clearInterval(timer); }, []);
  const internalService = INTERNAL_PIPELINE_TYPES.find(type => type.namespace === pipeline);
  const hostComponent = pipeline.startsWith("host_") ? pipeline.slice(5) as "updater" | "neptune" | "gryphon" | "wyvern" | "window" : undefined;
  const createService = async (event: SyntheticEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pipeline === "windows" || pipeline === "pluto" ? !connectionName : !hostName) return;
    if ((pipeline === "volt" || pipeline === "mastermind") && !archivePipeline && !mirrorPipeline) { addNotice("error", "Select at least one pipeline."); return; }
    setPending(true);
    try {
      if (pipeline === "windows" || pipeline === "pluto") {
        const created = await api.createDeviceEnrollment(connectionName, pipeline === "pluto" ? "pluto" : undefined);
        setEnrollments([{ label: `${connectionName} · ${pipeline === "pluto" ? "Pluto" : "Windows"}`, code: created.code, expiresAt: created.expiresAt }]);
      } else {
        const selectedNamespace = hostComponent ?? pipeline;
        const selectedKind: BackupServiceInfo["pipelineKind"] = hostComponent ? "host_service" : internalService ? "service" : pipeline === "volt" ? "volt" : "mastermind";
        const created = await api.createBackupEnrollment({
          name: hostComponent ? `${hostComponent} · ${hostName}` : internalService?.label ?? (pipeline === "volt" ? "Volt" : "Mastermind"), namespaceSlug: selectedNamespace, deploymentId: hostName,
          pipelineKind: selectedKind, requireEncryption: hostComponent !== undefined, maxConcurrentRuns: 4,
          ...(pipeline === "volt" || pipeline === "mastermind" ? { archivePipeline, ...(mirrorPipeline ? { mirrorRoot: pipeline } : {}) } : {}),
        });
        setEnrollments([{ label: created.service.name, code: created.code, expiresAt: created.expiresAt }]);
      }
      setConnectionName(""); setHostName("");
      await Promise.all([loadServices(), loadDevices(), loadAgents()]);
      addNotice("success", "One-time setup code created.");
    } catch (error) {
      if (error instanceof ApiError && (error.code === "identity_conflict" || error.code === "conflict")) addNotice("error", "This service/host pair or dedicated mirror root is already active. Use Setup code on the existing connection.");
      else addNotice("error", "Synchronization pipeline could not be created.");
    }
    finally { setPending(false); }
  };
  const createEnrollment = async (id: string) => {
    setPending(true);
    try { const created = await api.createBackupServiceEnrollment(id); setEnrollments([{ label: created.service.name, code: created.code, expiresAt: created.expiresAt }]); addNotice("success", "Replacement setup code created."); }
    catch { addNotice("error", "Backup setup code could not be created."); }
    finally { setPending(false); }
  };
  const revokeService = async (id: string) => {
    setPending(true);
    try { await api.revokeBackupService(id); setRevokeCandidate(undefined); setEnrollments([]); await Promise.all([loadServices(), loadDevices(), loadAgents()]); addNotice("success", "Backup identity and its linked mirror access were revoked."); }
    catch { addNotice("error", "Backup identity could not be revoked."); }
    finally { setPending(false); }
  };
  const createWindowsEnrollment = async (id: string) => { setPending(true); try { const created = await api.createDeviceReplacementEnrollment(id); setEnrollments([{ label: created.device.name, code: created.code, expiresAt: created.expiresAt }]); addNotice("success", created.device.deviceKind === "pluto" ? "Replacement Pluto setup code created." : "Replacement Windows setup code created."); } catch { addNotice("error", "Pipeline setup code could not be created."); } finally { setPending(false); } };
  const revokeDevice = async (id: string) => {
    setPending(true);
    try { await api.revokeDevice(id); setRevokeCandidate(undefined); setEnrollments([]); await loadDevices(); addNotice("success", revokeCandidate?.kind === "pluto" ? "Pluto pipeline access revoked." : "Windows synchronization access revoked."); }
    catch { addNotice("error", "Pipeline access could not be revoked."); }
    finally { setPending(false); }
  };

  const confirmRevoke = () => {
    if (revokeCandidate === undefined || pending) return;
    void (revokeCandidate.kind === "service" ? revokeService(revokeCandidate.id) : revokeDevice(revokeCandidate.id));
  };

  const hostServices = services.filter((service) => service.state === "active" && service.pipelineKind === "host_service");
  const servicePipelines = services.filter((service) => service.state === "active" && service.pipelineKind !== "host_service");
  const windowsDevices = devices.filter((device) => device.state === "active" && device.deviceKind === "windows_sync");
  const plutoDevices = devices.filter(device => device.state === "active" && device.deviceKind === "pluto");
  const activePluto = plutoDevices.filter(device => device.online).length;
  const activeLinux = agents.filter((agent) => agent.observed.online).length;
  const activeWindows = windowsDevices.filter((device) => device.online).length;
  const identityList = (items: readonly BackupServiceInfo[], emptyMessage: string) => <div className="pipeline-connections">{items.length === 0 ? <p className="empty-state">{emptyMessage}</p> : items.map((service) => <NeptunePipelineRow key={service.id} service={service} agent={agents.find((agent) => agent.serviceId === service.id)} pending={pending} onSetup={createEnrollment} onRevoke={() => setRevokeCandidate({ kind: "service", id: service.id, name: service.name })} />)}</div>;

  return <section className="workspace synchronization" aria-labelledby="synchronization-title">
    <PageHeader title="synchronization" id="synchronization-title" />
    <div className="card-grid synchronization-grid">
      <UniversalCard ordinal={1} title="Add pipeline" className="synchronization-card">
        <form className="backup-service-form synchronization-create" onSubmit={event => void createService(event)}>
          <label className="pipeline-create__type">Type<select aria-label="Type" value={pipeline} onChange={event => { setPipeline(event.target.value as typeof pipeline); setEnrollments([]); }}>
            <optgroup label="Host recovery"><option value="host_updater">Servitor recovery</option><option value="host_neptune">Servitor Backup recovery</option><option value="host_gryphon">Gryphon recovery</option><option value="host_wyvern">Wyvern recovery</option><option value="host_window">Window recovery</option></optgroup>
            <optgroup label="Service pipelines">{INTERNAL_PIPELINE_TYPES.map(type => <option key={type.namespace} value={type.namespace}>{type.label}</option>)}<option value="volt">Volt</option><option value="mastermind">Mastermind</option></optgroup>
            <option className="pipeline-type-option--windows" value="windows">Windows files · Hyperion</option>
            <optgroup label="Outdoor files"><option value="pluto">Pluto · Linux files and folders</option></optgroup>
          </select></label>
          {pipeline === "windows" || pipeline === "pluto" ? <label className="pipeline-create__wide">Connection name<input value={connectionName} onChange={event => setConnectionName(event.target.value)} maxLength={80} placeholder={pipeline === "pluto" ? "External backups" : "Office PC"} required /></label> : <label className="pipeline-create__wide">Host name<input value={hostName} onChange={event => setHostName(event.target.value.toLowerCase())} pattern="[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?" maxLength={63} placeholder="vps-1" required /></label>}
          {(pipeline === "volt" || pipeline === "mastermind") && <fieldset className="pipeline-channels">
            <legend>Activate pipelines</legend>
            <label><input type="checkbox" checked={archivePipeline} onChange={event => setArchivePipeline(event.target.checked)} />Recovery archives</label>
            <label><input type="checkbox" checked={mirrorPipeline} onChange={event => setMirrorPipeline(event.target.checked)} />{pipeline === "volt" ? "personal.volt mirror" : "Full vault tree mirror"}</label>
            <small>Select one or both. Automatic scheduling is managed in service Settings.</small>
          </fieldset>}
          <p className="pipeline-preview">Namespace: <code>{hostComponent ?? (pipeline === "windows" ? `# sync windows/${connectionName || "<connection>"}` : pipeline === "pluto" ? `# sync outdoor connections/${connectionName || "<connection>"}` : pipeline)}</code></p>
          <button className="button button--primary" type="submit" disabled={pending}>Create setup code</button>
        </form>
        {enrollments.map(enrollment => <div className="one-time-code" role="status" key={`${enrollment.label}:${enrollment.code}`}><span>{enrollment.label}</span><strong>{enrollment.code}</strong><small>One use · expires {new Date(enrollment.expiresAt).toLocaleString()}.</small></div>)}
      </UniversalCard>
      <UniversalCard ordinal={2} title="Synchronization fleet" className="synchronization-card"><div className="fleet-counters"><div><span>Linux backup workers</span><strong>{activeLinux}</strong><small>online · {agents.length} registered</small></div><div><span>Windows clients</span><strong>{activeWindows}</strong><small>online · {windowsDevices.length} registered</small></div><div><span>Pluto agents</span><strong>{activePluto}</strong><small>online · {plutoDevices.length} registered</small></div></div><p className="setting-meta">Online means a recent heartbeat received by Saturn. Registration and enabled copying are separate states; access is managed on each connection below.</p></UniversalCard>
      <UniversalCard ordinal={3} title="Host services" className="synchronization-card"><p>Active host recovery connections. Each installed service has an independent identity, setup code and revoke lifecycle, and writes only into <code># sync inner services/&lt;service&gt;/&lt;host&gt;</code>.</p>{identityList(hostServices, "No active host pipelines.")}</UniversalCard>
      <UniversalCard ordinal={4} title="Service pipelines" className="synchronization-card"><p>Active service connections. Internal services store recovery archives; Volt and Mastermind use the archive and mirror pipelines selected during registration.</p>{identityList(servicePipelines, "No active service pipelines.")}</UniversalCard>
      <UniversalCard ordinal={5} title="Windows synchronization" className="synchronization-card"><p>Each Windows synchronization client mirrors its selected folders under <code># sync windows/&lt;connection&gt;</code>. Setup codes are one-time; the credential is returned only to the redeeming client.</p><div className="pipeline-connections">{windowsDevices.length === 0 ? <p className="empty-state">No active Windows pipelines.</p> : windowsDevices.map((device) => <article className="pipeline-connection-card pipeline-connection-card--windows" aria-label={device.name} key={device.id}><div className="pipeline-identity"><span className="pipeline-identity__label">Connection name</span><strong>{device.name}</strong><span className="pipeline-identity__type">{device.syncFolderName ? `# sync windows/${device.syncFolderName}` : "Setup required · isolated folder not assigned"}</span><span>{device.state} · {device.lastSeenAt === undefined ? "waiting for first heartbeat" : `last heartbeat ${new Date(device.lastSeenAt).toLocaleString()}`}{device.clientVersion === undefined ? "" : ` · Client ${device.clientVersion}`}</span></div><div className="inline-actions"><button className="button" type="button" disabled={pending || device.state !== "active"} onClick={() => void createWindowsEnrollment(device.id)}>Setup code</button><button className="button button--danger" type="button" disabled={pending || device.state !== "active"} onClick={() => setRevokeCandidate({ kind: "windows", id: device.id, name: device.name })}>Revoke</button></div></article>)}</div></UniversalCard>
    <UniversalCard ordinal={6} title="Outdoor backups · Pluto" className="synchronization-card"><p>Standalone Linux backup workers copy selected files and folders. Configure sources, interval and enable copying in Pluto TUI.</p><div className="pipeline-connections">{plutoDevices.length === 0 ? <p className="empty-state">No active Pluto pipelines.</p> : plutoDevices.map(device => <PlutoPipelineCard key={device.id} device={device} pending={pending} onSetup={() => void createWindowsEnrollment(device.id)} onRevoke={() => setRevokeCandidate({ kind: "pluto", id: device.id, name: device.name })} />)}</div></UniversalCard>
    </div>
    {revokeCandidate === undefined ? null : <ConfirmDialog title={`Revoke ${revokeCandidate.name}?`} description={revokeCandidate.kind === "pluto" ? "This disconnects Pluto and stops access to this pipeline. Stored files and their versions remain unchanged." : revokeCandidate.kind === "windows" ? "This disconnects the Windows synchronization pipeline and revokes this client's access. Stored files remain unchanged." : "This disconnects the pipeline and revokes its backup and linked mirror access. Stored files and recovery archives remain unchanged."} confirmLabel="Revoke pipeline" danger pending={pending} onConfirm={confirmRevoke} onClose={() => setRevokeCandidate(undefined)} />}
  </section>;
}

function SettingsView({ preferences, setPreferences, addNotice, onAnonymous }: {
  readonly preferences: Omit<OwnerPreferences, "updatedAt">;
  readonly setPreferences: (value: Omit<OwnerPreferences, "updatedAt">) => void;
  readonly addNotice: (kind: Notice["kind"], message: string) => void;
  readonly onAnonymous: () => void;
}) {
  const [accentDraft, setAccentDraft] = useState(preferences.accentColor);
  const [trashRetentionDraft, setTrashRetentionDraft] = useState(preferences.trashRetentionDays);
  const [uploadBufferDraft, setUploadBufferDraft] = useState(preferences.uploadBufferGiB);
  const [maximumUploadFileDraft, setMaximumUploadFileDraft] = useState(preferences.maximumUploadFileGiB);
  const [maximumTransferItemsDraft, setMaximumTransferItemsDraft] = useState(preferences.maximumTransferItems);
  const [pending, setPending] = useState(false);
  const [accessKeyDialog, setAccessKeyDialog] = useState(false);
  const [accessKeyChange, setAccessKeyChange] = useState({ currentAccessKey: "", newAccessKey: "", confirmation: "" });
  const [kernelTokenDialog, setKernelTokenDialog] = useState(false);
  const [kernelToken, setKernelToken] = useState("");
  const [kernel, setKernel] = useState<KernelStatus | undefined>();
  const [kernelUrl, setKernelUrl] = useState("");
  const [recovery, setRecovery] = useState<RecoveryStatus | undefined>();
  const [neptune, setNeptune] = useState<NeptuneAvailability | undefined>();
  const [neptuneUnlinking, setNeptuneUnlinking] = useState(false);
  const [gryphon, setGryphon] = useState<GryphonStatus | undefined>();
  const [gryphonError, setGryphonError] = useState("");
  const [gryphonBots, setGryphonBots] = useState<readonly GryphonBot[]>([]);
  const [gryphonBotId, setGryphonBotId] = useState("");
  const [gryphonConnectionDialog, setGryphonConnectionDialog] = useState(false);
  const [restoreDialog, setRestoreDialog] = useState(false);
  const [restoreCandidate, setRestoreCandidate] = useState<RecoveryRestoreCandidate | undefined>();
  const [restoreResult, setRestoreResult] = useState<RecoveryRestoreResult | undefined>();
  const [restoreStage, setRestoreStage] = useState<"idle" | "uploading" | "validating" | "ready" | "applying" | "complete" | "error">("idle");
  const [restoreProgress, setRestoreProgress] = useState(0);
  const [restoreConfirmed, setRestoreConfirmed] = useState(false);
  const [restoreError, setRestoreError] = useState("");
  const restoreInput = useRef<HTMLInputElement>(null);
  const [updates, setUpdates] = useState<UpdateStatus | undefined>();
  const [draggingCard, setDraggingCard] = useState<SettingsCardName | undefined>();
  const [dropCard, setDropCard] = useState<SettingsCardName | undefined>();
  const [dropBuffer, setDropBuffer] = useState<{ readonly capacity?: NonNullable<DropSessionInfo["buffer"]>; readonly sessionTtlMs: number; readonly continuationTtlMs: number; readonly workers: number; readonly intervalMs: number; readonly maximumFileBytes: number } | undefined>();
  const [storage, setStorage] = useState<StorageConnectionStatus | undefined>();
  const [storageDialog, setStorageDialog] = useState(false);
  const [storageDraft, setStorageDraft] = useState<StorageConnectionInput>({ host: "", port: 22, username: "", root: ".", hostFingerprint: "", authMode: "password_file", credential: "" });
  const [storageTested, setStorageTested] = useState(false);
  const [storageConfirmed, setStorageConfirmed] = useState(false);
  const [storageStage, setStorageStage] = useState<"idle" | "testing" | "tested" | "switching">("idle");

  useEffect(() => { setAccentDraft(preferences.accentColor); }, [preferences.accentColor]);
  useEffect(() => { setTrashRetentionDraft(preferences.trashRetentionDays); }, [preferences.trashRetentionDays]);
  useEffect(() => { setUploadBufferDraft(preferences.uploadBufferGiB); }, [preferences.uploadBufferGiB]);
  useEffect(() => { setMaximumUploadFileDraft(preferences.maximumUploadFileGiB); }, [preferences.maximumUploadFileGiB]);
  useEffect(() => { setMaximumTransferItemsDraft(preferences.maximumTransferItems); }, [preferences.maximumTransferItems]);
  useEffect(() => {
    document.documentElement.style.setProperty("--accent", /^#[0-9a-fA-F]{6}$/.test(accentDraft) ? accentDraft : preferences.accentColor);
    return () => { document.documentElement.style.setProperty("--accent", preferences.accentColor); };
  }, [accentDraft, preferences.accentColor]);

  const loadKernel = async () => {
    try { const value = await api.kernelStatus(); setKernel(value); setKernelUrl(value.url ?? ""); }
    catch { setKernel(undefined); }
  };
  const loadRecovery = async () => { try { setRecovery(await api.recoveryStatus()); } catch { setRecovery(undefined); } };
  const loadNeptune = async () => { try { setNeptune(await api.neptuneAvailability()); } catch { setNeptune(previous => ({ installed: null, linked: null, ...previous, state: "unavailable" })); } };
  const loadGryphon = useCallback(async () => {
    try {
      const raw: unknown = await api.gryphonStatus();
      if (typeof raw !== "object" || raw === null || !("connected" in raw) || typeof raw.connected !== "boolean" || !("bot" in raw) || !("binding" in raw) || !("version" in raw) || typeof raw.version !== "string" || (raw.connected && (typeof raw.bot !== "object" || raw.bot === null))) throw new Error("Invalid Gryphon status");
      const value = raw as GryphonStatus;
      setGryphon(value); setGryphonError("");
    }
    catch { setGryphonError("Gryphon is unavailable. Last verified registration is retained."); }
  }, []);
  const loadUpdates = async () => { try { setUpdates(await api.updateStatus()); } catch { setUpdates(undefined); } };
  const loadDropBuffer = async () => { try { setDropBuffer(await api.dropBuffer()); } catch { setDropBuffer(undefined); } };
  const loadStorage = async () => { try { setStorage(await api.storageStatus()); } catch { setStorage(undefined); } };
  useEffect(() => {
    void Promise.all([loadKernel(), loadRecovery(), loadNeptune(), loadGryphon(), loadUpdates(), loadDropBuffer(), loadStorage()]);
  }, [loadGryphon]);

  const persistPreferences = async (candidate: Omit<OwnerPreferences, "updatedAt">, message: string) => {
    const previous = preferences;
    setPreferences(candidate);
    try { setPreferences(ownerPreferences(await api.updatePreferences(candidate))); addNotice("success", message); }
    catch { setPreferences(previous); addNotice("error", "Preferences could not be saved."); }
  };
  const applyAccent = async (event: SyntheticEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!/^#[0-9a-fA-F]{6}$/.test(accentDraft)) { addNotice("error", "Accent must be a six-digit hexadecimal color."); return; }
    setPending(true);
    try { await persistPreferences({ ...preferences, accentColor: accentDraft.toLowerCase() }, "Accent color applied."); }
    finally { setPending(false); }
  };
  const applyTrashRetention = async (event: SyntheticEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!Number.isSafeInteger(trashRetentionDraft) || trashRetentionDraft < 1 || trashRetentionDraft > 365) {
      addNotice("error", "Trash retention must be a whole number from 1 to 365 days.");
      return;
    }
    setPending(true);
    try { await persistPreferences({ ...preferences, trashRetentionDays: trashRetentionDraft }, "Trash retention updated."); }
    finally { setPending(false); }
  };
  const applyTransferLimits = async (event: SyntheticEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!Number.isSafeInteger(uploadBufferDraft) || uploadBufferDraft < 1 || uploadBufferDraft > 8_192) {
      addNotice("error", "Upload buffer must be a whole number from 1 to 8192 GiB.");
      return;
    }
    if (!Number.isSafeInteger(maximumUploadFileDraft) || maximumUploadFileDraft < 1 || maximumUploadFileDraft > 4_096) {
      addNotice("error", "Maximum transfer size must be a whole number from 1 to 4096 GiB.");
      return;
    }
    if (!Number.isSafeInteger(maximumTransferItemsDraft) || maximumTransferItemsDraft < 1 || maximumTransferItemsDraft > 10_000) {
      addNotice("error", "Maximum items must be a whole number from 1 to 10000.");
      return;
    }
    if (maximumUploadFileDraft * 10 > uploadBufferDraft * 9) {
      addNotice("error", "Maximum transfer size must not exceed 90% of the upload buffer.");
      return;
    }
    setPending(true);
    try {
      await persistPreferences({ ...preferences, uploadBufferGiB: uploadBufferDraft, maximumUploadFileGiB: maximumUploadFileDraft, maximumTransferItems: maximumTransferItemsDraft }, "Transfer limits updated.");
      await loadDropBuffer();
    } finally { setPending(false); }
  };
  const changeSidebarMode = (sidebarMode: OwnerPreferences["sidebarMode"]) => {
    if (sidebarMode !== preferences.sidebarMode) void persistPreferences({ ...preferences, sidebarMode }, "Sidebar behavior updated.");
  };
  const persistSettingsOrder = async (next: readonly SettingsCardName[]) => {
    await persistPreferences({ ...preferences, settingsOrder: next }, "Settings order updated.");
  };
  const moveSettingsCard = (source: SettingsCardName, target: SettingsCardName) => {
    if (source === target) return;
    const next = preferences.settingsOrder.filter((item) => item !== source);
    next.splice(next.indexOf(target), 0, source);
    void persistSettingsOrder(next);
  };
  const moveSettingsCardByKeyboard = (event: ReactKeyboardEvent<HTMLButtonElement>, item: SettingsCardName) => {
    if (!event.altKey || !["ArrowUp", "ArrowDown"].includes(event.key)) return;
    event.preventDefault();
    const index = preferences.settingsOrder.indexOf(item);
    const target = preferences.settingsOrder[index + (event.key === "ArrowUp" ? -1 : 1)];
    if (target !== undefined) moveSettingsCard(item, target);
  };
  const changeOwnerAccessKey = async (event: SyntheticEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (accessKeyChange.newAccessKey !== accessKeyChange.confirmation) { addNotice("error", "Replacement Access Key entries do not match."); return; }
    setPending(true);
    try {
      await api.reauthenticate(accessKeyChange.currentAccessKey);
      const result = await api.changeAccessKey(accessKeyChange);
      setAccessKeyChange({ currentAccessKey: "", newAccessKey: "", confirmation: "" });
      setAccessKeyDialog(false);
      addNotice("success", `Access Key changed; ${String(result.revokedSessions)} other session(s) revoked.`);
    } catch { setAccessKeyChange({ currentAccessKey: "", newAccessKey: "", confirmation: "" }); addNotice("error", "Access Key change was rejected; the previous key remains active."); }
    finally { setPending(false); }
  };
  const changeKernelUrl = async () => {
    if (!kernelUrl || kernelUrl === kernel?.url || pending) return;
    setPending(true);
    try { const value = await api.changeKernelUrl(kernelUrl); setKernel(value); setKernelUrl(value.url ?? ""); addNotice("success", "Kernel URL validated and activated."); }
    catch { setKernelUrl(kernel?.url ?? ""); addNotice("error", "Kernel validation failed; the previous URL remains active."); }
    finally { setPending(false); }
  };
  const rotateKernelToken = async (event: SyntheticEvent<HTMLFormElement>) => {
    event.preventDefault(); if (!kernelToken) return; setPending(true);
    try { const value = await api.rotateKernelToken(kernelToken); setKernel(value); setKernelToken(""); setKernelTokenDialog(false); addNotice("success", "Kernel token validated and activated."); }
    catch { setKernelToken(""); addNotice("error", "Kernel token validation failed; the previous token remains active."); }
    finally { setPending(false); }
  };
  const openStorageDialog = () => {
    if (storage?.backend === "local") return;
    setStorageDraft({ host: storage?.host ?? "", port: storage?.port ?? 22, username: storage?.username ?? "", root: storage?.root ?? ".", hostFingerprint: storage?.hostFingerprint ?? "", authMode: storage?.authMode ?? "password_file", credential: "" });
    setStorageTested(false); setStorageConfirmed(false); setStorageStage("idle"); setStorageDialog(true);
  };
  const updateStorageDraft = (patch: Partial<StorageConnectionInput>) => { setStorageDraft((current) => ({ ...current, ...patch })); setStorageTested(false); setStorageStage("idle"); };
  const testStorage = async () => {
    if (pending || !storageDraft.credential) return;
    setPending(true); setStorageStage("testing");
    try { await api.testStorage(storageDraft); setStorageTested(true); setStorageStage("tested"); addNotice("success", "Storage identity, root and credential were verified."); }
    catch { setStorageTested(false); setStorageStage("idle"); addNotice("error", "Storage validation failed. The active profile was not changed."); }
    finally { setPending(false); }
  };
  const switchStorage = async () => {
    if (pending || !storageTested || !storageConfirmed || !storageDraft.credential) return;
    setPending(true); setStorageStage("switching");
    try {
      const result = await api.switchStorage(storageDraft);
      setStorage(result); setStorageDraft((current) => ({ ...current, credential: "" })); setStorageDialog(false);
      addNotice("success", `Storage switched: ${String(result.indexed?.files ?? 0)} files indexed, 0 bytes migrated.`);
      window.setTimeout(() => window.location.assign("/files"), 250);
    } catch { setStorageStage("tested"); addNotice("error", "Storage switch failed; the previous profile and catalog remain active."); }
    finally { setPending(false); }
  };
  const createRecoverySnapshot = async () => {
    if (pending) return;
    setPending(true);
    try {
      const result = await downloadRecoverySnapshot();
      addNotice("success", `${result.filename} created${result.createdAt === undefined ? "" : ` at ${new Date(result.createdAt).toLocaleString("ru-RU")}`} and downloaded.`);
    } catch {
      addNotice("error", "Snapshot creation failed. No incomplete archive was downloaded; retry is safe.");
    } finally {
      setPending(false);
      await loadRecovery();
    }
  };
  const openGryphonConnection = async () => {
    setPending(true);
    try {
      const result = await api.gryphonBots();
      setGryphonBots(result.bots);
      setGryphonBotId(gryphon?.bot?.id ?? "");
      setGryphonConnectionDialog(true);
    }
    catch { addNotice("error", "Gryphon bot list could not be loaded."); }
    finally { setPending(false); }
  };
  const initializeAgent = () => openAgentInitialization({
    component: "Servitor Backup", service: "saturn", description: "Initialize this scoped connection through the local Servitor service. Existing shared agents are reused.",
    codeLabel: "One-time setup code", profile: "Required pipeline: recovery ZIP archive.",
    initialize: input => api.initializeNeptune(input.enrollment_code || "", input.request_id),
    observe: id => agentRequest<InitializationJob>("/operator/updates/flow/jobs/" + encodeURIComponent(id || "")),
    recover: async hint => {
      if (hint?.id) return agentRequest<InitializationJob>("/operator/updates/flow/jobs/" + encodeURIComponent(hint.id));
      const result = await agentRequest<{ jobs: (InitializationJob & { service?: string })[] }>("/operator/updates/flow/jobs");
      return result.jobs.find(job => job.service === "neptune-initialization" &&
        (hint?.request_id ? job.request_id === hint.request_id : !["COMPLETED", "FAILED"].includes(job.state)));
    },
    verify: async () => {
      const availability = await api.neptuneAvailability(); setNeptune(availability);
      return { ready: availability.state === "linked" && availability.linked === true, message: "The scoped archive connection is not verified." };
    },
  });
  const unlinkNeptune = async () => {
    if (!(["linked", "unlinking"].includes(neptune?.state ?? "")) || !await confirmAgentAction({
      title: "Disconnect backup worker", confirmLabel: "Unlink agent",
      message: "Automatic Saturn backups will stop. Saved archives remain available. Other services and the shared backup worker stay connected. Saturn will need a new setup code to link again.",
    })) return;
    setNeptuneUnlinking(true);
    try {
      const accepted = await api.unlinkNeptune();
      for (let attempt = 0; attempt < 600; attempt += 1) {
        const job = await agentRequest<{ state: string; message?: string }>(`/operator/updates/flow/jobs/${encodeURIComponent(accepted.id)}`);
        if (job.state === "COMPLETED") { await loadNeptune(); addNotice("success", "Saturn disconnected from the backup worker. Automatic backups are off."); return; }
        if (job.state === "FAILED") throw new Error(job.message || "Backup disconnection failed");
        await new Promise(resolve => setTimeout(resolve, 1500));
      }
      throw new Error("The backup worker is still finishing an accepted backup. Check its status before retrying.");
    } catch (error) { addNotice("error", error instanceof Error ? error.message : "Backup disconnection failed."); }
    finally { setNeptuneUnlinking(false); }
  };
  useEffect(() => {
    const timer = setInterval(() => { void loadNeptune(); void loadGryphon(); }, 15000);
    return () => clearInterval(timer);
  }, [loadGryphon]);
  const connectGryphon = async (botId: string) => {
    if (!botId || (botId === gryphon?.bot?.id && gryphon.binding)) return;
    setPending(true);
    try { await api.connectGryphon(botId); setGryphonBotId(botId); await loadGryphon(); addNotice("success", "Saturn function and paired Telegram account linked."); }
    catch { addNotice("error", "Saturn function could not be linked."); }
    finally { setPending(false); }
  };
  const disconnectGryphon = async () => {
    if (!await confirmAgentAction({ title: "Unlink service function", message: "Telegram commands and notifications for this service will stop and its Telegram binding will be removed. Other services remain connected.", confirmLabel: "Unlink function" })) return;
    setPending(true);
    try { await api.disconnectGryphon(); setGryphonBotId(""); await loadGryphon(); addNotice("success", "Saturn function unlinked from Gryphon."); }
    catch { addNotice("error", "Saturn function could not be unlinked."); }
    finally { setPending(false); }
  };
  const openRestore = () => {
    setRestoreDialog(true); setRestoreCandidate(undefined); setRestoreResult(undefined); setRestoreStage("idle"); setRestoreProgress(0); setRestoreConfirmed(false); setRestoreError("");
  };
  const chooseRestore = async (file: File | undefined) => {
    if (file === undefined) return;
    if (recovery !== undefined && file.size > recovery.maxArchiveBytes) {
      setRestoreStage("error"); setRestoreError(`Archive exceeds the ${formatBytes(recovery.maxArchiveBytes)} compressed-size limit.`); return;
    }
    setRestoreCandidate(undefined); setRestoreResult(undefined); setRestoreProgress(0); setRestoreConfirmed(false); setRestoreError(""); setRestoreStage("uploading");
    try {
      const candidate = await uploadRecoverySnapshot(
        file,
        (progress) => { setRestoreProgress(progress); if (progress >= 1) setRestoreStage("validating"); },
        recovery?.maxChunkBytes,
      );
      setRestoreCandidate(candidate); setRestoreStage("ready");
    } catch {
      setRestoreStage("error"); setRestoreError("The archive was rejected before mutation. Select a complete compatible Saturn ZIP and try again.");
    } finally {
      if (restoreInput.current !== null) restoreInput.current.value = "";
    }
  };
  const discardRestore = async () => {
    const id = restoreCandidate?.id;
    if (id !== undefined) await api.cancelRecoveryRestore(id).catch(() => undefined);
    setRestoreDialog(false); setRestoreCandidate(undefined); setRestoreResult(undefined); setRestoreStage("idle"); setRestoreProgress(0); setRestoreConfirmed(false); setRestoreError("");
  };
  const applyRestore = async () => {
    if (restoreCandidate === undefined || !restoreConfirmed || restoreStage !== "ready") return;
    setRestoreStage("applying"); setRestoreError("");
    try {
      const result = await api.applyRecoveryRestore(restoreCandidate.id);
      setRestoreResult(result); setRestoreStage("complete"); setRestoreConfirmed(false);
      addNotice("success", `Snapshot restored and verified in ${String(result.measuredRtoMs)} ms. Sign in again before continuing.`);
    } catch (error) {
      setRestoreStage("error");
      setRestoreError(error instanceof ApiError && error.status === 500
        ? "Restore failed. Saturn attempted the verified pre-restore rollback; inspect Logs before retrying."
        : "Restore could not start. Live state was not reported as restored.");
    } finally {
      await loadRecovery().catch(() => undefined);
    }
  };

  const cards: Record<SettingsCardName, ReactNode> = {
    appearance: <div className="settings-groups">
      <form className="settings-group appearance-form" onSubmit={(event) => void applyAccent(event)}>
        <div><h3>Color correction</h3><p>Accent changes preview immediately. Only Apply color persists the value.</p></div>
        <div className="color-control"><input aria-label="Accent color picker" type="color" value={/^#[0-9a-fA-F]{6}$/.test(accentDraft) ? accentDraft : preferences.accentColor} onChange={(event) => setAccentDraft(event.target.value)} /><input aria-label="Accent color" value={accentDraft} onChange={(event) => setAccentDraft(event.target.value)} onBlur={() => setAccentDraft(/^#[0-9a-fA-F]{6}$/.test(accentDraft) ? accentDraft.toLowerCase() : preferences.accentColor)} pattern="#[0-9a-fA-F]{6}" /><button className="button" type="button" onClick={() => setAccentDraft("#00a8ff")}>Reset color</button><button className="button button--primary" type="submit" disabled={pending}>Apply color</button></div>
      </form>
      <fieldset className="settings-group sidebar-mode-fieldset"><legend>Left menu position</legend><p>Reveal the sidebar from the edge or keep it fixed on wide screens.</p><label><input type="checkbox" checked={preferences.sidebarMode === "auto-hide"} onChange={(event) => changeSidebarMode(event.target.checked ? "auto-hide" : "fixed")} />Auto-hide the left menu on wide screens</label></fieldset>
    </div>,
    security: <div className="settings-groups">
      <section className="settings-group settings-group--access"><h3>Changing Access Key</h3><p>Replacement is atomic and revokes every other active browser session.</p><button className="button settings-action" type="button" disabled={pending} onClick={() => setAccessKeyDialog(true)}>Start Access Key change</button></section>
      <section className="settings-group settings-group--kernel"><h3>Connection with Kernel</h3><form className="kernel-url-form" onSubmit={(event) => { event.preventDefault(); void changeKernelUrl(); }}><input aria-label="Kernel URL" title="Press Enter or leave the field to validate a changed endpoint" type="url" value={kernelUrl} onChange={(event) => setKernelUrl(event.target.value)} onBlur={() => void changeKernelUrl()} placeholder="https://kernel.example.net" /><StatusRow label={`${kernel?.identity ?? "Kernel Core"} · revision ${String(kernel?.revision ?? 0)}`} state={kernel === undefined ? "busy" : kernel.reachability === "ready" ? "ready" : "unavailable"} detail={kernel === undefined ? "Checking" : kernel.reachability === "ready" ? "Service Reachability" : kernel.configured ? "Unreachable" : "Not configured"} /></form><button className="button button--wide" type="button" disabled={pending || !kernelUrl} onClick={() => setKernelTokenDialog(true)}>Change secure Kernel access token</button></section>
      <section className="settings-group settings-group--upload-buffer">
        <h3>Transfer limits</h3>
        <p>Uploads and downloads use the same total size and item limits. Each file and subfolder counts as one item.</p>
        <StatusRow label="Local upload buffer" state={dropBuffer?.capacity?.state === "available" || dropBuffer?.capacity?.state === "warning" ? "ready" : "unavailable"} detail={dropBuffer?.capacity === undefined ? "Unavailable" : `${dropBuffer.capacity.state} · ${formatBytes(dropBuffer.capacity.reservedBytes)} / ${formatBytes(dropBuffer.capacity.maxBytes)}`} />
        <form className="upload-limits-form" onSubmit={(event) => void applyTransferLimits(event)}>
          <label>Buffer capacity, GiB<input aria-label="Upload buffer capacity, GiB" type="number" min={1} max={8_192} step={1} value={uploadBufferDraft} onChange={(event) => setUploadBufferDraft(Number(event.target.value))} required /></label>
          <label>Maximum transfer size, GiB<input aria-label="Maximum transfer size, GiB" type="number" min={1} max={4_096} step={1} value={maximumUploadFileDraft} onChange={(event) => setMaximumUploadFileDraft(Number(event.target.value))} required /></label>
          <label>Maximum items<input aria-label="Maximum transfer items" type="number" min={1} max={10_000} step={1} value={maximumTransferItemsDraft} onChange={(event) => setMaximumTransferItemsDraft(Number(event.target.value))} required /></label>
          <button className="button" type="submit" disabled={pending || (uploadBufferDraft === preferences.uploadBufferGiB && maximumUploadFileDraft === preferences.maximumUploadFileGiB && maximumTransferItemsDraft === preferences.maximumTransferItems)}>Save transfer limits</button>
        </form>
        <p className="setting-meta">Maximum transfer size must remain at or below 90% of buffer capacity. New limits apply without restarting Saturn.{dropBuffer === undefined ? " Runtime status is unavailable." : ` ${String(dropBuffer.workers)} workers · ${String(Math.round(dropBuffer.sessionTtlMs / 60_000))} min absolute session.`}</p>
        <button className="button settings-action" type="button" onClick={() => void loadDropBuffer()} disabled={pending}>Refresh buffer</button>
      </section>
      <section className="settings-group"><h3>Trash retention</h3><p>Sets how many days a newly trashed file or folder remains recoverable before automatic permanent deletion.</p><form className="reauth-form trash-retention-form" onSubmit={(event) => void applyTrashRetention(event)}><label>Retention period, days<input aria-label="Trash retention, days" type="number" min={1} max={365} step={1} value={trashRetentionDraft} onChange={(event) => setTrashRetentionDraft(Number(event.target.value))} required /></label><button className="button" type="submit" disabled={pending || trashRetentionDraft === preferences.trashRetentionDays}>Save retention</button></form><p className="setting-meta">Applies to items moved to Trash after saving. Existing deletion deadlines remain unchanged.</p></section>
    </div>,
    storage: <div className="settings-groups">
      <section className="settings-group storage-connection"><h3>{storage?.backend === "local" ? "Local storage" : "Active SFTP profile"}</h3>{storage?.backend === "local" ? <><StatusRow label={storage.root} state={storage.reachability === "ready" ? "ready" : "unavailable"} detail="Managed by the server operator" /><p className="setting-meta">Contact the server operator to change the local storage location.</p></> : <><p>The active SFTP profile is Gateway-only. Credentials are write-only and are never returned to this page.</p><StatusRow label={storage === undefined ? "Storage profile" : `${storage.username}@${storage.host}:${String(storage.port)} · ${storage.root}`} state={storage === undefined ? "busy" : storage.reachability === "ready" ? "ready" : "unavailable"} detail={storage === undefined ? "Checking" : `${storage.source} · revision ${String(storage.revision)}`} /><p className="setting-meta">Changing this profile does not migrate files. Saturn validates and indexes the target as an independent file set.</p><button className="button settings-action" type="button" disabled={pending} onClick={openStorageDialog}>Configure storage</button></>}</section>
      <StorageAnalysisPanel profileId={storage?.profileId} profileRevision={storage?.revision} disabled={pending || storage?.reachability !== "ready"} addNotice={addNotice} />
    </div>,
    backup: <div className="settings-groups backup-content">
      <section className="settings-group backup-manual-group"><h3>Manual snapshot</h3><p>Logical snapshots contain authoritative state and personalization, but no plaintext passwords or service tokens.</p><button className="button settings-action" type="button" disabled={pending || !recovery?.exportEnabled} title={recovery?.reason} onClick={() => void createRecoverySnapshot()}>{pending ? "Creating snapshot…" : "Create and download snapshot"}</button></section>
      <section className="settings-group backup-neptune-group"><h3>Automatic backup to Saturn</h3><p>The backup worker exports the same ZIP as the manual action and uploads it without changing its bytes.</p>
        <StatusRow label="Servitor backup worker:" state={!neptune ? "busy" : neptune.state === "linked" || neptune.state === "unlinking" || neptune.state === "unlinked" && neptune.installed === true ? "ready" : "unavailable"} detail={!neptune ? "Checking" : neptune.state === "linked" ? "Reachability" : neptune.state === "unlinking" ? "Reachability · Unlinking" : neptune.state === "unlinked" ? neptune.installed ? "Reachability · Not linked" : "Not installed" : neptune.state === "authorization_failed" ? "Authorization failed" : neptune.linked ? "Unavailable · last known linked" : "Unavailable · installation unknown"} />
        <BackupPolicyPanel service="saturn" base="/api/v1/operator/neptune/policy" headers={policyHeaders} />
        {neptune?.state === "linked" || neptune?.linked === true ? <button className="button button--danger settings-action backup-unlink-action" type="button" disabled={pending || neptuneUnlinking || !["linked", "unlinking"].includes(neptune.state)} onClick={() => void unlinkNeptune()}>{neptuneUnlinking ? "Disconnecting backup worker…" : neptune.state === "unlinking" ? "Retry backup disconnection" : "Disconnect backup worker"}</button>
          : <button className="button settings-action backup-link-action" type="button" disabled={!neptune || neptune.state === "unavailable" && neptune.linked !== false} onClick={() => initializeAgent()}>{neptune?.state === "authorization_failed" ? "Repair backup connection" : "Connect backup worker"}</button>}
        </section>
      <section className="settings-group backup-restore-group"><h3>Restore snapshot</h3><p>Restore validates the complete archive before replacement and rolls back if post-restore health fails.</p><button className="button settings-action" type="button" disabled={pending || !recovery?.restoreEnabled} title={recovery?.reason} onClick={openRestore}>Browse local snapshot archive</button></section>
    </div>,
    gryphon: <div className="settings-groups bot-connection-groups">
      <section className="settings-group"><h3>Gryphon bot binding</h3><p>Gryphon owns the Telegram connection, service receives only service-scoped commands.</p>
        <div className="gryphon-status-rows">
          <StatusRow label="Local Gryphon agent:" state={!gryphon ? "busy" : gryphonError ? "unavailable" : "ready"} detail={gryphon ? "Reachability" : "Checking"} />
          <StatusRow label="Applied connection:" state={gryphon?.connected && gryphon.binding && !gryphonError ? "ready" : "unavailable"} detail="Reachability" />
        </div>
        {gryphonError && <p role="alert">{gryphonError}</p>}
        <p className="bot-connection-selected">Applied connection: <strong>{gryphon?.connected ? gryphon.bot?.alias ?? "unknown" : "none"}</strong></p>
        <button type="button" className="button settings-action bot-connection-action" disabled={!gryphon || Boolean(gryphonError) || pending} onClick={() => void openGryphonConnection()}>{gryphon?.connected ? "Change Gryphon function" : "Link Gryphon function"}</button>
      </section>
    </div>,
    updates: <div className="settings-groups updates-content"><section className="settings-group update-pipeline-group"><h3>Update pipeline</h3><p>Release discovery comes from Kernel Register; replacement and rollback are performed by the local Servitor.</p><p>Current installed version: <strong className="accent-text">v{updates?.installedVersion ?? "unknown"}</strong></p><div className="settings-status-stack"><StatusRow label="Local Servitor:" state={updates === undefined ? "busy" : updates.updater.state} detail={updates === undefined ? "Checking" : updates.updater.state === "ready" ? "Service Reachability" : updates.updater.reason ?? "Service Unavailable"} /><StatusRow label="Kernel Register:" state={updates === undefined ? "busy" : updates.registry.state} detail={updates === undefined ? "Checking" : updates.registry.state === "ready" ? "Service Reachability" : updates.registry.reason ?? "Service Unavailable"} /></div><button className="button settings-action update-check-action" type="button" disabled={pending} onClick={() => openSaturnUpdates()}>Check for updates</button></section></div>,
    logs: <div className="settings-groups"><ServiceLogsPanel base="/api/v1/activity" beforeParam="before" download="/api/v1/activity/export?limit=10000" /></div>,
  };

  return <section className="workspace settings" aria-labelledby="settings-title">
    <PageHeader title="settings" id="settings-title" />
    <div className="card-grid card-grid--settings">
      {preferences.settingsOrder.map((id, index) => <UniversalCard ordinal={index + 1} title={SETTINGS_CARD_TITLES[id]} className={`settings-card settings-card--${id}${dropCard === id ? " universal-card--drop-target" : ""}`} draggable handleLabel={`Reorder ${id} settings card`} onHandleKeyDown={(event) => moveSettingsCardByKeyboard(event, id)} onDragStart={(event) => { setDraggingCard(id); event.dataTransfer.effectAllowed = "move"; event.dataTransfer.setData("text/plain", id); }} onDragOver={(event) => { if (draggingCard !== undefined && draggingCard !== id) { event.preventDefault(); setDropCard(id); } }} onDrop={(event) => { event.preventDefault(); if (draggingCard !== undefined) moveSettingsCard(draggingCard, id); setDraggingCard(undefined); setDropCard(undefined); }} onDragEnd={() => { setDraggingCard(undefined); setDropCard(undefined); }} key={id}>{cards[id]}</UniversalCard>)}
    </div>
    {accessKeyDialog ? <Dialog title="Change Access Key" description="Enter the current key, then the replacement twice. No field is preloaded." onClose={() => { setAccessKeyDialog(false); setAccessKeyChange({ currentAccessKey: "", newAccessKey: "", confirmation: "" }); }}><form className="dialog-form" onSubmit={(event) => void changeOwnerAccessKey(event)}><label>Current Access Key<OpaqueKeyInput type="password" autoComplete="current-password" value={accessKeyChange.currentAccessKey} onValue={(value) => setAccessKeyChange({ ...accessKeyChange, currentAccessKey: value })} required /></label><label>New Access Key<OpaqueKeyInput type="password" autoComplete="new-password" value={accessKeyChange.newAccessKey} onValue={(value) => setAccessKeyChange({ ...accessKeyChange, newAccessKey: value })} required /></label><label>Confirm new Access Key<OpaqueKeyInput type="password" autoComplete="new-password" value={accessKeyChange.confirmation} onValue={(value) => setAccessKeyChange({ ...accessKeyChange, confirmation: value })} required /></label><div className="dialog__actions"><button className="button" type="button" onClick={() => { setAccessKeyDialog(false); setAccessKeyChange({ currentAccessKey: "", newAccessKey: "", confirmation: "" }); }}>Cancel</button><button className="button button--primary" type="submit" disabled={pending || accessKeyChange.newAccessKey.length === 0 || accessKeyChange.confirmation !== accessKeyChange.newAccessKey}>Change Access Key</button></div></form></Dialog> : null}
    {kernelTokenDialog ? <Dialog title="Change Kernel token" description="The replacement is write-only and activates only after authenticated validation." onClose={() => { setKernelTokenDialog(false); setKernelToken(""); }}><form className="dialog-form" onSubmit={(event) => void rotateKernelToken(event)}><label>Replacement Kernel token<input type="password" autoComplete="new-password" value={kernelToken} minLength={32} onChange={(event) => setKernelToken(event.target.value)} required /></label><div className="dialog__actions"><button className="button" type="button" onClick={() => { setKernelTokenDialog(false); setKernelToken(""); }}>Cancel</button><button className="button button--primary" type="submit" disabled={pending || kernelToken.length < 32}>Validate and rotate</button></div></form></Dialog> : null}
    {gryphonConnectionDialog ? <Dialog title="Gryphon Connection" className="gryphon-choice-dialog" onClose={() => setGryphonConnectionDialog(false)} dismissible={!pending}>
      <p className="gryphon-choice-intro">Select a connection already applied through Gryphon</p>
      <div className="gryphon-choice-layout">
        <div className="gryphon-choice-list">{gryphonBots.some((bot) => bot.state === "ready" || bot.id === gryphon?.bot?.id) ? gryphonBots.filter((bot) => bot.state === "ready" || bot.id === gryphon?.bot?.id).map((bot) => <button key={bot.id} type="button" className={`gryphon-choice${gryphonBotId === bot.id ? " is-selected" : ""}`} aria-pressed={gryphonBotId === bot.id} disabled={bot.state !== "ready" || pending} onClick={() => void connectGryphon(bot.id)}><span className="gryphon-choice-check" aria-hidden="true" />{bot.username ? `@${bot.username}` : bot.alias}</button>) : <p>No paired bots are available. Register and pair one with sudo servitor tui.</p>}</div>
        {gryphon?.connected && gryphon.bot ? <div className="gryphon-adapter-config"><strong>Active adapter config:</strong><span>Bot: {gryphon.bot.alias}</span><span>{gryphon.bot.username ? `Telegram: @${gryphon.bot.username}` : "Telegram account paired in Gryphon"}</span><span>Saturn function: active</span></div> : null}
      </div>
      {gryphon?.connected && <button type="button" className="button gryphon-unlink-action" disabled={pending} onClick={() => void disconnectGryphon()}>Unlink all adapters</button>}
    </Dialog> : null}
    {storageDialog ? <Dialog title="Configure storage" description="Connect an independent SFTP file set. No files are copied from or deleted in the current storage." className="storage-dialog" dismissible={false} onClose={() => undefined}>
      <form className="dialog-form storage-dialog__form" onSubmit={(event) => { event.preventDefault(); void testStorage(); }} autoComplete="off">
        <div className="storage-dialog__grid">
          <label>Host<input value={storageDraft.host} maxLength={255} onChange={(event) => updateStorageDraft({ host: event.target.value })} required /></label>
          <label>Port<input type="number" min={1} max={65_535} value={storageDraft.port} onChange={(event) => updateStorageDraft({ port: Number(event.target.value) })} required /></label>
          <label>User<input value={storageDraft.username} maxLength={255} onChange={(event) => updateStorageDraft({ username: event.target.value })} required /></label>
          <label>Root<input value={storageDraft.root} maxLength={1_024} onChange={(event) => updateStorageDraft({ root: event.target.value })} required /></label>
          <label className="storage-dialog__wide">Pinned host fingerprint<input value={storageDraft.hostFingerprint} placeholder="SHA256:…" pattern={"SHA256:[A-Za-z0-9+\\/]{43}=?"} onChange={(event) => updateStorageDraft({ hostFingerprint: event.target.value })} required /></label>
          <label>Authentication<select value={storageDraft.authMode} onChange={(event) => updateStorageDraft({ authMode: event.target.value as StorageConnectionInput["authMode"], credential: "" })}><option value="password_file">Password</option><option value="private_key_file">Private key</option></select></label>
          <label className="storage-dialog__wide">{storageDraft.authMode === "password_file" ? "New storage password" : "Private key PEM"}{storageDraft.authMode === "password_file" ? <input type="password" autoComplete="new-password" value={storageDraft.credential} onChange={(event) => updateStorageDraft({ credential: event.target.value })} required /> : <textarea autoComplete="off" rows={6} value={storageDraft.credential} onChange={(event) => updateStorageDraft({ credential: event.target.value })} required />}</label>
        </div>
        <p className="setting-meta">The credential begins empty, is sent only for this action and is never readable through the API.</p>
        {storageStage === "testing" ? <p role="status" className="accent-text">Testing pinned host identity, authentication and root…</p> : null}
        {storageStage === "tested" ? <p role="status" className="storage-test-success">Connection verified. Changing any field requires another test.</p> : null}
        <label className="storage-switch-confirm"><input type="checkbox" checked={storageConfirmed} onChange={(event) => setStorageConfirmed(event.target.checked)} />Use the target as an independent file set. Rebuild the active index, revoke shares and devices, clear pending transfers, and migrate zero file bytes.</label>
        <div className="dialog__actions"><button className="button" type="button" disabled={pending} onClick={() => { setStorageDialog(false); setStorageDraft((current) => ({ ...current, credential: "" })); setStorageTested(false); setStorageConfirmed(false); }}>Cancel and discard credential</button><button className="button" type="submit" disabled={pending || !storageDraft.credential}>{storageStage === "testing" ? "Testing…" : "Test connection"}</button><button className="button button--danger" type="button" disabled={pending || !storageTested || !storageConfirmed} onClick={() => void switchStorage()}>{storageStage === "switching" ? "Indexing and switching…" : "Switch without migration"}</button></div>
      </form>
    </Dialog> : null}
    {restoreDialog ? <Dialog title="Restore snapshot" description="Select a local Saturn ZIP. The complete archive is bounded and validated before replacement can begin." dismissible={["idle", "error", "complete"].includes(restoreStage)} onClose={() => { if (["idle", "error", "complete"].includes(restoreStage)) void discardRestore(); }}>
      <div className="restore-workflow" aria-live="polite">
        {restoreStage === "idle" ? <><p>No file has been selected. The operating-system picker opens from the control below.</p><label className="button restore-file-button">Choose snapshot<input ref={restoreInput} type="file" accept=".zip,application/zip" onChange={(event) => void chooseRestore(event.target.files?.[0])} /></label></> : null}
        {["uploading", "validating"].includes(restoreStage) ? <div className="restore-progress"><p>{restoreStage === "uploading" ? `Uploading protected local copy · ${(restoreProgress * 100).toFixed(1)}%` : "Validating manifest, bounds and every member checksum…"}</p><progress aria-label="Restore archive preparation" max={1} value={restoreStage === "validating" ? 1 : restoreProgress} /></div> : null}
        {restoreStage === "ready" && restoreCandidate !== undefined ? <>
          <dl className="restore-metadata"><div><dt>File</dt><dd>{restoreCandidate.filename}</dd></div><div><dt>Size</dt><dd>{formatBytes(restoreCandidate.archiveBytes)}</dd></div><div><dt>Format</dt><dd>{restoreCandidate.schema}</dd></div><div><dt>Created</dt><dd>{new Date(restoreCandidate.createdAt).toLocaleString("ru-RU")}</dd></div><div><dt>Members</dt><dd>{restoreCandidate.memberCount}</dd></div><div><dt>Digest</dt><dd title={restoreCandidate.archiveSha256}>{restoreCandidate.archiveSha256.slice(0, 16)}…</dd></div></dl>
          <label className="restore-confirm"><input type="checkbox" checked={restoreConfirmed} onChange={(event) => setRestoreConfirmed(event.target.checked)} />Replace Saturn control-plane state with this snapshot. Current state is first saved to a verified pre-restore archive; user-file bytes in Storage Box are not replaced.</label>
          <div className="dialog__actions"><button className="button" type="button" onClick={() => void discardRestore()}>Discard selected archive</button><button className="button button--danger" type="button" disabled={!restoreConfirmed} onClick={() => void applyRestore()}>Restore and replace</button></div>
        </> : null}
        {restoreStage === "applying" ? <div className="restore-progress"><p>Pre-restore snapshot → write barrier → transactional database restore → migrations → health verification.</p><progress aria-label="Restore in progress" /></div> : null}
        {restoreStage === "error" ? <><p className="restore-error" role="alert">{restoreError}</p><div className="dialog__actions"><button className="button" type="button" onClick={() => void discardRestore()}>Close</button><label className="button restore-file-button">Choose another snapshot<input ref={restoreInput} type="file" accept=".zip,application/zip" onChange={(event) => void chooseRestore(event.target.files?.[0])} /></label></div></> : null}
        {restoreStage === "complete" && restoreResult !== undefined ? <><p className="restore-success" role="status">Restore complete. Database invariants passed in {restoreResult.measuredRtoMs} ms.</p><dl className="restore-metadata">{Object.entries(restoreResult.verification).map(([name, count]) => <div key={name}><dt>{name}</dt><dd>{count}</dd></div>)}</dl><p className="muted">Owner browser sessions are deliberately absent from snapshots. Sign in again to continue against the restored state.</p><div className="dialog__actions"><button className="button button--primary" type="button" onClick={onAnonymous}>Return to login</button></div></> : null}
      </div>
    </Dialog> : null}
  </section>;
}

function SidebarBrand() {
  return <div className="sidebar__brand"><img className="sidebar__logo" src={saturnLogo} alt="" aria-hidden="true" /><strong>saturn</strong></div>;
}

function AuthenticatedApp({ health, onAnonymous, initialAccentColor }: { readonly health: GatewayHealth; readonly onAnonymous: () => void; readonly initialAccentColor: string }) {
  const [route, setRoute] = useState<OwnerRoute>(() => ownerRouteFromPathname(window.location.pathname));
  const [ownerHistory, setOwnerHistory] = useState<OwnerHistory>(() => ({ session: crypto.randomUUID(), index: 0, routes: [route] }));
  const ownerHistoryRef = useRef(ownerHistory);
  const [mobileMenu, setMobileMenu] = useState(false);
  const [narrowViewport, setNarrowViewport] = useState(() => typeof window.matchMedia === "function" && window.matchMedia("(max-width: 720px)").matches);
  const [sidebarReveal, setSidebarReveal] = useState(false);
  const [dragging, setDragging] = useState<PrimaryViewName | undefined>();
  const [dropTarget, setDropTarget] = useState<{ readonly id: PrimaryViewName; readonly edge: "before" | "after" } | undefined>();
  const [navigationSaving, setNavigationSaving] = useState(false);
  const [navigationAnnouncement, setNavigationAnnouncement] = useState("");
  const [notices, setNotices] = useState<readonly Notice[]>([]);
  const [preferences, setPreferences] = useState<Omit<OwnerPreferences, "updatedAt">>(() => ({ ...defaultPreferences, accentColor: initialAccentColor }));
  const [shareCapabilities, setShareCapabilities] = useState<Readonly<Record<string, string>>>({});
  const quickUpload = useRef<HTMLInputElement>(null);
  const mobileMenuButton = useRef<HTMLButtonElement>(null);
  const [quickPending, setQuickPending] = useState(false);
  const addNotice = (kind: Notice["kind"], message: string) => {
    const id = crypto.randomUUID();
    setNotices((current) => [...current.slice(-4), { id, kind, message }]);
    if (kind !== "error") window.setTimeout(() => setNotices((current) => current.filter((item) => item.id !== id)), 4_500);
  };
  useEffect(() => {
    void api.preferences().then((value) => setPreferences(ownerPreferences(value))).catch(() => undefined);
  }, []);
  useEffect(() => {
    const canonical = ownerRouteUrl(ownerRouteFromPathname(window.location.pathname));
    const currentState = typeof window.history.state === "object" && window.history.state !== null ? window.history.state as Record<string, unknown> : {};
    window.history.replaceState({ ...currentState, [OWNER_HISTORY_KEY]: { session: ownerHistoryRef.current.session, index: 0 } }, "", canonical);
    const restoreRoute = () => {
      const next = ownerRouteFromPathname(window.location.pathname);
      const current = ownerHistoryRef.current;
      const index = ownerHistoryIndex(window.history.state, current);
      const known = index === undefined ? undefined : current.routes[index];
      const history: OwnerHistory = known !== undefined && ownerRouteUrl(known) === ownerRouteUrl(next)
        ? { ...current, index: index ?? 0 }
        : { session: crypto.randomUUID(), index: 0, routes: [next] };
      if (history.session !== current.session) {
        const state = typeof window.history.state === "object" && window.history.state !== null ? window.history.state as Record<string, unknown> : {};
        window.history.replaceState({ ...state, [OWNER_HISTORY_KEY]: { session: history.session, index: history.index } }, "", window.location.href);
      }
      ownerHistoryRef.current = history;
      setOwnerHistory(history);
      setRoute(next);
    };
    window.addEventListener("popstate", restoreRoute);
    return () => window.removeEventListener("popstate", restoreRoute);
  }, []);
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const query = window.matchMedia("(max-width: 720px)");
    const update = () => { setNarrowViewport(query.matches); if (!query.matches) setMobileMenu(false); };
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  useEffect(() => {
    if (!mobileMenu) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setMobileMenu(false);
      mobileMenuButton.current?.focus();
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [mobileMenu]);
  useLayoutEffect(() => {
    const root = document.documentElement;
    root.style.setProperty("--accent", preferences.accentColor);
  }, [preferences.accentColor]);
  const commitRoute = useCallback((next: OwnerRoute, replace = false) => {
    const current = ownerHistoryRef.current;
    const history: OwnerHistory = replace
      ? { ...current, routes: current.routes.map((item, index) => index === current.index ? next : item) }
      : { ...current, index: current.index + 1, routes: [...current.routes.slice(0, current.index + 1), next] };
    const currentState = replace && typeof window.history.state === "object" && window.history.state !== null ? window.history.state as Record<string, unknown> : {};
    window.history[replace ? "replaceState" : "pushState"]({ ...currentState, [OWNER_HISTORY_KEY]: { session: history.session, index: history.index } }, "", ownerRouteUrl(next));
    ownerHistoryRef.current = history;
    setOwnerHistory(history);
    setRoute(next);
  }, []);
  const navigate = (next: ViewName) => {
    commitRoute({ view: next, folderSegments: [] });
    setMobileMenu(false);
  };
  const navigateFilesPath = useCallback((folderSegments: readonly string[], replace = false) => {
    commitRoute({ view: "files", folderSegments }, replace);
  }, [commitRoute]);
  const navigateNewStoragePath = useCallback((folderSegments: readonly string[], replace = false) => {
    commitRoute({ view: "storage-new", folderSegments }, replace);
  }, [commitRoute]);
  const navigateInboxPath = useCallback((folderSegments: readonly string[], replace = false) => {
    commitRoute({ view: "inbox", folderSegments }, replace);
  }, [commitRoute]);
  const rememberShareCapability = useCallback((id: string, url: string) => {
    setShareCapabilities((current) => ({ ...current, [id]: url }));
  }, []);
  const forgetShareCapability = useCallback((id: string) => {
    setShareCapabilities((current) => Object.fromEntries(Object.entries(current).filter(([shareId]) => shareId !== id)));
  }, []);
  const runQuickUpload = async (files: readonly File[]) => {
    if (files.length === 0) return;
    const limit = uploadSelectionLimit(preferenceTransferLimits(preferences), files.length, files);
    if (limit !== undefined) {
      if (quickUpload.current !== null) quickUpload.current.value = "";
      addNotice("error", limit);
      return;
    }
    setQuickPending(true);
    try { for (const file of files) await uploadFile(file, DROP_POINT_RESOURCE_ID, undefined, () => undefined); addNotice("success", "Quick upload committed to Drop Point."); }
    catch (error) { if (error instanceof ApiError && error.status === 401) onAnonymous(); else addNotice("error", "Quick upload failed before commit."); }
    finally { setQuickPending(false); if (quickUpload.current !== null) quickUpload.current.value = ""; }
  };
  const logout = async () => {
    try { await api.logout(); } finally { onAnonymous(); }
  };
  const persistNavigationOrder = async (nextOrder: readonly PrimaryViewName[]) => {
    if (navigationSaving || nextOrder.every((item, index) => preferences.navigationOrder[index] === item)) return;
    const previous = preferences;
    const candidate = { ...preferences, navigationOrder: nextOrder };
    setPreferences(candidate);
    setNavigationSaving(true);
    try {
      const saved = await api.updatePreferences(candidate);
      setPreferences(ownerPreferences(saved));
      setNavigationAnnouncement(`Navigation order updated. ${NAV_ITEMS[nextOrder[0] ?? "files"].label} is first.`);
    } catch {
      setPreferences(previous);
      addNotice("error", "Navigation order could not be saved.");
    } finally {
      setNavigationSaving(false);
    }
  };
  const reorderNavigation = (source: PrimaryViewName, target: PrimaryViewName, edge: "before" | "after") => {
    if (source === target) return;
    const next = preferences.navigationOrder.filter((item) => item !== source) as PrimaryViewName[];
    const targetIndex = next.indexOf(target);
    next.splice(targetIndex + (edge === "after" ? 1 : 0), 0, source);
    void persistNavigationOrder(next);
  };
  const moveNavigationByKeyboard = (event: ReactKeyboardEvent<HTMLButtonElement>, item: PrimaryViewName) => {
    if (!event.altKey || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
    event.preventDefault();
    const current = preferences.navigationOrder.indexOf(item);
    const nextIndex = current + (event.key === "ArrowUp" ? -1 : 1);
    if (nextIndex < 0 || nextIndex >= preferences.navigationOrder.length) return;
    const target = preferences.navigationOrder[nextIndex];
    if (target !== undefined) reorderNavigation(item, target, event.key === "ArrowUp" ? "before" : "after");
  };
  const sidebarVisible = narrowViewport
    ? mobileMenu
    : preferences.sidebarMode === "fixed" || sidebarReveal;
  return (
    <div className={`app-shell ${preferences.sidebarMode === "auto-hide" ? "app-shell--auto-hide" : ""}`}>
      <button ref={mobileMenuButton} className="mobile-menu-button" type="button" onClick={() => setMobileMenu((value) => !value)} aria-expanded={mobileMenu} aria-controls="primary-navigation"><span aria-hidden="true">☰</span> Menu</button>
      <button className="sidebar-activation-strip" type="button" aria-label="Reveal navigation" onMouseEnter={() => setSidebarReveal(true)} onFocus={() => setSidebarReveal(true)} onClick={() => setSidebarReveal(true)} />
      {mobileMenu ? <button className="sidebar-backdrop" type="button" aria-label="Close navigation" onClick={() => { setMobileMenu(false); mobileMenuButton.current?.focus(); }} /> : null}
      <aside
        className={`sidebar ${mobileMenu ? "sidebar--open" : ""} ${sidebarReveal ? "sidebar--revealed" : ""}`}
        id="primary-navigation"
        aria-hidden={!sidebarVisible}
        inert={!sidebarVisible ? true : undefined}
        onMouseEnter={() => setSidebarReveal(true)}
        onMouseLeave={() => setSidebarReveal(false)}
        onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setSidebarReveal(false); }}
      >
        <SidebarBrand />
        <nav aria-label="Primary">
          {preferences.navigationOrder.map((id) => {
            const item = NAV_ITEMS[id];
            const targetClass = dropTarget?.id === id ? ` nav-item--drop-${dropTarget.edge}` : "";
            return <button
              type="button"
              aria-label={item.label}
              aria-current={route.view === id ? "page" : undefined}
              aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
              className={`${route.view === id ? "nav-item nav-item--active" : "nav-item"}${targetClass}`}
              draggable={!navigationSaving}
              key={id}
              title="Drag to reorder · Alt+↑/↓"
              onClick={() => navigate(id)}
              onKeyDown={(event) => moveNavigationByKeyboard(event, id)}
              onDragStart={(event: DragEvent<HTMLButtonElement>) => { setDragging(id); event.dataTransfer.effectAllowed = "move"; event.dataTransfer.setData("text/plain", id); }}
              onDragOver={(event: DragEvent<HTMLButtonElement>) => { if (dragging === undefined || dragging === id) return; event.preventDefault(); const box = event.currentTarget.getBoundingClientRect(); setDropTarget({ id, edge: event.clientY < box.top + box.height / 2 ? "before" : "after" }); }}
              onDrop={(event: DragEvent<HTMLButtonElement>) => { event.preventDefault(); if (dragging !== undefined && dropTarget !== undefined) reorderNavigation(dragging, dropTarget.id, dropTarget.edge); setDragging(undefined); setDropTarget(undefined); }}
              onDragEnd={() => { setDragging(undefined); setDropTarget(undefined); }}
            ><span className="nav-item__label">{item.label}</span><span className="nav-item__ordinal" aria-hidden="true">{String(preferences.navigationOrder.indexOf(id) + 1).padStart(2, "0")}</span></button>;
          })}
        </nav>
        <p className="sr-only" aria-live="polite">{navigationAnnouncement}</p>
        <div className="sidebar__bottom"><button type="button" aria-current={route.view === "documentation" ? "page" : undefined} onClick={() => navigate("documentation")}>Documentation</button><button type="button" onClick={() => void logout()}>Logout</button></div>
      </aside>
      <main className={`content${route.view === "documentation" ? " content--documentation" : ""}`} id="main-content">
        {route.view !== "documentation" ? null : <div className="global-actions"><button className="button button--primary" type="button" disabled={quickPending} onClick={() => quickUpload.current?.click()}>{quickPending ? "Uploading…" : "Quick upload"}</button><input ref={quickUpload} aria-label="Choose files for quick upload" className="visually-hidden-input" type="file" multiple onChange={(event) => void runQuickUpload([...event.target.files ?? []])} /></div>}
        {route.view === "dashboard" ? <DashboardView preferences={preferences} setPreferences={setPreferences} addNotice={addNotice} /> : null}
        {route.view === "files" ? <FilesView preferences={preferences} initialFolderId={ROOT_RESOURCE_ID} title="Storage" routeSegments={route.folderSegments} onPathChange={navigateFilesPath} shareCapabilities={shareCapabilities} onShareCapabilityCreated={rememberShareCapability} onShareCapabilityRevoked={forgetShareCapability} addNotice={addNotice} onUnauthorized={onAnonymous} /> : null}
        {route.view === "storage-new" ? <FilesView preferences={preferences} initialFolderId={ROOT_RESOURCE_ID} title="Storage" presentation="new" routeSegments={route.folderSegments} onPathChange={navigateNewStoragePath} storageHistory={{ canBack: ownerHistory.routes[ownerHistory.index - 1]?.view === "storage-new", canForward: ownerHistory.routes[ownerHistory.index + 1]?.view === "storage-new", onBack: () => window.history.back(), onForward: () => window.history.forward() }} shareCapabilities={shareCapabilities} onShareCapabilityCreated={rememberShareCapability} onShareCapabilityRevoked={forgetShareCapability} addNotice={addNotice} onUnauthorized={onAnonymous} /> : null}
        {route.view === "inbox" ? <InHouseDropView preferences={preferences} health={health.gateway} routeSegments={route.folderSegments} onPathChange={navigateInboxPath} shareCapabilities={shareCapabilities} onShareCapabilityCreated={rememberShareCapability} onShareCapabilityRevoked={forgetShareCapability} addNotice={addNotice} onUnauthorized={onAnonymous} /> : null}
        {route.view === "shared" ? <SharedView shareCapabilities={shareCapabilities} onShareCapabilityCreated={rememberShareCapability} onShareCapabilityRevoked={forgetShareCapability} addNotice={addNotice} onAnonymous={onAnonymous} /> : null}
        {route.view === "synchronization" ? <SynchronizationView addNotice={addNotice} /> : null}
        {route.view === "trash" ? <TrashView retentionDays={preferences.trashRetentionDays} addNotice={addNotice} onUnauthorized={onAnonymous} /> : null}
        {route.view === "settings" ? <SettingsView preferences={preferences} setPreferences={setPreferences} addNotice={addNotice} onAnonymous={onAnonymous} /> : null}
        {route.view === "documentation" ? <DocumentationPage /> : null}
      </main>
      <NoticeStack notices={notices} dismiss={(id) => setNotices((current) => current.filter((item) => item.id !== id))} />
    </div>
  );
}

function OwnerApp({ initialAccentColor }: { readonly initialAccentColor: string }) {
  const health = useGatewayHealth();
  const [auth, setAuth] = useState<"checking" | "anonymous" | "authenticated">("checking");
  useEffect(() => {
    let active = true;
    void api.session().then(() => { if (active) setAuth("authenticated"); }).catch(() => { if (active) setAuth("anonymous"); });
    return () => { active = false; };
  }, []);
  if (auth === "checking") return <main className="boot-state" role="status">Opening Saturn…</main>;
  if (auth === "anonymous") return <LoginView health={health.gateway} onAuthenticated={() => setAuth("authenticated")} />;
  return <AuthenticatedApp health={health} onAnonymous={() => setAuth("anonymous")} initialAccentColor={initialAccentColor} />;
}

function DropApp() {
  return <DropView health={useGatewayHealth().gateway} />;
}

export function App() {
  const [initialAccentColor, setInitialAccentColor] = useState<string>();
  const [recoveryStorage, setRecoveryStorage] = useState<"ready" | Error>();
  useEffect(() => {
    let active = true;
    void hydrateUploadRecovery().then(() => { if (active) setRecoveryStorage("ready"); }).catch((error: unknown) => {
      if (active) setRecoveryStorage(error instanceof Error ? error : new Error("Upload recovery storage is unavailable."));
    });
    return () => { active = false; };
  }, []);
  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    const finish = (accentColor: string) => {
      if (!active) return;
      active = false;
      window.clearTimeout(timeout);
      document.documentElement.style.setProperty("--accent", accentColor);
      setInitialAccentColor(accentColor);
    };
    const timeout = window.setTimeout(() => {
      controller.abort();
      finish(defaultPreferences.accentColor);
    }, 5_000);
    void api.publicAppearance(controller.signal).then((appearance) => {
      finish(/^#[0-9a-fA-F]{6}$/.test(appearance.accentColor) ? appearance.accentColor : defaultPreferences.accentColor);
    }).catch(() => finish(defaultPreferences.accentColor));
    return () => { active = false; window.clearTimeout(timeout); controller.abort(); };
  }, []);
  if (initialAccentColor === undefined) return <main className="boot-state" role="status">Opening Saturn…</main>;
  const route = window.location.pathname.replace(/\/+$/, "");
  const share = /^\/s\/([A-Za-z0-9_-]{43})$/.exec(route);
  return <>{recoveryStorage instanceof Error ? <p role="alert">{recoveryStorage.message}</p> : null}{route === "/drop" ? <DropApp /> : share?.[1] === undefined ? <OwnerApp initialAccentColor={initialAccentColor} /> : <PublicShareView token={share[1]} />}</>;
}
