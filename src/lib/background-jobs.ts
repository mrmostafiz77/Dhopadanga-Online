import { useSyncExternalStore } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import pdfjsWorker from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { toDisplayDigits } from '../i18n.ts';
import type {
  AppLanguage,
  DatasetInfo,
  OcrDraftItem,
  OcrJobItem,
} from '../types.ts';
import { apiFetch } from './api.ts';
import {
  createCloudFileEntry,
  draftsToCloudVoterRows,
  fetchCloudFileVoterRows,
  generateCloudFileId,
  isCloudSyncAuthenticated,
  listCloudFiles,
  syncCompleteSpreadsheetToCloud,
  uploadBlobChunksToCloud,
  uploadRecordsAndCompleteCloudFile,
  type CloudFileMeta,
} from './cloud-sync.ts';
import { parseSpreadsheetFile } from './export-utils.ts';
import {
  listUploadedFilesMeta,
  saveUploadedFileBlob,
  updateUploadedFileMetadata,
  type UploadedFileMeta,
} from './offline-db.ts';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfjsWorker;

const MAX_OCR_IMAGE_DIMENSION = 1680;
const MAX_OCR_BASE64_CHARS = 1_600_000;
const MAX_CACHED_PREVIEWS = 12;
const IMPORT_CHUNK_SIZE = 1000;
const MAX_RECOVERY_PASSES = 8;

export interface ImportBatchInfo {
  id: number;
  datasetId?: number | null;
  fileName: string;
  format: string;
  totalRows: number;
  insertedRows: number;
  duplicateRows: number;
  errorRows: number;
  errorReportJson: Array<{ row: number; reason: string }> | null;
  createdAt: string;
}

export interface OcrContextForm {
  datasetName: string;
  sourceAuthority: string;
  district: string;
  upazila: string;
  unionMunicipality: string;
  wardNo: string;
  area: string;
  defaultGender: string;
}

export interface OcrProgressState {
  running: boolean;
  pausedOffline: boolean;
  current: number;
  total: number;
  fileName: string;
  statusText: string;
  currentPass: number;
}

export interface ImportProgressState {
  running: boolean;
  pausedOffline: boolean;
  currentChunk: number;
  totalChunks: number;
  fileName: string;
  statusText: string;
}

interface OcrPageTask {
  pageNumber: number;
  getPayload: () => Promise<{ dataUrl: string; mimeType: string }>;
}

export interface BackgroundJobsState {
  ocrContext: OcrContextForm;
  jobs: OcrJobItem[];
  datasets: DatasetInfo[];
  batches: ImportBatchInfo[];
  activeJob: OcrJobItem | null;
  drafts: OcrDraftItem[];
  completedPageNumbers: number[];
  totalTaskPages: number;
  pagePreviews: Record<number, string>;
  selectedPagePreview: number;
  ocrProgress: OcrProgressState;
  pendingRetryCount: number;
  ocrError: string;
  ocrNotice: string;
  previewRows: Array<Record<string, unknown>>;
  importFileName: string;
  importFormat: string;
  importDatasetName: string;
  importProgress: ImportProgressState;
  importResult: ImportBatchInfo | null;
  importError: string;
  uploadedFiles: UploadedFileMeta[];
  cloudFiles: CloudFileMeta[];
  cloudSyncing: boolean;
  cloudSyncError: string;
}

const DEFAULT_OCR_CONTEXT: OcrContextForm = {
  datasetName: '',
  sourceAuthority: 'Bangladesh Election Commission — Authorized Ward Roll',
  district: 'লক্ষ্মীপুর',
  upazila: 'লক্ষ্মীপুর সদর',
  unionMunicipality: 'লাহারকান্দি ইউনিয়ন',
  wardNo: '৩',
  area: 'হাবিবপুর',
  defaultGender: 'male',
};

function createInitialState(): BackgroundJobsState {
  return {
    ocrContext: { ...DEFAULT_OCR_CONTEXT },
    jobs: [],
    datasets: [],
    batches: [],
    activeJob: null,
    drafts: [],
    completedPageNumbers: [],
    totalTaskPages: 0,
    pagePreviews: {},
    selectedPagePreview: 1,
    ocrProgress: {
      running: false,
      pausedOffline: false,
      current: 0,
      total: 0,
      fileName: '',
      statusText: '',
      currentPass: 1,
    },
    pendingRetryCount: 0,
    ocrError: '',
    ocrNotice: '',
    previewRows: [],
    importFileName: '',
    importFormat: 'csv',
    importDatasetName: '',
    importProgress: {
      running: false,
      pausedOffline: false,
      currentChunk: 0,
      totalChunks: 0,
      fileName: '',
      statusText: '',
    },
    importResult: null,
    importError: '',
    uploadedFiles: [],
    cloudFiles: [],
    cloudSyncing: false,
    cloudSyncError: '',
  };
}

let state: BackgroundJobsState = createInitialState();
const listeners = new Set<() => void>();
let onDataMutatedCallback: (() => void) | null = null;

// Active background PDF / task runtime handles (live outside React lifecycle)
let runGeneration = 0;
let activePdfTask: pdfjsLib.PDFDocumentLoadingTask | null = null;
let activePdfObjectUrl: string | null = null;
let pageTasksMap: Record<number, OcrPageTask> = {};
let pendingRetrySession: {
  jobId: number;
  fileName: string;
  pages: OcrPageTask[];
  context: OcrContextForm;
  lang: AppLanguage;
} | null = null;
const hydratedCloudIds = new Set<string>();
const cloudJobUploads = new Map<
  number,
  {
    fileId: string;
    datasetName: string;
    totalPages: number;
    chunkPromise: Promise<{ totalChunks: number; chunkedFileStored: boolean }>;
  }
>();
let pendingImportFile: { localFileId: string; file: File } | null = null;
let activeCloudSyncPromise: Promise<void> | null = null;

function emitChange() {
  for (const listener of listeners) {
    listener();
  }
}

function updateState(
  updater:
    | Partial<BackgroundJobsState>
    | ((prev: BackgroundJobsState) => BackgroundJobsState)
) {
  state =
    typeof updater === 'function'
      ? updater(state)
      : { ...state, ...updater };
  emitChange();
}

export function subscribeBackgroundJobs(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getBackgroundJobsSnapshot(): BackgroundJobsState {
  return state;
}

export function useBackgroundJobs(): BackgroundJobsState {
  return useSyncExternalStore(
    subscribeBackgroundJobs,
    getBackgroundJobsSnapshot,
    getBackgroundJobsSnapshot
  );
}

export function setBackgroundJobsOnDataMutated(cb: (() => void) | null) {
  onDataMutatedCallback = cb;
}

function notifyDataMutated() {
  onDataMutatedCallback?.();
}

function yieldToMainThread(): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, 0));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

async function waitWhileOffline(
  myGen: number,
  onStatus?: (paused: boolean) => void
): Promise<boolean> {
  if (typeof navigator === 'undefined' || navigator.onLine) {
    return myGen === runGeneration;
  }
  onStatus?.(true);
  await new Promise<void>((resolve) => {
    const finish = () => {
      window.removeEventListener('online', onOnline);
      window.clearInterval(pollTimer);
      resolve();
    };
    const onOnline = () => finish();
    const pollTimer = window.setInterval(() => {
      if (myGen !== runGeneration || navigator.onLine) {
        finish();
      }
    }, 1000);
    window.addEventListener('online', onOnline);
  });
  onStatus?.(false);
  return myGen === runGeneration;
}

