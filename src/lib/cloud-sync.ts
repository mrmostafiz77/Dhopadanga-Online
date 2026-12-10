import {
  collection,
  doc,
  getDocs,
  limit,
  query,
  serverTimestamp,
  setDoc,
  startAfter,
  Timestamp,
  updateDoc,
  where,
  type DocumentData,
  type QueryConstraint,
  type QueryDocumentSnapshot,
  type QuerySnapshot,
} from 'firebase/firestore';
import type { OcrDraftItem } from '../types.ts';
import { exportVotersToExcel } from './export-utils.ts';
import { auth, db } from './firebase.ts';
import { getUploadedFileBlob, saveUploadedFileBlob } from './offline-db.ts';

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

const ADMIN_EMAILS = new Set([
  'developer.mostafiz2.0@gmail.com',
  'developer.mostafiz77@gmail.com',
]);

const CHUNK_BYTE_SIZE = 510 * 1024;
const MAX_CHUNKED_FILE_BYTES = 19 * 1024 * 1024;
const VOTERS_PER_CLOUD_PAGE = 60;

export interface CloudVoterRow {
  pageNumber: number;
  serialNo: string;
  voterNo: string;
  voterNameBn: string;
  voterNameEn: string;
  fatherName: string;
  motherName: string;
  parentsStatus: string;
  dateOfBirth: string;
  gender: string;
  occupation: string;
  houseAddress: string;
  area: string;
  wardNo: string;
  unionMunicipality: string;
  upazila: string;
  district: string;
  confidence: number;
  hasWarning: boolean;
  warningReason: string;
  reviewStatus: string;
}

export interface CloudFileMeta {
  fileId: string;
  ownerUid: string;
  fileName: string;
  datasetName: string;
  kind: 'pdf' | 'spreadsheet';
  mimeType: string;
  sizeBytes: number;
  totalChunks: number;
  chunkedFileStored: boolean;
  totalPages: number;
  totalRecordPages: number;
  extractedCount: number;
  district: string;
  upazila: string;
  unionMunicipality: string;
  wardNo: string;
  area: string;
  status: 'processing' | 'completed';
  createdAtMs: number;
  updatedAtMs: number;
}

function trunc(val: unknown, max: number, fallback = ''): string {
  const s = String(val ?? fallback).trim();
  return s.length > max ? s.slice(0, max) : s;
}