async function cleanupActivePdfResource() {
  const task = activePdfTask;
  const objUrl = activePdfObjectUrl;
  activePdfTask = null;
  activePdfObjectUrl = null;
  if (task) {
    await task.destroy().catch(() => {});
  }
  if (objUrl) {
    try {
      URL.revokeObjectURL(objUrl);
    } catch {
      // ignore revoke errors
    }
  }
}

function canvasToJpegDataUrl(
  canvas: HTMLCanvasElement,
  quality: number
): Promise<string> {
  return new Promise((resolve) => {
    if (typeof canvas.toBlob !== 'function') {
      resolve(canvas.toDataURL('image/jpeg', quality));
      return;
    }
    canvas.toBlob(
      (blob) => {
        if (!blob) {
          resolve(canvas.toDataURL('image/jpeg', quality));
          return;
        }
        const reader = new FileReader();
        reader.onloadend = () => {
          resolve(
            typeof reader.result === 'string'
              ? reader.result
              : canvas.toDataURL('image/jpeg', quality)
          );
        };
        reader.onerror = () => resolve(canvas.toDataURL('image/jpeg', quality));
        reader.readAsDataURL(blob);
      },
      'image/jpeg',
      quality
    );
  });
}

async function encodeCompactJpeg(canvas: HTMLCanvasElement): Promise<string> {
  let best = await canvasToJpegDataUrl(canvas, 0.78);
  if (best.length <= MAX_OCR_BASE64_CHARS) {
    return best;
  }

  best = await canvasToJpegDataUrl(canvas, 0.66);
  if (best.length <= MAX_OCR_BASE64_CHARS) {
    return best;
  }

  const maxDim = Math.max(canvas.width, canvas.height, 1);
  if (maxDim > 1400) {
    const scale = 1400 / maxDim;
    const scaled = document.createElement('canvas');
    scaled.width = Math.max(1, Math.round(canvas.width * scale));
    scaled.height = Math.max(1, Math.round(canvas.height * scale));
    const sctx = scaled.getContext('2d');
    if (sctx) {
      sctx.fillStyle = '#ffffff';
      sctx.fillRect(0, 0, scaled.width, scaled.height);
      sctx.drawImage(canvas, 0, 0, scaled.width, scaled.height);
      best = await canvasToJpegDataUrl(scaled, 0.72);
    }
    scaled.width = 0;
    scaled.height = 0;
  }

  return best;
}

async function renderPdfPageToJpeg(page: pdfjsLib.PDFPageProxy): Promise<string> {
  const baseViewport = page.getViewport({ scale: 1 });
  const maxBaseSide = Math.max(baseViewport.width, baseViewport.height, 1);
  const targetScale = Math.min(
    1.85,
    Math.max(1.35, MAX_OCR_IMAGE_DIMENSION / maxBaseSide)
  );
  const viewport = page.getViewport({ scale: targetScale });

  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(viewport.width));
  canvas.height = Math.max(1, Math.round(viewport.height));
  try {
    const ctx = canvas.getContext('2d');
    if (!ctx) return '';

    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    await page.render({ canvasContext: ctx, viewport, canvas }).promise;
    return await encodeCompactJpeg(canvas);
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

async function normalizeImageFileToJpeg(
  file: File
): Promise<{ dataUrl: string; mimeType: string }> {
  const objectUrl = URL.createObjectURL(file);
  const canvas = document.createElement('canvas');
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Could not decode image file.'));
      el.src = objectUrl;
    });
    const maxSide = Math.max(img.naturalWidth || 1, img.naturalHeight || 1);
    const scale =
      maxSide > MAX_OCR_IMAGE_DIMENSION ? MAX_OCR_IMAGE_DIMENSION / maxSide : 1;
    const width = Math.max(1, Math.round((img.naturalWidth || 800) * scale));
    const height = Math.max(1, Math.round((img.naturalHeight || 800) * scale));

    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Canvas 2D context unavailable.');
    }
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(img, 0, 0, width, height);
    return {
      dataUrl: await encodeCompactJpeg(canvas),
      mimeType: 'image/jpeg',
    };
  } finally {
    canvas.width = 0;
    canvas.height = 0;
    URL.revokeObjectURL(objectUrl);
  }
}

function cachePagePreview(pageNumber: number, dataUrl: string) {
  if (!dataUrl) return;
  updateState((prev) => {
    const next: Record<number, string> = {
      ...prev.pagePreviews,
      [pageNumber]: dataUrl,
    };
    const keys = Object.keys(next).map(Number);
    if (keys.length > MAX_CACHED_PREVIEWS) {
      keys.sort((a, b) => a - b);
      for (const k of keys.slice(0, keys.length - MAX_CACHED_PREVIEWS)) {
        if (k !== prev.selectedPagePreview && k !== pageNumber) {
          delete next[k];
        }
      }
    }
    return { ...prev, pagePreviews: next };
  });
}

function mergePageDrafts(
  prev: OcrDraftItem[],
  pageNumber: number,
  incoming: OcrDraftItem[]
): OcrDraftItem[] {
  // Server replaced uncommitted drafts for this pageNumber, so replace them cleanly on client too
  const kept = prev.filter(
    (d) => d.pageNumber !== pageNumber || Boolean(d.committedVoterId)
  );
  if (incoming.length === 0 && kept.length === prev.length) {
    return prev;
  }
  const byId = new Map<number, OcrDraftItem>();
  for (const d of kept) byId.set(d.id, d);
  for (const d of incoming) byId.set(d.id, d);
  return Array.from(byId.values()).sort(
    (a, b) => a.pageNumber - b.pageNumber || a.id - b.id
  );
}

function classifyPageError(err: unknown): {
  transient: boolean;
  rateLimited: boolean;
  message: string;
} {
  const message = err instanceof Error ? err.message : String(err || 'OCR extraction failed.');
  const lower = message.toLowerCase();
  const status =
    typeof err === 'object' && err !== null && 'status' in err
      ? Number((err as { status?: unknown }).status)
      : NaN;
  const errRetryable =
    typeof err === 'object' && err !== null && 'retryable' in err
      ? (err as { retryable?: boolean }).retryable
      : undefined;

  const isAuthOrConfigError =
    status === 401 ||
    status === 403 ||
    status === 404 ||
    lower.includes('gemini_api_key') ||
    lower.includes('settings > secrets') ||
    lower.includes('api key') ||
    lower.includes('unauthenticated') ||
    lower.includes('permission denied') ||
    lower.includes('invalid ocr job') ||
    lower.includes('ocr job not found');

  if (isAuthOrConfigError || errRetryable === false) {
    return {
      transient: false,
      rateLimited: false,
      message,
    };
  }

  const rateLimited =
    status === 429 ||
    lower.includes('429') ||
    lower.includes('rate limit') ||
    lower.includes('resource_exhausted');

  const transient =
    errRetryable === true ||
    rateLimited ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    lower.includes('503') ||
    lower.includes('502') ||
    lower.includes('504') ||
    lower.includes('high demand') ||
    lower.includes('temporarily busy') ||
    lower.includes('unavailable') ||
    lower.includes('overloaded') ||
    lower.includes('unexpected response') ||
    lower.includes('html response') ||
    lower.includes('failed to fetch') ||
    lower.includes('network') ||
    lower.includes('timeout') ||
    lower.includes('aborted') ||
    lower.includes('incomplete json') ||
    (typeof navigator !== 'undefined' && !navigator.onLine);

  return {
    transient,
    rateLimited,
    message,
  };
}

function formatFriendlyOcrError(err: unknown, lang: AppLanguage): string {
  const info = classifyPageError(err);
  if (info.transient) {
    return lang === 'bn'
      ? 'সার্ভারের সাময়িক চাপ বা ইন্টারনেট সংযোগ বিঘ্নের কারণে কিছু পৃষ্ঠা বাকি আছে। "পুনরায় চেষ্টা করুন" চাপলে বাকি পৃষ্ঠাগুলো থেকেই সম্পন্ন হবে।'
      : 'Temporary server load or connection interruption paused the remaining pages. Click Retry to resume seamlessly without losing progress.';
  }
  return info.message;
}

export function setOcrContext(
  updater: OcrContextForm | ((prev: OcrContextForm) => OcrContextForm)
) {
  updateState((prev) => ({
    ...prev,
    ocrContext:
      typeof updater === 'function' ? updater(prev.ocrContext) : updater,
  }));
}

export function setOcrFeedback(opts: { error?: string; notice?: string }) {
  updateState((prev) => ({
    ...prev,
    ...(opts.error !== undefined ? { ocrError: opts.error } : {}),
    ...(opts.notice !== undefined ? { ocrNotice: opts.notice } : {}),
  }));
}

export async function loadJobsAndDatasets(): Promise<void> {
  try {
    const [jobsRes, dsRes, uploadedFiles, cloudFiles] = await Promise.all([
      apiFetch<{ jobs: OcrJobItem[] }>('/api/ocr/jobs'),
      apiFetch<{ datasets: DatasetInfo[]; batches: ImportBatchInfo[] }>(
        '/api/datasets'
      ),
      listUploadedFilesMeta(),
      isCloudSyncAuthenticated()
        ? listCloudFiles().catch(() => state.cloudFiles)
        : Promise.resolve(state.cloudFiles),
    ]);
    updateState({
      jobs: jobsRes.jobs,
      datasets: dsRes.datasets,
      batches: dsRes.batches,
      uploadedFiles,
      cloudFiles,
    });
    if (!state.activeJob && !state.ocrProgress.running && jobsRes.jobs.length > 0) {
      await selectOcrJob(jobsRes.jobs[0].id);
    }
  } catch (err) {
    updateState({
      ocrError: err instanceof Error ? err.message : 'Failed to load data.',
    });
  }
}

export async function syncCloudFilesOnStartup(force = false): Promise<void> {
  if (!isCloudSyncAuthenticated()) return;
  if (activeCloudSyncPromise && !force) return activeCloudSyncPromise;

  const task = (async () => {
    updateState({ cloudSyncing: true, cloudSyncError: '' });
    try {
      const [cloudFiles, dsRes] = await Promise.all([
        listCloudFiles(),
        apiFetch<{ datasets: DatasetInfo[]; batches: ImportBatchInfo[] }>('/api/datasets'),
      ]);

      updateState({ cloudFiles });

      const existingDatasets = dsRes.datasets || [];
      let hydratedAny = false;

      for (const cf of cloudFiles) {
        if (cf.status !== 'completed') continue;
        if (!force && hydratedCloudIds.has(cf.fileId)) continue;

        const versionTag = `cloud:${cf.fileId.slice(0, 40)}`;
        const alreadyPresent = existingDatasets.some(
          (d) =>
            d.version === versionTag ||
            (cf.extractedCount > 0 &&
              d.name === cf.datasetName &&
              d.recordCount >= cf.extractedCount)
        );

        if (alreadyPresent) {
          hydratedCloudIds.add(cf.fileId);
          continue;
        }

        const rows = await fetchCloudFileVoterRows(cf);
        let targetDatasetId = 0;
        const CHUNK = 500;
        if (rows.length === 0) {
          await apiFetch<{ datasetId: number }>('/api/cloud/hydrate-file', {
            method: 'POST',
            body: JSON.stringify({
              cloudFileId: cf.fileId,
              fileName: cf.fileName,
              datasetName: cf.datasetName,
              kind: cf.kind,
              totalPages: cf.totalPages,
              district: cf.district,
              upazila: cf.upazila,
              unionMunicipality: cf.unionMunicipality,
              wardNo: cf.wardNo,
              area: cf.area,
              isFinalChunk: true,
              rows: [],
            }),
          });
        } else {
          for (let i = 0; i < rows.length; i += CHUNK) {
            const slice = rows.slice(i, i + CHUNK);
            const isFinalChunk = i + CHUNK >= rows.length;
            const res = await apiFetch<{ datasetId: number }>('/api/cloud/hydrate-file', {
              method: 'POST',
              body: JSON.stringify({
                cloudFileId: cf.fileId,
                fileName: cf.fileName,
                datasetName: cf.datasetName,
                kind: cf.kind,
                totalPages: cf.totalPages,
                district: cf.district,
                upazila: cf.upazila,
                unionMunicipality: cf.unionMunicipality,
                wardNo: cf.wardNo,
                area: cf.area,
                ...(targetDatasetId > 0 ? { datasetId: targetDatasetId } : {}),
                isFinalChunk,
                rows: slice,
              }),
            });
            if (!targetDatasetId && res.datasetId) {
              targetDatasetId = res.datasetId;
            }
          }
        }

        hydratedCloudIds.add(cf.fileId);
        hydratedAny = true;
      }

      if (hydratedAny) {
        await loadJobsAndDatasets();
        notifyDataMutated();
      }
    } catch (err) {
      updateState({
        cloudSyncError:
          err instanceof Error ? err.message : 'Cloud sync failed.',
      });
    } finally {
      updateState({ cloudSyncing: false });
      activeCloudSyncPromise = null;
    }
  })();

  activeCloudSyncPromise = task;
  return task;
}

export async function selectOcrJob(jobId: number): Promise<void> {
  updateState({ ocrError: '' });
  const isSameRunningJob =
    state.activeJob?.id === jobId &&
    (state.ocrProgress.running || pendingRetrySession?.jobId === jobId);

  if (!isSameRunningJob && !state.ocrProgress.running) {
    await cleanupActivePdfResource();
    pageTasksMap = {};
    pendingRetrySession = null;
    updateState({
      pagePreviews: {},
      totalTaskPages: 0,
      completedPageNumbers: [],
      pendingRetryCount: 0,
    });
  }

  try {
    const res = await apiFetch<{
      job: OcrJobItem;
      drafts?: OcrDraftItem[];
      completedPageNumbers?: number[];
    }>(`/api/ocr/jobs/${jobId}/drafts`);

    let loadedDrafts = Array.isArray(res?.drafts) ? res.drafts : [];
    if (loadedDrafts.length === 0 && res?.job) {
      const matchedCloud = state.cloudFiles.find(
        (cf) =>
          cf.kind === 'pdf' &&
          (cf.fileName === res.job.fileName ||
            state.datasets.some(
              (ds) =>
                ds.id === res.job.datasetId &&
                ds.version === `cloud:${cf.fileId.slice(0, 40)}`
            ))
      );
      if (matchedCloud) {
        const cloudRows = await fetchCloudFileVoterRows(matchedCloud).catch(() => []);
        loadedDrafts = cloudRows.map((r, idx) => ({
          id: idx + 1,
          jobId,
          pageNumber: r.pageNumber,
          serialNo: r.serialNo,
          voterNo: r.voterNo,
          voterNameBn: r.voterNameBn,
          voterNameEn: r.voterNameEn || null,
          fatherName: r.fatherName || null,
          motherName: r.motherName || null,
          parentsStatus: r.parentsStatus || 'both_alive',
          dateOfBirth: r.dateOfBirth || null,
          gender: r.gender || 'male',
          occupation: r.occupation || null,
          houseAddress: r.houseAddress || null,
          area: r.area || null,
          wardNo: r.wardNo || null,
          unionMunicipality: r.unionMunicipality || null,
          upazila: r.upazila || null,
          district: r.district || null,
          confidence: r.confidence,
          hasWarning: r.hasWarning,
          warningReason: r.warningReason || null,
          reviewStatus: r.reviewStatus || 'approved',
          committedVoterId: idx + 1,
        }));
      }
    }

    updateState((prev) => {
      // Preserve freshly rendered previews/task count if we are looking at the live running job
      const keepTasks =
        prev.activeJob?.id === jobId && prev.totalTaskPages > 0;
      const incomingCompleted = Array.isArray(res?.completedPageNumbers)
        ? res.completedPageNumbers
        : prev.completedPageNumbers;
      return {
        ...prev,
        activeJob: res?.job ?? prev.activeJob,
        drafts: loadedDrafts,
        completedPageNumbers: Array.from(
          new Set([...(keepTasks ? prev.completedPageNumbers : []), ...incomingCompleted])
        ).sort((a, b) => a - b),
      };
    });
  } catch (err) {
    updateState({
      ocrError:
        err instanceof Error ? err.message : 'Failed to load OCR drafts.',
    });
  }
}