function clampInt(val: unknown, min: number, max: number, fallback = min): number {
  const n = Math.trunc(Number(val));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function toMillis(ts: unknown): number {
  if (ts instanceof Timestamp) return ts.toMillis();
  if (typeof ts === 'object' && ts !== null && 'toMillis' in ts) {
    try {
      return Number((ts as { toMillis: () => number }).toMillis());
    } catch {
      return Date.now();
    }
  }
  return Date.now();
}

export function isCloudSyncAuthenticated(): boolean {
  return Boolean(auth.currentUser && auth.currentUser.emailVerified);
}

export function isCurrentFirebaseAdmin(): boolean {
  const user = auth.currentUser;
  if (!user || !user.emailVerified || !user.email) return false;
  return ADMIN_EMAILS.has(user.email.trim().toLowerCase());
}

export function generateCloudFileId(prefix: 'pdf' | 'sheet'): string {
  const rand = Math.random().toString(36).replace(/[^a-zA-Z0-9]/g, '').slice(0, 8);
  return `${prefix}_${Date.now()}_${rand || 'file'}`.replace(/[^a-zA-Z0-9_-]/g, '_');
}

function sanitizeCloudVoterRow(raw: Record<string, unknown>, defaultPage = 1): CloudVoterRow {
  return {
    pageNumber: clampInt(raw.pageNumber, 1, 5000, defaultPage),
    serialNo: trunc(raw.serialNo, 40),
    voterNo: trunc(raw.voterNo, 40),
    voterNameBn: trunc(raw.voterNameBn, 200),
    voterNameEn: trunc(raw.voterNameEn, 200),
    fatherName: trunc(raw.fatherName, 200),
    motherName: trunc(raw.motherName, 200),
    parentsStatus: trunc(raw.parentsStatus, 40, 'both_alive'),
    dateOfBirth: trunc(raw.dateOfBirth, 40),
    gender: trunc(raw.gender, 20, 'male'),
    occupation: trunc(raw.occupation, 120),
    houseAddress: trunc(raw.houseAddress, 320),
    area: trunc(raw.area, 120),
    wardNo: trunc(raw.wardNo, 40),
    unionMunicipality: trunc(raw.unionMunicipality, 120),
    upazila: trunc(raw.upazila, 120),
    district: trunc(raw.district, 120),
    confidence: clampInt(raw.confidence, 0, 100, 95),
    hasWarning: Boolean(raw.hasWarning),
    warningReason: trunc(raw.warningReason, 240),
    reviewStatus: trunc(raw.reviewStatus, 40, 'approved'),
  };
}

export function draftsToCloudVoterRows(drafts: OcrDraftItem[]): CloudVoterRow[] {
  return drafts.map((d) =>
    sanitizeCloudVoterRow(
      {
        pageNumber: d.pageNumber,
        serialNo: d.serialNo || '',
        voterNo: d.voterNo || '',
        voterNameBn: d.voterNameBn,
        voterNameEn: d.voterNameEn || '',
        fatherName: d.fatherName || '',
        motherName: d.motherName || '',
        parentsStatus: d.parentsStatus || 'both_alive',
        dateOfBirth: d.dateOfBirth || '',
        gender: d.gender || 'male',
        occupation: d.occupation || '',
        houseAddress: d.houseAddress || '',
        area: d.area || '',
        wardNo: d.wardNo || '',
        unionMunicipality: d.unionMunicipality || '',
        upazila: d.upazila || '',
        district: d.district || '',
        confidence: d.confidence,
        hasWarning: d.hasWarning,
        warningReason: d.warningReason || '',
        reviewStatus: d.reviewStatus || 'approved',
      },
      d.pageNumber
    )
  );
}

function blobSliceToBase64(slice: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const res = typeof reader.result === 'string' ? reader.result : '';
      const commaIdx = res.indexOf(',');
      resolve(commaIdx >= 0 ? res.slice(commaIdx + 1) : res);
    };
    reader.onerror = () => reject(reader.error || new Error('Failed to encode file slice.'));
    reader.readAsDataURL(slice);
  });
}

function base64ToArrayBuffer(b64: string): ArrayBuffer {
  const binary = atob(b64);
  const len = binary.length;
  const buffer = new ArrayBuffer(len);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return buffer;
}