export async function selectPreviewPage(pageNum: number): Promise<void> {
  updateState({ selectedPagePreview: pageNum });
  const task = pageTasksMap[pageNum];
  if (!state.pagePreviews[pageNum] && task) {
    try {
      const rendered = await task.getPayload();
      if (rendered.dataUrl) {
        cachePagePreview(pageNum, rendered.dataUrl);
      }
    } catch {
      // Ignore transient preview render failure
    }
  }
}

async function extractSinglePageWithPatientRetry(
  jobId: number,
  pg: OcrPageTask,
  context: OcrContextForm,
  myGen: number,
  onOfflineStatus: (paused: boolean) => void,
  onRateLimit: () => void
): Promise<{
  job: OcrJobItem;
  drafts: OcrDraftItem[];
  completedPageNumbers?: number[];
}> {
  const payload = await pg.getPayload();
  if (myGen !== runGeneration) {
    throw new Error('SESSION_RESET');
  }
  if (!payload.dataUrl) {
    throw new Error(`Could not render page ${pg.pageNumber}.`);
  }
  cachePagePreview(pg.pageNumber, payload.dataUrl);

  const maxAttempts = 5;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const alive = await waitWhileOffline(myGen, onOfflineStatus);
    if (!alive) throw new Error('SESSION_RESET');

    try {
      return await apiFetch<{
        job: OcrJobItem;
        drafts: OcrDraftItem[];
        completedPageNumbers?: number[];
      }>(`/api/ocr/jobs/${jobId}/extract-page`, {
        method: 'POST',
        body: JSON.stringify({
          pageNumber: pg.pageNumber,
          imageBase64: payload.dataUrl,
          mimeType: payload.mimeType,
          context,
        }),
      });
    } catch (err) {
      if (myGen !== runGeneration) throw new Error('SESSION_RESET');
      const info = classifyPageError(err);
      if (info.rateLimited) {
        onRateLimit();
      }
      if (!info.transient) {
        throw err;
      }
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        await waitWhileOffline(myGen, onOfflineStatus);
        continue;
      }
      if (attempt < maxAttempts - 1) {
        const delayMs =
          Math.min(15_000, 1500 * Math.pow(1.8, attempt)) +
          Math.floor(Math.random() * 500);
        await sleep(delayMs);
        continue;
      }
      throw err;
    }
  }

  throw new Error(`Page ${pg.pageNumber} OCR extraction failed.`);
}

async function runPageExtractionLoop(opts: {
  jobId: number;
  fileName: string;
  allPages: OcrPageTask[];
  context: OcrContextForm;
  lang: AppLanguage;
  myGen: number;
}) {
  const { jobId, fileName, allPages, context, lang, myGen } = opts;

  const completedSet = new Set<number>(
    state.activeJob?.id === jobId ? state.completedPageNumbers : []
  );

  let fatalError: unknown = null;
  let concurrencyLimit = 4;
  const stepDownConcurrency = () => {
    concurrencyLimit = concurrencyLimit > 2 ? 2 : 1;
  };

  const updateProgressUi = (
    activePageNum: number,
    passNum: number,
    pausedOffline = false
  ) => {
    if (myGen !== runGeneration) return;
    const total = allPages.length;
    const done = Math.min(total, completedSet.size);
    const statusText = pausedOffline
      ? lang === 'bn'
        ? 'ইন্টারনেট সংযোগ বিচ্ছিন্ন — সংযোগ ফিরলেই স্বয়ংক্রিয়ভাবে পুনরায় শুরু হবে...'
        : 'Connection offline — will resume automatically when back online...'
      : passNum > 1
        ? lang === 'bn'
          ? `বাকি পৃষ্ঠা পুনরায় চেষ্টা হচ্ছে (${toDisplayDigits(done, lang)}/${toDisplayDigits(total, lang)} সম্পন্ন, পৃষ্ঠা ${toDisplayDigits(activePageNum, lang)})...`
          : `Recovering remaining pages (${done}/${total} complete, page ${activePageNum})...`
        : lang === 'bn'
          ? `পৃষ্ঠা ${toDisplayDigits(activePageNum, lang)}/${toDisplayDigits(total, lang)} বাংলা ওসিআর প্রসেস হচ্ছে (${toDisplayDigits(done, lang)}/${toDisplayDigits(total, lang)} সম্পন্ন)...`
          : `Extracting Bengali OCR page ${activePageNum}/${total} (${done}/${total} done)...`;

    updateState((prev) => ({
      ...prev,
      ocrProgress: {
        running: true,
        pausedOffline,
        current: done,
        total,
        fileName,
        statusText,
        currentPass: passNum,
      },
    }));
  };

  for (let pass = 1; pass <= MAX_RECOVERY_PASSES; pass++) {
    if (myGen !== runGeneration) return;
    const remainingPages = allPages.filter(
      (pg) => !completedSet.has(pg.pageNumber)
    );
    if (remainingPages.length === 0) break;

    if (pass > 1) {
      // Cool down slightly between recovery passes so transient quota/busy windows clear
      const coolDownMs = Math.min(18_000, 3_000 * pass);
      updateProgressUi(remainingPages[0].pageNumber, pass, false);
      await sleep(coolDownMs);
      if (myGen !== runGeneration) return;
    }

    const failedTransientPages: OcrPageTask[] = [];
    let cursor = 0;

    // On very first page of pass 1 if nothing completed yet, probe sequentially so fatal config/key errors fail fast
    if (pass === 1 && completedSet.size === 0 && remainingPages.length > 0) {
      const firstPg = remainingPages[0];
      cursor = 1;
      updateProgressUi(firstPg.pageNumber, pass, false);
      try {
        const res = await extractSinglePageWithPatientRetry(
          jobId,
          firstPg,
          context,
          myGen,
          (paused) => updateProgressUi(firstPg.pageNumber, pass, paused),
          stepDownConcurrency
        );
        if (myGen !== runGeneration) return;
        completedSet.add(firstPg.pageNumber);
        if (Array.isArray(res.completedPageNumbers)) {
          res.completedPageNumbers.forEach((p) => completedSet.add(p));
        }
        const incoming = Array.isArray(res.drafts) ? res.drafts : [];
        updateState((prev) => ({
          ...prev,
          activeJob: res.job ?? prev.activeJob,
          drafts: mergePageDrafts(prev.drafts, firstPg.pageNumber, incoming),
          completedPageNumbers: Array.from(completedSet).sort((a, b) => a - b),
          ocrProgress: {
            ...prev.ocrProgress,
            current: Math.min(allPages.length, completedSet.size),
          },
        }));
        await yieldToMainThread();
      } catch (err) {
        if (myGen !== runGeneration) return;
        const info = classifyPageError(err);
        if (!info.transient) {
          fatalError = err;
        } else {
          failedTransientPages.push(firstPg);
        }
      }
    }

    if (fatalError === null && cursor < remainingPages.length) {
      const workerCount = Math.min(
        concurrencyLimit,
        remainingPages.length - cursor
      );

      const worker = async (workerIdx: number) => {
        while (
          fatalError === null &&
          myGen === runGeneration &&
          workerIdx < concurrencyLimit
        ) {
          const idx = cursor++;
          if (idx >= remainingPages.length) break;
          const pg = remainingPages[idx];
          updateProgressUi(pg.pageNumber, pass, false);
          try {
            const res = await extractSinglePageWithPatientRetry(
              jobId,
              pg,
              context,
              myGen,
              (paused) => updateProgressUi(pg.pageNumber, pass, paused),
              stepDownConcurrency
            );
            if (myGen !== runGeneration) return;
            completedSet.add(pg.pageNumber);
            if (Array.isArray(res.completedPageNumbers)) {
              res.completedPageNumbers.forEach((p) => completedSet.add(p));
            }
            const incoming = Array.isArray(res.drafts) ? res.drafts : [];
            updateState((prev) => ({
              ...prev,
              activeJob: res.job ?? prev.activeJob,
              drafts: mergePageDrafts(prev.drafts, pg.pageNumber, incoming),
              completedPageNumbers: Array.from(completedSet).sort((a, b) => a - b),
              ocrProgress: {
                ...prev.ocrProgress,
                current: Math.min(allPages.length, completedSet.size),
              },
            }));
          } catch (err) {
            if (myGen !== runGeneration) return;
            const info = classifyPageError(err);
            if (!info.transient) {
              if (fatalError === null) fatalError = err;
              break;
            }
            failedTransientPages.push(pg);
          }
          await yieldToMainThread();
        }
      };

      await Promise.all(
        Array.from({ length: workerCount }, (_, workerIdx) => worker(workerIdx))
      );
    }

    if (fatalError !== null) {
      break;
    }

    if (failedTransientPages.length === 0) {
      break;
    }
  }

  if (myGen !== runGeneration) return;

  const uncompleted = allPages.filter((pg) => !completedSet.has(pg.pageNumber));

  if (fatalError !== null || uncompleted.length > 0) {
    pendingRetrySession = {
      jobId,
      fileName,
      pages: allPages,
      context,
      lang,
    };
    const errObj =
      fatalError ??
      new Error('Some pages encountered temporary connection errors.');
    updateState((prev) => ({
      ...prev,
      pendingRetryCount: uncompleted.length,
      ocrError: formatFriendlyOcrError(errObj, lang),
      ocrProgress: {
        running: false,
        pausedOffline: false,
        current: Math.min(allPages.length, completedSet.size),
        total: allPages.length,
        fileName,
        statusText: '',
        currentPass: 1,
      },
    }));
    await loadJobsAndDatasets();
    return;
  }

  // All pages finished! Finalize, auto-verify, and auto-commit to database.
  pendingRetrySession = null;
  try {
    const fin = await apiFetch<{
      job: OcrJobItem;
      completedPageNumbers?: number[];
    }>(`/api/ocr/jobs/${jobId}/finalize`, { method: 'POST' });
    if (myGen !== runGeneration) return;
    updateState((prev) => ({
      ...prev,
      activeJob: fin.job ?? prev.activeJob,
      completedPageNumbers: Array.isArray(fin.completedPageNumbers)
        ? fin.completedPageNumbers
        : prev.completedPageNumbers,
    }));
  } catch {
    // Finalize is idempotent best-effort; extract-page already updates status
  }

  let autoCommitted = 0;
  let autoDuplicates = 0;
  let autoSavedOk = false;

  updateState((prev) => ({
    ...prev,
    ocrProgress: {
      ...prev.ocrProgress,
      statusText:
        lang === 'bn'
          ? 'সব রেকর্ড স্বয়ংক্রিয়ভাবে যাচাই ও ডেটাবেসে সংরক্ষণ করা হচ্ছে...'
          : 'Auto-verifying and saving all records to database...',
    },
  }));

  try {
    await apiFetch(`/api/ocr/jobs/${jobId}/verify-all`, { method: 'POST' });
    const commitRes = await apiFetch<{ committed: number; duplicates: number }>(
      `/api/ocr/jobs/${jobId}/commit`,
      { method: 'POST' }
    );
    if (myGen !== runGeneration) return;
    autoCommitted = Number(commitRes.committed || 0);
    autoDuplicates = Number(commitRes.duplicates || 0);
    autoSavedOk = true;
  } catch {
    // Keep drafts ready for manual commit if auto-commit hit a temporary glitch
  }

  let cloudSyncedOk = false;
  if (isCloudSyncAuthenticated()) {
    updateState((prev) => ({
      ...prev,
      ocrProgress: {
        ...prev.ocrProgress,
        statusText:
          lang === 'bn'
            ? 'ক্লাউডে ফাইল ও সব ভোটার তথ্য সংরক্ষণ হচ্ছে (অন্য মোবাইলে সিঙ্কের জন্য)...'
            : 'Saving file & records to Cloud for automatic mobile sync...',
      },
    }));

    try {
      const draftsRes = await apiFetch<{
        drafts?: OcrDraftItem[];
      }>(`/api/ocr/jobs/${jobId}/drafts`);
      const finalDrafts = Array.isArray(draftsRes?.drafts)
        ? draftsRes.drafts
        : state.drafts;

      let uploadMeta = cloudJobUploads.get(jobId);
      if (!uploadMeta) {
        const fallbackId = generateCloudFileId('pdf');
        const dsName = context.datasetName || fileName.replace(/\.[^.]+$/, '');
        await createCloudFileEntry({
          fileId: fallbackId,
          fileName,
          datasetName: dsName,
          kind: 'pdf',
          mimeType: 'application/pdf',
          sizeBytes: 0,
          totalPages: allPages.length,
          district: context.district,
          upazila: context.upazila,
          unionMunicipality: context.unionMunicipality,
          wardNo: context.wardNo,
          area: context.area,
        });
        uploadMeta = {
          fileId: fallbackId,
          datasetName: dsName,
          totalPages: allPages.length,
          chunkPromise: Promise.resolve({
            totalChunks: 0,
            chunkedFileStored: false,
          }),
        };
      }

      const chunkResult = await uploadMeta.chunkPromise.catch(() => ({
        totalChunks: 0,
        chunkedFileStored: false,
      }));
      await uploadRecordsAndCompleteCloudFile({
        fileId: uploadMeta.fileId,
        datasetName: uploadMeta.datasetName,
        totalPages: uploadMeta.totalPages,
        totalChunks: chunkResult.totalChunks,
        chunkedFileStored: chunkResult.chunkedFileStored,
        rows: draftsToCloudVoterRows(finalDrafts),
      });
      hydratedCloudIds.add(uploadMeta.fileId);
      cloudJobUploads.delete(jobId);
      cloudSyncedOk = true;
    } catch (err) {
      updateState({
        cloudSyncError:
          err instanceof Error ? err.message : 'Cloud sync failed.',
      });
    }
  }

  if (myGen !== runGeneration) return;

  updateState({
    pendingRetryCount: 0,
    ocrError: '',
    ocrNotice: autoSavedOk
      ? lang === 'bn'
        ? `পিডিএফ (${fileName}) থেকে সম্পূর্ণ ${toDisplayDigits(allPages.length, lang)}টি পৃষ্ঠা এক্সট্রাক্ট, স্বয়ংক্রিয়ভাবে যাচাই ও ডেটাবেসে সংরক্ষণ হয়েছে (${toDisplayDigits(autoCommitted, lang)}টি নতুন রেকর্ড সংরক্ষিত${cloudSyncedOk ? ' ও ক্লাউডে সিঙ্ক সম্পন্ন' : ''}, ${toDisplayDigits(autoDuplicates, lang)}টি ডুপ্লিকেট বাদ)।`
        : `Completed ${allPages.length} pages of ${fileName}: auto-verified and saved ${autoCommitted} new records${cloudSyncedOk ? ' & synced to cloud' : ''} (${autoDuplicates} duplicates skipped).`
      : lang === 'bn'
        ? `পিডিএফ (${fileName}) থেকে সম্পূর্ণ ${toDisplayDigits(allPages.length, lang)}টি পৃষ্ঠার বাংলা তথ্য এক্সট্রাকশন সম্পন্ন হয়েছে। নিচে যাচাই ও সংরক্ষণ করুন।`
        : `Completed full extraction for all ${allPages.length} pages of ${fileName}. Review and commit to database.`,
    ocrProgress: {
      running: false,
      pausedOffline: false,
      current: allPages.length,
      total: allPages.length,
      fileName,
      statusText: '',
      currentPass: 1,
    },
  });

  await selectOcrJob(jobId);
  await loadJobsAndDatasets();
  notifyDataMutated();
}