export async function createCloudFileEntry(params: {
  fileId: string;
  fileName: string;
  datasetName: string;
  kind: 'pdf' | 'spreadsheet';
  mimeType: string;
  sizeBytes: number;
  totalPages: number;
  district: string;
  upazila: string;
  unionMunicipality: string;
  wardNo: string;
  area: string;
}): Promise<boolean> {
  const user = auth.currentUser;
  if (!user || !user.emailVerified) return false;

  const fileId = trunc(params.fileId.replace(/[^a-zA-Z0-9_-]/g, '_'), 128, 'cloud_file');
  const path = `cloud_files/${fileId}`;

  try {
    await setDoc(doc(db, 'cloud_files', fileId), {
      fileId,
      ownerUid: user.uid,
      fileName: trunc(params.fileName, 260, 'voter-roll'),
      datasetName: trunc(params.datasetName, 260),
      kind: params.kind,
      mimeType: trunc(params.mimeType, 120, 'application/octet-stream'),
      sizeBytes: clampInt(params.sizeBytes, 0, 500_000_000, 0),
      totalChunks: 0,
      chunkedFileStored: false,
      totalPages: clampInt(params.totalPages, 1, 5000, 1),
      totalRecordPages: 0,
      extractedCount: 0,
      district: trunc(params.district, 120),
      upazila: trunc(params.upazila, 120),
      unionMunicipality: trunc(params.unionMunicipality, 120),
      wardNo: trunc(params.wardNo, 40),
      area: trunc(params.area, 120),
      status: 'processing',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    return true;
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function uploadBlobChunksToCloud(
  fileId: string,
  blob: Blob
): Promise<{ totalChunks: number; chunkedFileStored: boolean }> {
  const user = auth.currentUser;
  if (!user || !user.emailVerified) {
    return { totalChunks: 0, chunkedFileStored: false };
  }
  if (blob.size <= 0 || blob.size > MAX_CHUNKED_FILE_BYTES) {
    return { totalChunks: 0, chunkedFileStored: false };
  }

  const totalChunks = Math.ceil(blob.size / CHUNK_BYTE_SIZE);
  if (totalChunks > 40) {
    return { totalChunks: 0, chunkedFileStored: false };
  }

  let nextIdx = 0;
  const workerCount = Math.min(3, totalChunks);
  const uploadWorker = async () => {
    while (nextIdx < totalChunks) {
      const idx = nextIdx++;
      const start = idx * CHUNK_BYTE_SIZE;
      const end = Math.min(blob.size, start + CHUNK_BYTE_SIZE);
      const b64 = await blobSliceToBase64(blob.slice(start, end));
      if (!b64 || b64.length > 800_000) {
        throw new Error('Encoded chunk exceeds safe Firestore document limit.');
      }
      const chunkId = `chunk_${String(idx).padStart(4, '0')}`;
      const path = `cloud_files/${fileId}/chunks/${chunkId}`;
      try {
        await setDoc(doc(db, 'cloud_files', fileId, 'chunks', chunkId), {
          ownerUid: user.uid,
          chunkIndex: idx,
          data: b64,
          createdAt: serverTimestamp(),
        });
      } catch (error) {
        handleFirestoreError(error, OperationType.CREATE, path);
      }
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => uploadWorker()));
  return { totalChunks, chunkedFileStored: true };
}

export async function uploadRecordsAndCompleteCloudFile(params: {
  fileId: string;
  datasetName: string;
  totalPages: number;
  totalChunks: number;
  chunkedFileStored: boolean;
  rows: CloudVoterRow[];
}): Promise<boolean> {
  const user = auth.currentUser;
  if (!user || !user.emailVerified) return false;

  const { fileId, rows } = params;
  const slices: CloudVoterRow[][] = [];
  for (let i = 0; i < rows.length; i += VOTERS_PER_CLOUD_PAGE) {
    slices.push(rows.slice(i, i + VOTERS_PER_CLOUD_PAGE));
  }

  let nextSlice = 0;
  const workerCount = Math.min(3, Math.max(1, slices.length));
  if (slices.length > 0) {
    const worker = async () => {
      while (nextSlice < slices.length) {
        const idx = nextSlice++;
        const slice = slices[idx];
        const pageId = `page_${String(idx + 1).padStart(4, '0')}`;
        const path = `cloud_files/${fileId}/pages/${pageId}`;
        try {
          await setDoc(doc(db, 'cloud_files', fileId, 'pages', pageId), {
            ownerUid: user.uid,
            pageNumber: idx + 1,
            voters: slice,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        } catch (error) {
          handleFirestoreError(error, OperationType.CREATE, path);
        }
      }
    };
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
  }

  const filePath = `cloud_files/${fileId}`;
  try {
    await updateDoc(doc(db, 'cloud_files', fileId), {
      datasetName: trunc(params.datasetName, 260),
      totalChunks: clampInt(params.totalChunks, 0, 40, 0),
      chunkedFileStored: Boolean(params.chunkedFileStored),
      totalPages: clampInt(params.totalPages, 1, 5000, 1),
      totalRecordPages: clampInt(slices.length, 0, 5000, 0),
      extractedCount: clampInt(rows.length, 0, 500_000, 0),
      status: 'completed',
      updatedAt: serverTimestamp(),
    });
    return true;
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, filePath);
  }
}

export async function syncCompleteSpreadsheetToCloud(params: {
  fileId: string;
  file: File;
  datasetName: string;
  rows: Array<Record<string, unknown>>;
}): Promise<boolean> {
  if (!isCloudSyncAuthenticated()) return false;

  const first = params.rows[0] ?? {};
  const created = await createCloudFileEntry({
    fileId: params.fileId,
    fileName: params.file.name,
    datasetName: params.datasetName || params.file.name.replace(/\.[^.]+$/, ''),
    kind: 'spreadsheet',
    mimeType: params.file.type || 'application/octet-stream',
    sizeBytes: params.file.size,
    totalPages: Math.max(1, Math.ceil(params.rows.length / VOTERS_PER_CLOUD_PAGE)),
    district: trunc(first.district, 120, 'লক্ষ্মীপুর'),
    upazila: trunc(first.upazila, 120, 'লক্ষ্মীপুর সদর'),
    unionMunicipality: trunc(first.unionMunicipality, 120),
    wardNo: trunc(first.wardNo, 40),
    area: trunc(first.area, 120),
  });
  if (!created) return false;

  const chunkRes = await uploadBlobChunksToCloud(params.fileId, params.file).catch(() => ({
    totalChunks: 0,
    chunkedFileStored: false,
  }));

  const normalizedRows = params.rows.map((r, idx) =>
    sanitizeCloudVoterRow(
      {
        ...r,
        pageNumber: Math.floor(idx / VOTERS_PER_CLOUD_PAGE) + 1,
        reviewStatus: 'approved',
        confidence: 100,
      },
      Math.floor(idx / VOTERS_PER_CLOUD_PAGE) + 1
    )
  );

  return uploadRecordsAndCompleteCloudFile({
    fileId: params.fileId,
    datasetName: params.datasetName || params.file.name.replace(/\.[^.]+$/, ''),
    totalPages: Math.max(1, Math.ceil(normalizedRows.length / VOTERS_PER_CLOUD_PAGE)),
    totalChunks: chunkRes.totalChunks,
    chunkedFileStored: chunkRes.chunkedFileStored,
    rows: normalizedRows,
  });
}

export async function listCloudFiles(): Promise<CloudFileMeta[]> {
  await auth.authStateReady();
  const user = auth.currentUser;
  if (!user || !user.emailVerified) return [];

  const path = 'cloud_files';
  try {
    const q = isCurrentFirebaseAdmin()
      ? query(collection(db, path), limit(50))
      : query(collection(db, path), where('ownerUid', '==', user.uid), limit(50));

    const snap = await getDocs(q);
    const items: CloudFileMeta[] = snap.docs.map((d) => {
      const data = d.data();
      return {
        fileId: String(data.fileId || d.id),
        ownerUid: String(data.ownerUid || ''),
        fileName: String(data.fileName || d.id),
        datasetName: String(data.datasetName || data.fileName || d.id),
        kind: data.kind === 'spreadsheet' ? 'spreadsheet' : 'pdf',
        mimeType: String(data.mimeType || 'application/pdf'),
        sizeBytes: Number(data.sizeBytes || 0),
        totalChunks: Number(data.totalChunks || 0),
        chunkedFileStored: Boolean(data.chunkedFileStored),
        totalPages: Number(data.totalPages || 1),
        totalRecordPages: Number(data.totalRecordPages || 0),
        extractedCount: Number(data.extractedCount || 0),
        district: String(data.district || ''),
        upazila: String(data.upazila || ''),
        unionMunicipality: String(data.unionMunicipality || ''),
        wardNo: String(data.wardNo || ''),
        area: String(data.area || ''),
        status: data.status === 'completed' ? 'completed' : 'processing',
        createdAtMs: toMillis(data.createdAt),
        updatedAtMs: toMillis(data.updatedAt),
      };
    });

    items.sort((a, b) => b.createdAtMs - a.createdAtMs);
    return items;
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function fetchCloudFileVoterRows(
  cloudFile: Pick<CloudFileMeta, 'fileId' | 'ownerUid'>
): Promise<CloudVoterRow[]> {
  await auth.authStateReady();
  const user = auth.currentUser;
  if (!user || !user.emailVerified) return [];

  const path = `cloud_files/${cloudFile.fileId}/pages`;
  const allRows: CloudVoterRow[] = [];
  let lastSnap: QueryDocumentSnapshot<DocumentData> | null = null;
  const admin = isCurrentFirebaseAdmin();

  try {
    while (true) {
      const constraints: QueryConstraint[] = [];
      if (!admin) {
        constraints.push(where('ownerUid', '==', user.uid));
      }
      if (lastSnap) {
        constraints.push(startAfter(lastSnap));
      }
      constraints.push(limit(200));

      const q = query(collection(db, path), ...constraints);
      const snap: QuerySnapshot<DocumentData> = await getDocs(q);
      if (snap.empty) break;

      for (const docSnap of snap.docs) {
        const data = docSnap.data();
        const pageNum = Number(data.pageNumber || 1);
        const voters = Array.isArray(data.voters) ? data.voters : [];
        for (const v of voters) {
          if (v && typeof v === 'object') {
            allRows.push(sanitizeCloudVoterRow(v as Record<string, unknown>, pageNum));
          }
        }
      }

      if (snap.docs.length < 200) break;
      lastSnap = snap.docs[snap.docs.length - 1];
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }

  allRows.sort((a, b) => a.pageNumber - b.pageNumber);
  return allRows;
}

export async function downloadCloudFile(cloudFile: CloudFileMeta): Promise<void> {
  // 1. Try local IndexedDB cache first to avoid extra Firestore reads
  const local = await getUploadedFileBlob(cloudFile.fileId);
  if (local) {
    const url = URL.createObjectURL(local.blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = local.fileName;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    return;
  }

  await auth.authStateReady();
  const user = auth.currentUser;
  if (!user || !user.emailVerified) return;

  // 2. Reassemble original binary file from cloud chunks if stored
  if (cloudFile.chunkedFileStored && cloudFile.totalChunks > 0) {
    const chunksPath = `cloud_files/${cloudFile.fileId}/chunks`;
    try {
      const q = isCurrentFirebaseAdmin()
        ? query(collection(db, chunksPath), limit(45))
        : query(
            collection(db, chunksPath),
            where('ownerUid', '==', user.uid),
            limit(45)
          );
      const snap = await getDocs(q);
      const chunks = snap.docs
        .map((d) => ({
          chunkIndex: Number(d.data().chunkIndex ?? 0),
          data: String(d.data().data ?? ''),
        }))
        .filter((c) => Boolean(c.data))
        .sort((a, b) => a.chunkIndex - b.chunkIndex);

      if (chunks.length > 0) {
        const parts: ArrayBuffer[] = chunks.map((c) => base64ToArrayBuffer(c.data));
        const blob = new Blob(parts, { type: cloudFile.mimeType });
        await saveUploadedFileBlob({
          id: cloudFile.fileId,
          kind: cloudFile.kind,
          fileName: cloudFile.fileName,
          mimeType: cloudFile.mimeType,
          sizeBytes: blob.size,
          uploadedAt: new Date(cloudFile.createdAtMs).toISOString(),
          blob,
        });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = cloudFile.fileName;
        a.click();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
        return;
      }
    } catch (error) {
      handleFirestoreError(error, OperationType.LIST, chunksPath);
    }
  }

  // 3. Fallback for huge (>19MB) PDFs: export all cloud-synced voter records cleanly as Excel
  const rows = await fetchCloudFileVoterRows(cloudFile);
  if (rows.length > 0) {
    await exportVotersToExcel(
      rows.map((r, idx) => ({
        id: idx + 1,
        datasetId: null,
        serialNo: r.serialNo,
        serialNum: Number(r.serialNo.replace(/\D/g, '') || idx + 1),
        voterNo: r.voterNo,
        voterNameBn: r.voterNameBn,
        voterNameEn: r.voterNameEn || null,
        fatherName: r.fatherName || null,
        motherName: r.motherName || null,
        spouseName: null,
        parentsStatus: r.parentsStatus || 'both_alive',
        dateOfBirth: r.dateOfBirth || null,
        age: null,
        gender: r.gender || 'male',
        occupation: r.occupation || null,
        houseAddress: r.houseAddress || null,
        area: r.area,
        wardNo: r.wardNo,
        unionMunicipality: r.unionMunicipality,
        upazila: r.upazila,
        district: r.district,
        division: null,
        sourceType: cloudFile.kind === 'pdf' ? 'ocr_pdf' : 'excel',
        ocrConfidence: r.confidence,
        verificationStatus: 'verified',
        notes: null,
        createdAt: new Date(cloudFile.createdAtMs).toISOString(),
      })),
      `${cloudFile.fileName.replace(/\.[^.]+$/, '')}-cloud.xlsx`
    );
  }
}