export async function startPdfOrImageUpload(
  files: FileList | File[],
  lang: AppLanguage
): Promise<void> {
  if (state.ocrProgress.running) return;
  const fileList = Array.from(files);
  if (fileList.length === 0) return;

  const firstFile = fileList[0];
  const isPdf =
    firstFile.type === 'application/pdf' ||
    firstFile.name.toLowerCase().endsWith('.pdf');
  const contextSnapshot: OcrContextForm = { ...state.ocrContext };
  const myGen = ++runGeneration;
  pendingRetrySession = null;

  updateState({
    ocrError: '',
    ocrNotice: '',
    pendingRetryCount: 0,
    completedPageNumbers: [],
    ocrProgress: {
      running: true,
      pausedOffline: false,
      current: 0,
      total: 1,
      fileName: firstFile.name,
      statusText:
        lang === 'bn'
          ? 'পিডিএফ / ছবি লোড করা হচ্ছে...'
          : 'Reading PDF document...',
      currentPass: 1,
    },
  });

  try {
    await cleanupActivePdfResource();
    if (myGen !== runGeneration) return;

    const pageTasks: OcrPageTask[] = [];
    let firstPreviewUrl = '';

    if (isPdf) {
      // Stream via Blob Object URL rather than copying the full file buffer into RAM
      const objUrl = URL.createObjectURL(firstFile);
      activePdfObjectUrl = objUrl;
      const loadingTask = pdfjsLib.getDocument({
        url: objUrl,
        disableAutoFetch: true,
        disableStream: false,
      });
      activePdfTask = loadingTask;
      const pdf = await loadingTask.promise;
      if (myGen !== runGeneration) return;

      for (let p = 1; p <= pdf.numPages; p++) {
        pageTasks.push({
          pageNumber: p,
          getPayload: async () => {
            const page = await pdf.getPage(p);
            try {
              const dataUrl = await renderPdfPageToJpeg(page);
              return { dataUrl, mimeType: 'image/jpeg' };
            } finally {
              try {
                page.cleanup();
              } catch {
                // ignore cleanup errors
              }
            }
          },
        });
      }

      if (pageTasks.length > 0) {
        const firstRendered = await pageTasks[0].getPayload();
        firstPreviewUrl = firstRendered.dataUrl;
        const originalGetPayload = pageTasks[0].getPayload;
        let cachedFirst: { dataUrl: string; mimeType: string } | null = firstRendered;
        pageTasks[0].getPayload = async () => {
          if (cachedFirst) {
            const out = cachedFirst;
            cachedFirst = null;
            return out;
          }
          return originalGetPayload();
        };
      }
    } else {
      updateState((prev) => ({
        ...prev,
        ocrProgress: {
          ...prev.ocrProgress,
          total: fileList.length,
          statusText:
            lang === 'bn'
              ? 'ছবি প্রস্তুত করা হচ্ছে...'
              : 'Preparing uploaded images...',
        },
      }));
      fileList.forEach((file, idx) => {
        pageTasks.push({
          pageNumber: idx + 1,
          getPayload: () => normalizeImageFileToJpeg(file),
        });
      });
      if (pageTasks.length > 0) {
        const firstRendered = await pageTasks[0].getPayload();
        firstPreviewUrl = firstRendered.dataUrl;
        const originalGetPayload = pageTasks[0].getPayload;
        let cachedFirst: { dataUrl: string; mimeType: string } | null = firstRendered;
        pageTasks[0].getPayload = async () => {
          if (cachedFirst) {
            const out = cachedFirst;
            cachedFirst = null;
            return out;
          }
          return originalGetPayload();
        };
      }
    }

    if (myGen !== runGeneration) return;
    if (pageTasks.length === 0) {
      throw new Error(
        lang === 'bn'
          ? 'কোনো পৃষ্ঠা বা ছবি পড়া যায়নি।'
          : 'No readable PDF pages or images were found.'
      );
    }

    const taskMap: Record<number, OcrPageTask> = {};
    for (const task of pageTasks) {
      taskMap[task.pageNumber] = task;
    }
    pageTasksMap = taskMap;

    updateState({
      totalTaskPages: pageTasks.length,
      pagePreviews: firstPreviewUrl ? { 1: firstPreviewUrl } : {},
      selectedPagePreview: 1,
    });

    const created = await apiFetch<{ job: OcrJobItem }>('/api/ocr/jobs', {
      method: 'POST',
      body: JSON.stringify({
        fileName: firstFile.name,
        totalPages: pageTasks.length,
        datasetName:
          contextSnapshot.datasetName ||
          firstFile.name.replace(/\.[^.]+$/, ''),
        sourceAuthority: contextSnapshot.sourceAuthority,
        district: contextSnapshot.district,
        upazila: contextSnapshot.upazila,
        unionMunicipality: contextSnapshot.unionMunicipality,
        wardNo: contextSnapshot.wardNo,
        area: contextSnapshot.area,
      }),
    });
    if (myGen !== runGeneration) return;

    updateState((prev) => ({
      ...prev,
      activeJob: created.job,
      drafts: [],
      jobs: [created.job, ...prev.jobs.filter((j) => j.id !== created.job.id)],
    }));

    const cloudFileId = isCloudSyncAuthenticated()
      ? generateCloudFileId('pdf')
      : null;
    const datasetLabel =
      contextSnapshot.datasetName || firstFile.name.replace(/\.[^.]+$/, '');

    // Preserve the original uploaded PDF/image file locally so the user can always access/download it
    void saveUploadedFileBlob({
      id: cloudFileId || `pdf_${created.job.id}`,
      kind: 'pdf',
      fileName: firstFile.name,
      mimeType: firstFile.type || (isPdf ? 'application/pdf' : 'image/jpeg'),
      sizeBytes: firstFile.size,
      jobId: created.job.id,
      datasetId: created.job.datasetId ?? undefined,
      uploadedAt: new Date().toISOString(),
      blob: firstFile,
    }).then(async () => {
      const uploadedFiles = await listUploadedFilesMeta();
      updateState({ uploadedFiles });
    });

    if (cloudFileId) {
      const chunkPromise = createCloudFileEntry({
        fileId: cloudFileId,
        fileName: firstFile.name,
        datasetName: datasetLabel,
        kind: 'pdf',
        mimeType: firstFile.type || (isPdf ? 'application/pdf' : 'image/jpeg'),
        sizeBytes: firstFile.size,
        totalPages: pageTasks.length,
        district: contextSnapshot.district,
        upazila: contextSnapshot.upazila,
        unionMunicipality: contextSnapshot.unionMunicipality,
        wardNo: contextSnapshot.wardNo,
        area: contextSnapshot.area,
      })
        .then((createdInCloud) =>
          createdInCloud
            ? uploadBlobChunksToCloud(cloudFileId, firstFile)
            : { totalChunks: 0, chunkedFileStored: false }
        )
        .catch(() => ({ totalChunks: 0, chunkedFileStored: false }));

      cloudJobUploads.set(created.job.id, {
        fileId: cloudFileId,
        datasetName: datasetLabel,
        totalPages: pageTasks.length,
        chunkPromise,
      });
    }

    await runPageExtractionLoop({
      jobId: created.job.id,
      fileName: firstFile.name,
      allPages: pageTasks,
      context: contextSnapshot,
      lang,
      myGen,
    });
  } catch (err) {
    if (myGen !== runGeneration) return;
    updateState((prev) => ({
      ...prev,
      ocrError: formatFriendlyOcrError(err, lang),
      ocrProgress: {
        running: false,
        pausedOffline: false,
        current: prev.ocrProgress.current,
        total: prev.ocrProgress.total,
        fileName: firstFile.name,
        statusText: '',
        currentPass: 1,
      },
    }));
    await loadJobsAndDatasets();
  }
}

export async function retryPendingOcrPages(lang: AppLanguage): Promise<void> {
  if (!pendingRetrySession || state.ocrProgress.running) return;
  const session = pendingRetrySession;
  const myGen = ++runGeneration;
  updateState({
    ocrError: '',
    ocrNotice: '',
    pendingRetryCount: 0,
    ocrProgress: {
      running: true,
      pausedOffline: false,
      current: state.completedPageNumbers.length,
      total: session.pages.length,
      fileName: session.fileName,
      statusText:
        lang === 'bn'
          ? 'বাকি পৃষ্ঠাগুলো পুনরায় শুরু হচ্ছে...'
          : 'Resuming remaining pages...',
      currentPass: 1,
    },
  });

  try {
    await runPageExtractionLoop({
      jobId: session.jobId,
      fileName: session.fileName,
      allPages: session.pages,
      context: { ...state.ocrContext },
      lang,
      myGen,
    });
  } catch (err) {
    if (myGen !== runGeneration) return;
    updateState((prev) => ({
      ...prev,
      ocrError: formatFriendlyOcrError(err, lang),
      ocrProgress: {
        ...prev.ocrProgress,
        running: false,
        pausedOffline: false,
        statusText: '',
      },
    }));
  }
}

export async function updateOcrDraft(
  draft: OcrDraftItem,
  patch: Partial<OcrDraftItem>
): Promise<void> {
  updateState({ ocrError: '' });
  try {
    const res = await apiFetch<{ draft: OcrDraftItem }>(
      `/api/ocr/drafts/${draft.id}`,
      {
        method: 'PATCH',
        body: JSON.stringify(patch),
      }
    );
    updateState((prev) => ({
      ...prev,
      drafts: prev.drafts.map((d) => (d.id === draft.id ? res.draft : d)),
    }));
  } catch (err) {
    updateState({
      ocrError:
        err instanceof Error ? err.message : 'Failed to update draft.',
    });
  }
}

export async function verifyAllOcrDrafts(lang: AppLanguage): Promise<void> {
  const job = state.activeJob;
  if (!job) return;
  updateState({ ocrError: '' });
  try {
    await apiFetch(`/api/ocr/jobs/${job.id}/verify-all`, {
      method: 'POST',
    });
    updateState((prev) => ({
      ...prev,
      drafts: prev.drafts.map((d) =>
        (d.reviewStatus === 'pending' || d.reviewStatus === 'corrected') &&
        !d.committedVoterId
          ? {
              ...d,
              hasWarning: false,
              warningReason: null,
              reviewStatus: 'approved',
            }
          : d
      ),
      ocrNotice:
        lang === 'bn'
          ? 'সব খসড়া রেকর্ড যাচাইকৃত হিসেবে চিহ্নিত হয়েছে।'
          : 'All draft records marked as verified.',
    }));
  } catch (err) {
    updateState({
      ocrError: err instanceof Error ? err.message : 'Bulk verify failed.',
    });
  }
}

export async function commitActiveOcrJob(lang: AppLanguage): Promise<void> {
  const job = state.activeJob;
  if (!job) return;
  updateState({ ocrError: '' });
  try {
    const res = await apiFetch<{ committed: number; duplicates: number }>(
      `/api/ocr/jobs/${job.id}/commit`,
      { method: 'POST' }
    );
    updateState({
      ocrNotice:
        lang === 'bn'
          ? `${toDisplayDigits(res.committed, lang)} টি যাচাইকৃত রেকর্ড ডেটাবেসে সংরক্ষিত হয়েছে (${toDisplayDigits(res.duplicates, lang)} টি ডুপ্লিকেট বাদ দেওয়া হয়েছে)।`
          : `Committed ${res.committed} verified records to database (${res.duplicates} duplicates skipped).`,
    });
    await selectOcrJob(job.id);
    await loadJobsAndDatasets();
    notifyDataMutated();
  } catch (err) {
    updateState({
      ocrError: err instanceof Error ? err.message : 'Commit failed.',
    });
  }
}

export async function selectSpreadsheetForImport(
  file: File,
  lang: AppLanguage = 'bn',
  autoSave = true
): Promise<void> {
  updateState({ importError: '', importResult: null });
  try {
    const parsed = await parseSpreadsheetFile(file);
    if (parsed.length === 0) {
      throw new Error(
        lang === 'bn'
          ? 'ফাইলটিতে কোনো বৈধ ভোটার সারি পাওয়া যায়নি।'
          : 'No valid voter rows were found in the uploaded file.'
      );
    }
    const ext = file.name.split('.').pop()?.toLowerCase() || 'csv';
    const localFileId = isCloudSyncAuthenticated()
      ? generateCloudFileId('sheet')
      : `import_${Date.now()}`;
    pendingImportFile = { localFileId, file };

    await saveUploadedFileBlob({
      id: localFileId,
      kind: 'spreadsheet',
      fileName: file.name,
      mimeType: file.type || 'application/octet-stream',
      sizeBytes: file.size,
      uploadedAt: new Date().toISOString(),
      blob: file,
    });
    const uploadedFiles = await listUploadedFilesMeta();

    updateState({
      previewRows: parsed,
      importFileName: file.name,
      importFormat: ext === 'xlsx' || ext === 'xls' ? 'excel' : ext,
      importDatasetName: file.name.replace(/\.[^.]+$/, ''),
      uploadedFiles,
    });

    if (autoSave) {
      await startSpreadsheetImportJob(lang, localFileId);
    }
  } catch (err) {
    updateState({
      importError: err instanceof Error ? err.message : 'Could not parse file.',
    });
  }
}

export function setImportDatasetName(name: string) {
  updateState({ importDatasetName: name });
}

export async function startSpreadsheetImportJob(
  lang: AppLanguage,
  localFileId?: string
): Promise<void> {
  if (state.importProgress.running || state.previewRows.length === 0) return;

  const rowsSnapshot = state.previewRows;
  const fileName = state.importFileName;
  const format = state.importFormat;
  const datasetName = state.importDatasetName || fileName;
  const totalChunks = Math.ceil(rowsSnapshot.length / IMPORT_CHUNK_SIZE);
  const myGen = runGeneration;

  updateState({
    importError: '',
    importResult: null,
    importProgress: {
      running: true,
      pausedOffline: false,
      currentChunk: 0,
      totalChunks,
      fileName,
      statusText:
        lang === 'bn'
          ? `স্বয়ংক্রিয় যাচাই ও ডেটাবেস সংরক্ষণ শুরু হচ্ছে (${toDisplayDigits(rowsSnapshot.length, lang)} সারি)...`
          : `Auto-verifying and saving (${rowsSnapshot.length} rows)...`,
    },
  });

  try {
    let datasetId = 0;
    let totalInserted = 0;
    let totalDuplicates = 0;
    let totalErrors = 0;
    const combinedErrors: Array<{ row: number; reason: string }> = [];
    let lastBatch: ImportBatchInfo | null = null;

    for (let i = 0; i < rowsSnapshot.length; i += IMPORT_CHUNK_SIZE) {
      if (myGen !== runGeneration) return;
      const chunkIdx = Math.floor(i / IMPORT_CHUNK_SIZE) + 1;
      const chunkRows = rowsSnapshot.slice(i, i + IMPORT_CHUNK_SIZE);

      let res: { batch: ImportBatchInfo & { datasetId?: number | null } } | null = null;
      for (let attempt = 0; attempt < 5; attempt++) {
        const alive = await waitWhileOffline(myGen, (paused) => {
          updateState((prev) => ({
            ...prev,
            importProgress: {
              ...prev.importProgress,
              pausedOffline: paused,
              statusText: paused
                ? lang === 'bn'
                  ? 'ইন্টারনেট বিচ্ছিন্ন — সংযোগ ফিরে এলেই ইমপোর্ট পুনরায় চালু হবে...'
                  : 'Offline — import will resume automatically...'
                : prev.importProgress.statusText,
            },
          }));
        });
        if (!alive) return;

        updateState((prev) => ({
          ...prev,
          importProgress: {
            ...prev.importProgress,
            pausedOffline: false,
            currentChunk: chunkIdx,
            statusText:
              lang === 'bn'
                ? `ব্যাচ ${toDisplayDigits(chunkIdx, lang)}/${toDisplayDigits(totalChunks, lang)} যাচাই ও সংরক্ষণ হচ্ছে...`
                : `Verifying & saving batch ${chunkIdx}/${totalChunks}...`,
          },
        }));

        try {
          res = await apiFetch<{
            batch: ImportBatchInfo & { datasetId?: number | null };
          }>('/api/import/batch', {
            method: 'POST',
            body: JSON.stringify({
              fileName,
              format,
              datasetName,
              ...(datasetId > 0 ? { datasetId } : {}),
              rows: chunkRows,
            }),
          });
          break;
        } catch (err) {
          const info = classifyPageError(err);
          if (!info.transient || attempt === 4) {
            throw err;
          }
          await sleep(1500 * (attempt + 1));
        }
      }

      if (myGen !== runGeneration || !res) return;

      if (!datasetId && res.batch?.datasetId) {
        datasetId = Number(res.batch.datasetId);
      }
      lastBatch = res.batch;
      totalInserted += Number(res.batch?.insertedRows || 0);
      totalDuplicates += Number(res.batch?.duplicateRows || 0);
      totalErrors += Number(res.batch?.errorRows || 0);
      if (Array.isArray(res.batch?.errorReportJson)) {
        for (const errItem of res.batch.errorReportJson) {
          if (combinedErrors.length < 50) {
            combinedErrors.push({
              row: errItem.row + i,
              reason: errItem.reason,
            });
          }
        }
      }
      await yieldToMainThread();
    }

    if (myGen !== runGeneration) return;

    if (localFileId) {
      await updateUploadedFileMetadata(localFileId, {
        batchId: lastBatch?.id,
        datasetId: datasetId || undefined,
      });
    }

    const importFileObj =
      pendingImportFile &&
      (!localFileId || pendingImportFile.localFileId === localFileId)
        ? pendingImportFile
        : null;
    if (importFileObj && isCloudSyncAuthenticated()) {
      updateState((prev) => ({
        ...prev,
        importProgress: {
          ...prev.importProgress,
          statusText:
            lang === 'bn'
              ? 'ক্লাউডে ফাইল ও রেকর্ড সংরক্ষণ হচ্ছে...'
              : 'Syncing spreadsheet & records to Cloud...',
        },
      }));
      try {
        await syncCompleteSpreadsheetToCloud({
          fileId: importFileObj.localFileId,
          file: importFileObj.file,
          datasetName,
          rows: rowsSnapshot,
        });
        hydratedCloudIds.add(importFileObj.localFileId);
      } catch (err) {
        updateState({
          cloudSyncError:
            err instanceof Error ? err.message : 'Cloud spreadsheet sync failed.',
        });
      }
    }
    pendingImportFile = null;

    updateState({
      previewRows: [],
      importResult: lastBatch
        ? {
            ...lastBatch,
            datasetId: datasetId || lastBatch.datasetId,
            totalRows: rowsSnapshot.length,
            insertedRows: totalInserted,
            duplicateRows: totalDuplicates,
            errorRows: totalErrors,
            errorReportJson: combinedErrors,
          }
        : null,
      importProgress: {
        running: false,
        pausedOffline: false,
        currentChunk: totalChunks,
        totalChunks,
        fileName,
        statusText: '',
      },
    });
    await loadJobsAndDatasets();
    notifyDataMutated();
  } catch (err) {
    if (myGen !== runGeneration) return;
    updateState((prev) => ({
      ...prev,
      importError:
        err instanceof Error ? err.message : 'Batch import failed.',
      importProgress: {
        ...prev.importProgress,
        running: false,
        pausedOffline: false,
        statusText: '',
      },
    }));
  }
}

export async function clearBackgroundJobsOnLogout(): Promise<void> {
  runGeneration += 1;
  pendingRetrySession = null;
  pageTasksMap = {};
  pendingImportFile = null;
  cloudJobUploads.clear();
  hydratedCloudIds.clear();
  activeCloudSyncPromise = null;
  await cleanupActivePdfResource();
  state = createInitialState();
  emitChange();
}
